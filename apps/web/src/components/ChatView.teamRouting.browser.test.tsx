import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_UNIFIED_SETTINGS, ProviderInstanceId } from "@egresscode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@egresscode/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  threadLaunchRequests,
  dispatchedCommands,
  threadWithHistory,
  runningRun,
  installFakeEnvironment,
  PROJECT_ID,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { scopeProjectRef, scopeThreadRef } from "@egresscode/client-runtime/environment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function selectAgentMode(mode: ReturnType<typeof page.getByRole>, optionLabel: string) {
  await userEvent.click(mode);
  const opt = page.getByRole("option", { name: optionLabel, exact: true });
  await expect.element(opt).toBeVisible();
  await userEvent.click(opt);
  await expect.element(mode).toHaveAttribute("aria-expanded", "false");
}

async function verifyAgentModeLayout(mode: ReturnType<typeof page.getByRole>) {
  await expect.element(mode).toHaveTextContent("Execution mode");
  await expect.element(mode).toBeVisible();
  const trigger = mode.element() as HTMLElement;
  const form = trigger.closest<HTMLFormElement>("[data-chat-composer-form]")!;
  using _width = { [Symbol.dispose]: () => form.style.removeProperty("max-width") };

  form.style.maxWidth = "735px";
  expect(form.getBoundingClientRect().width).toBe(735);
  const label = trigger.querySelector<HTMLElement>("[data-composer-control-label]")!;
  expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);

  form.style.maxWidth = "360px";
  expect(form.getBoundingClientRect().width).toBe(360);
  const footer = form.querySelector("[data-chat-composer-footer]")!;
  await vi.waitFor(() => {
    const frame = footer.getBoundingClientRect();
    const picker = trigger.getBoundingClientRect();
    const model = footer
      .querySelector("[data-chat-provider-model-picker]")!
      .getBoundingClientRect();
    expect(model.width).toBeGreaterThan(0);
    expect(picker.left).toBeGreaterThanOrEqual(frame.left);
    expect(picker.right).toBeLessThanOrEqual(model.left);
    expect(model.right).toBeLessThanOrEqual(frame.right);
  });
  await selectAgentMode(mode, "Single agent");
  await expect.element(mode).toHaveTextContent("Single agent");
}

function teamRoutingEnvironmentOptions() {
  const instanceId = ProviderInstanceId.make("codex");
  return {
    instanceId,
    options: {
      acceptCommands: true,
      providers: [
        {
          ...CODEX_PROVIDER,
          models: CODEX_PROVIDER.models.map((model) => ({
            ...model,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning effort",
                  type: "select" as const,
                  role: "reasoning" as const,
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          })),
        },
      ],
      requiredWorktreeBootstrap: true,
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        agentRoles: [
          {
            id: "orchestrator",
            label: "Lead",
            fallbackModelSelection: { instanceId, model: "gpt-5.5" },
          },
          { id: "coder", label: "Coder", fallbackModelSelection: { instanceId, model: "gpt-5.4" } },
        ],
        agentTeams: [
          { id: "team1", label: "Team 1", assignments: {} },
          {
            id: "team2",
            label: "Team 2",
            assignments: {
              orchestrator: { instanceId, model: "gpt-5.5" },
              coder: { instanceId, model: "gpt-5.4" },
            },
          },
          {
            id: "cheap-models",
            label: "Cheap models",
            assignments: {
              orchestrator: { instanceId, model: "gpt-5.4" },
              coder: { instanceId, model: "gpt-5.5" },
            },
          },
          {
            id: "shared-team",
            label: "Shared models",
            assignments: {
              orchestrator: { instanceId, model: "gpt-5.4" },
              coder: { instanceId, model: "gpt-5.4" },
            },
          },
        ],
      },
    },
  };
}

