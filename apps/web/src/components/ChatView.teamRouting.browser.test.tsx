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

async function verifyAgentModeLayout(mode: ReturnType<typeof page.getByRole>) {
  await expect.element(mode).toHaveValue("default");
  await expect.element(mode).toBeVisible();
  const select = mode.element() as HTMLSelectElement;
  const form = select.closest<HTMLFormElement>("[data-chat-composer-form]")!;
  using _width = { [Symbol.dispose]: () => form.style.removeProperty("max-width") };

  form.style.maxWidth = "735px";
  expect(form.getBoundingClientRect().width).toBe(735);
  // The intrinsic width of a one-option native select includes its arrow and padding.
  const reference = select.cloneNode(false) as HTMLSelectElement;
  reference.add(new Option(select.selectedOptions[0]!.text));
  Object.assign(reference.style, {
    position: "absolute",
    visibility: "hidden",
    width: "auto",
    minWidth: "0",
    maxWidth: "none",
    fieldSizing: "fixed",
  });
  select.after(reference);
  const labelAndArrowWidth = reference.getBoundingClientRect().width;
  reference.remove();
  expect(select.getBoundingClientRect().width).toBeGreaterThanOrEqual(labelAndArrowWidth);

  form.style.maxWidth = "360px";
  expect(form.getBoundingClientRect().width).toBe(360);
  const footer = form.querySelector("[data-chat-composer-footer]")!;
  await vi.waitFor(() => {
    const frame = footer.getBoundingClientRect();
    const picker = select.getBoundingClientRect();
    const model = footer
      .querySelector("[data-chat-provider-model-picker]")!
      .getBoundingClientRect();
    expect(model.width).toBeGreaterThan(0);
    expect(picker.left).toBeGreaterThanOrEqual(frame.left);
    expect(picker.right).toBeLessThanOrEqual(model.left);
    expect(model.right).toBeLessThanOrEqual(frame.right);
  });
  await mode.selectOptions("single");
  await expect.element(mode).toHaveValue("single");
}

it("fits the execution mode picker and sends draft launches and active follow-ups with the selected mode", async () => {
  await page.viewport(1440, 960);
  const instanceId = ProviderInstanceId.make("codex");
  const thread = threadWithHistory("active-team-routing", 1);
  const active = runningRun(thread.id, "active", 2, "active-user");
  using _environment = installFakeEnvironment([{ ...thread, runs: [...thread.runs, active] }], {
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
                type: "select",
                role: "reasoning",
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
      ],
    },
  });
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
  await expect.element(mode).toHaveValue("single");
  const selectModels = async () => {
    screen.container.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!.click();
    await page.getByRole("button", { name: "Select all", exact: true }).click();
    await userEvent.keyboard("{Escape}");
  };
  const send = async (text: string) => {
    await userEvent.click(screen.container.querySelector<HTMLElement>('[contenteditable="true"]')!);
    await userEvent.keyboard(text + "{Enter}");
  };
  const sendToMultipleModels = async (previousMode: "team2" | "single") => {
    const previousStarts = threadLaunchRequests().length;
    await mode.selectOptions(previousMode);
    await selectModels();
    await send(`request after ${previousMode}`);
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
  await sendToMultipleModels("team2");
  await sendToMultipleModels("single");
  await mode.selectOptions("cheap-models");
  await expect.element(mode).toHaveValue("cheap-models");
  await send("cheap team request");
  await vi.waitFor(() =>
    expect(threadLaunchRequests().slice(4)).toMatchObject([
      {
        modelSelection: { instanceId, model: "gpt-5.4" },
        initialMessage: { teamSlot: "cheap-models" },
      },
    ]),
  );
  await router.navigate({ href: `/${ENVIRONMENT_ID}/${thread.id}` });
  await expect.element(page.getByText("Answer 0 for active-team-routing.")).toBeVisible();
  await verifyAgentModeLayout(mode);
  const picked = {
    instanceId,
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  drafts.setModelSelection(scopeThreadRef(ENVIRONMENT_ID, thread.id), picked, { explicit: true });
  await mode.selectOptions("single");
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
  await mode.selectOptions("team2");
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