it("fits the execution mode picker and sends active follow-ups with the selected mode", async () => {
  await page.viewport(1440, 960);
  const { instanceId, options } = teamRoutingEnvironmentOptions();
  const thread = threadWithHistory("active-team-routing", 1);
  const active = runningRun(thread.id, "active", 2, "active-user");
  using _environment = installFakeEnvironment(
    [{ ...thread, runs: [...thread.runs, active] }],
    options,
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const drafts = useComposerDraftStore.getState();
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Answer 0 for active-team-routing.")).toBeVisible();
  const mode = page.getByRole("combobox", { name: "Agent mode" });
  await verifyAgentModeLayout(mode);
  const send = async (text: string) => {
    const editor = page.getByTestId("composer-editor");
    await userEvent.fill(editor, text);
    await expect.element(editor).toHaveTextContent(text);
    await userEvent.keyboard("{Enter}");
  };
  const picked = {
    instanceId,
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  drafts.setModelSelection(scopeThreadRef(ENVIRONMENT_ID, thread.id), picked, { explicit: true });
  await selectAgentMode(mode, "Single agent");
  await send("active follow-up");
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toMatchObject([
      {
        threadId: thread.id,
        text: "active follow-up",
        teamSlot: null,
        deliveryIntent: "steer",
        modelSelection: picked,
      },
    ]),
  );
  await selectAgentMode(mode, "Team 2");
  await expect.element(mode).toHaveTextContent("Team 2");
  await send("team follow-up");
  await vi.waitFor(() => {
    const commands = dispatchedCommands().filter((command) => command.type === "message.dispatch");
    expect(commands).toHaveLength(2);
    expect(commands[1]).toMatchObject({
      text: "team follow-up",
      teamSlot: "team2",
      deliveryIntent: "steer",
    });
    expect(commands[1]).not.toHaveProperty("modelSelection");
  });
});

it("sends draft launches with the selected agent mode", async () => {
  await page.viewport(1440, 960);
  const { instanceId, options } = teamRoutingEnvironmentOptions();
  using _environment = installFakeEnvironment([], options);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-team-switch");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    branch: "main",
  });
  using _draft = { [Symbol.dispose]: () => drafts.clearDraftThread(draftId) };
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const mode = page.getByRole("combobox", { name: "Agent mode" });
  await expect.element(mode).toHaveTextContent("Single agent");
  const selectModels = async () => {
    screen.container.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!.click();
    await page.getByRole("button", { name: "Select all", exact: true }).click();
    await userEvent.keyboard("{Escape}");
  };
  const send = async (text: string) => {
    await userEvent.click(screen.container.querySelector<HTMLElement>('[contenteditable="true"]')!);
    await userEvent.keyboard(text + "{Enter}");
  };
  const sendToMultipleModels = async (previousModeLabel: "Team 2" | "Single agent") => {
    const previousStarts = threadLaunchRequests().length;
    await selectAgentMode(mode, previousModeLabel);
    await expect.element(mode).toHaveTextContent(previousModeLabel);
    await selectModels();
    await send(`request after ${previousModeLabel}`);
    await vi.waitFor(() =>
      expect(
        threadLaunchRequests()
          .slice(previousStarts)
          .map((launch) => [launch.modelSelection.model, launch.initialMessage?.teamSlot])
          .sort(),
      ).toEqual([
        ["gpt-5.4", null],
        ["gpt-5.5", null],
      ]),
    );
  };
  await sendToMultipleModels("Team 2");
  await sendToMultipleModels("Single agent");
  await selectAgentMode(mode, "Cheap models");
  await expect.element(mode).toHaveTextContent("Cheap models");
  await send("cheap team request");
  await vi.waitFor(() =>
    expect(threadLaunchRequests().slice(4)).toMatchObject([
      {
        modelSelection: { instanceId, model: "gpt-5.4" },
        initialMessage: { teamSlot: "cheap-models" },
      },
    ]),
  );
});

it("shows TeamRosterHoverCard tooltips on mode options, closed trigger, and team badge", async () => {
  await page.viewport(1440, 960);
  const instanceId = ProviderInstanceId.make("codex");
  using _environment = installFakeEnvironment([], {
    acceptCommands: true,
    providers: [CODEX_PROVIDER],
    settings: {
      ...DEFAULT_UNIFIED_SETTINGS,
      agentRoles: [
        {
          id: "orchestrator",
          label: "Lead",
          fallbackModelSelection: { instanceId, model: "gpt-5.5" },
        },
        { id: "coder", label: "Coder", fallbackModelSelection: { instanceId, model: "gpt-5.4" } },
      ],
      agentTeams: [
        { id: "team1", label: "Team 1", assignments: {} },
        {
          id: "team2",
          label: "Team 2",
          assignments: {
            orchestrator: { instanceId, model: "gpt-5.5" },
            coder: { instanceId, model: "gpt-5.4" },
          },
        },
        {
          id: "cheap-models",
          label: "Cheap models",
          assignments: {
            orchestrator: { instanceId, model: "gpt-5.4" },
            coder: { instanceId, model: "gpt-5.5" },
          },
        },
        {
          id: "shared-team",
          label: "Shared models",
          assignments: {
            orchestrator: { instanceId, model: "gpt-5.4" },
            coder: { instanceId, model: "gpt-5.4" },
          },
        },
      ],
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-team-tooltips");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    branch: "main",
  });
  using _draft = { [Symbol.dispose]: () => drafts.clearDraftThread(draftId) };
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const mode = page.getByRole("combobox", { name: "Agent mode" });
  await expect.element(mode).toHaveTextContent("Single agent");

  // Hovering closed trigger in Single agent mode does not show a team hover card.
  await userEvent.hover(mode);
  await expect.element(page.getByText("2 roles")).not.toBeInTheDocument();
  expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  await userEvent.unhover(mode);

  // Open popup and hover an enabled team with shared-model roles.
  await userEvent.click(mode);
  const sharedOption = page.getByRole("option", { name: "Shared models", exact: true });
  await expect.element(sharedOption).toBeVisible();
  await userEvent.hover(sharedOption);
  await vi.waitFor(() => {
    const tip = document.querySelector('[data-slot="tooltip-popup"]');
    expect(tip?.textContent).toContain("Shared models");
    expect(tip?.textContent).toContain("2 roles");
    expect(tip?.textContent).toContain("Lead");
    expect(tip?.textContent).toContain("Coder");
  });

  // Hover disabled team option shows block notice.
  const disabledOption = document.querySelector<HTMLElement>('[data-team-option="team1"]')!;
  await userEvent.hover(disabledOption);
  await vi.waitFor(() => {
    const tip = document.querySelector('[data-slot="tooltip-popup"]');
    expect(tip?.textContent).toContain("Team 1");
    expect(tip?.textContent).toContain("0 roles");
    expect(tip?.textContent).toContain("Assign an orchestrator and a teammate in Settings");
  });

  // Keyboard ArrowUp wraps to Shared models, then Cheap models, then Team 2, shows its tooltip, and Enter selects it.
  await userEvent.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}");
  await vi.waitFor(() => {
    const tip = document.querySelector('[data-slot="tooltip-popup"]');
    expect(tip?.textContent).toContain("Team 2");
    expect(tip?.textContent).toContain("2 roles");
  });
  await userEvent.keyboard("{Enter}");
  await expect.element(mode).toHaveTextContent("Team 2");

  // Reopen with Team 2 selected: moving pointer onto Single agent or outside SelectPopup clears tooltip without snapping back.
  await userEvent.click(mode);
  const singleOption = page.getByRole("option", { name: "Single agent", exact: true });
  await expect.element(singleOption).toBeVisible();
  await userEvent.hover(singleOption);
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });
  const reopenedDisabledOption = document.querySelector<HTMLElement>('[data-team-option="team1"]')!;
  await userEvent.hover(reopenedDisabledOption);
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain("Team 1");
  });
  const teamBadge = screen.container.querySelector<HTMLElement>(
    "[data-chat-provider-model-picker]",
  )!;
  await userEvent.hover(teamBadge);
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });
  await userEvent.keyboard("{Escape}");

  // Hovering closed Agent mode trigger when a team is selected shows its TeamRosterHoverCard.
  await userEvent.hover(mode);
  await vi.waitFor(() => {
    const tip = document.querySelector('[data-slot="tooltip-popup"]');
    expect(tip?.textContent).toContain("Team 2");
    expect(tip?.textContent).toContain("2 roles");
  });
  await userEvent.unhover(mode);

  // Hovering the Team badge shows TeamRosterHoverCard, and clicking to open hides it.
  await userEvent.hover(teamBadge);
  await vi.waitFor(() => {
    const tip = document.querySelector('[data-slot="tooltip-popup"]');
    expect(tip?.textContent).toContain("Team 2");
    expect(tip?.textContent).toContain("2 roles");
  });
  await userEvent.click(teamBadge);
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });
});
