import { createMemoryHistory } from "@tanstack/react-router";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type ServerSettingsPatch,
} from "@egresscode/contracts";
import { applyServerSettingsPatch } from "@egresscode/shared/serverSettings";
import { AsyncResult } from "effect/reactivity";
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
  CLAUDE_PROVIDER,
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
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { scopeProjectRef, scopeThreadRef } from "@egresscode/client-runtime/environment";
import { render } from "../../test/render";
import {
  readEnvironment,
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "~/state/environments";
import { readProjects } from "~/state/entities";
import { buildSidebarProjectSnapshots } from "~/sidebarProjectGrouping";
import { readEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { serverEnvironment } from "~/state/server";

vi.mock(import("~/state/environments"), { spy: true });
vi.mock(import("~/state/session"), { spy: true });
vi.mock(import("~/state/use-atom-command"), { spy: true });

// See test/appScenarios.renders.tsx for the fake socket driver.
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

async function installAdditionalMachine(
  stack: DisposableStack,
  makeMachine: (live: EnvironmentPresentation) => EnvironmentPresentation,
) {
  const actual =
    await vi.importActual<typeof import("~/state/environments")>("~/state/environments");
  const list = vi.mocked(useEnvironments).mockImplementation(() => {
    const snapshot = actual.useEnvironments();
    const live = snapshot.environments.find((entry) => entry.environmentId === ENVIRONMENT_ID);
    if (!live) return snapshot;
    const extra = makeMachine(live);
    return {
      ...snapshot,
      environments: [extra, ...snapshot.environments],
      presentationById: new Map([...snapshot.presentationById, [extra.environmentId, extra]]),
    };
  });
  stack.defer(() => list.mockRestore());
  return actual.readEnvironment;
}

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

it("renders compact reasoning-effort suffixes on single-line 10-role team hover cards", async () => {
  await page.viewport(1440, 960);
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const agId = ProviderInstanceId.make("antigravity");

  const tenRoles = [
    { id: "orchestrator", label: "Orchestrator" },
    { id: "perf", label: "Performance Inspector" },
    { id: "integration", label: "Integration Specialist" },
    { id: "security", label: "Security Reviewer" },
    { id: "architect", label: "Architect" },
    { id: "coder", label: "Coder" },
    { id: "tester", label: "Tester" },
    { id: "docs", label: "Docs Writer" },
    { id: "ux", label: "UX Reviewer" },
    { id: "release", label: "Release Lead" },
  ];

  const antigravityProvider = {
    instanceId: agId,
    driver: "antigravity",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    models: [
      {
        slug: "gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking",
              type: "select" as const,
              role: "reasoning" as const,
              currentValue: "high",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking",
              type: "select" as const,
              role: "reasoning" as const,
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
    ],
  };

  const claudeProvider = {
    ...CLAUDE_PROVIDER,
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select" as const,
              role: "reasoning" as const,
              options: [
                { id: "high", label: "High" },
                { id: "max", label: "Max" },
                { id: "auto", label: "Auto" },
              ],
            },
          ],
        },
      },
    ],
  };

  const codexProvider = {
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
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
      },
    })),
  };

  const geminiRoles = {
    orchestrator: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "low" }],
    },
    perf: {
      instanceId: agId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    },
    integration: { instanceId: agId, model: "gemini-4-hydrogen" },
    security: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "high" }],
    },
    architect: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "medium" }],
    },
    coder: { instanceId: agId, model: "gemini-4-hydrogen" },
    tester: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "low" }],
    },
    docs: { instanceId: agId, model: "gemini-4-hydrogen" },
    ux: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "medium" }],
    },
    release: {
      instanceId: agId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    },
  };

  const gcdRoles = {
    orchestrator: {
      instanceId: claudeId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    },
    perf: {
      instanceId: codexId,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    },
    integration: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thinkingLevel", value: "medium" }],
    },
    security: {
      instanceId: claudeId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "max" }],
    },
    architect: { instanceId: codexId, model: "gpt-5.5" },
    coder: {
      instanceId: agId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    },
    tester: {
      instanceId: codexId,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "low" }],
    },
    docs: { instanceId: claudeId, model: "claude-opus-5-5" },
    ux: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "low" }],
    },
    release: {
      instanceId: codexId,
      model: "gpt-5.5",
      options: [{ id: "reasoningEffort", value: "medium" }],
    },
  };

  const bestRoles = {
    orchestrator: {
      instanceId: claudeId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "max" }],
    },
    perf: {
      instanceId: agId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    },
    integration: {
      instanceId: claudeId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "auto" }],
    },
    security: {
      instanceId: codexId,
      model: "gpt-5.5",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    architect: { instanceId: codexId, model: "gpt-5.4" },
    coder: {
      instanceId: agId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "high" }],
    },
    tester: {
      instanceId: claudeId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    },
    docs: { instanceId: agId, model: "gemini-4-hydrogen" },
    ux: {
      instanceId: codexId,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    },
    release: {
      instanceId: claudeId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "auto" }],
    },
  };

  // Refresh the shared connection runtime before and after so this test's ServerConfig stays isolated.
  using _resetConnectionAfter = {
    [Symbol.dispose]: () => appAtomRegistry.refresh(connectionAtomRuntime),
  };
  using _environment = installFakeEnvironment([], {
    acceptCommands: true,
    providers: [codexProvider, claudeProvider, antigravityProvider],
    requiredWorktreeBootstrap: true,
    settings: {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
        [agId]: { driver: "antigravity", enabled: true },
      },
      agentRoles: tenRoles,
      agentTeams: [
        { id: "team1", label: "T.Gemini", assignments: geminiRoles },
        { id: "team2", label: "T.GCD", assignments: gcdRoles },
        { id: "team3", label: "T.Best", assignments: bestRoles },
      ],
    },
  });
  appAtomRegistry.refresh(connectionAtomRuntime);

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-team-effort-hover");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    branch: "main",
  });
  using _draft = { [Symbol.dispose]: () => drafts.clearDraftThread(draftId) };

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });

  const mode = page.getByRole("combobox", { name: "Agent mode" });
  await expect.element(mode).toHaveTextContent("Single agent");
  await expect.element(page.getByRole("button", { name: "New thread in render" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /GPT-5\.4|GPT-5\.5|Claude Opus 5\.5|Gemini 4/ }))
    .toBeVisible();
  // Wait for the draft shell + serverConfig providers to hydrate, then open Agent mode (retrying if initial window-focus restoration steals focus back to the composer).
  await vi.waitFor(async () => {
    if (mode.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(mode);
    }
    const optionTexts = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map(
      (el) => ({ text: el.textContent, h: el.getBoundingClientRect().height }),
    );
    expect(optionTexts).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: "T.Gemini" })]),
    );
    expect(optionTexts.find((o) => o.text === "T.Gemini")?.h).toBeGreaterThan(0);
  });
  await expect.element(page.getByRole("option", { name: "T.Gemini", exact: true })).toBeVisible();

  const assertHoverCardSingleLine = (expectedTeamLabel: string) => {
    const tip = document.querySelector('[data-slot="tooltip-popup"]');
    expect(tip).not.toBeNull();
    expect(tip?.textContent).toContain(expectedTeamLabel);
    expect(tip?.textContent).toContain("10 roles");
    const modelEffortEls = tip!.querySelectorAll<HTMLElement>(
      '[data-slot="team-roster-model-effort"]',
    );
    expect(modelEffortEls.length).toBe(10);
    for (const modelEffortEl of modelEffortEls) {
      expect(modelEffortEl.getBoundingClientRect().height).toBeLessThanOrEqual(22);
      const rowEl = modelEffortEl.closest("div.flex.items-center.justify-between");
      expect(rowEl).not.toBeNull();
      expect(rowEl!.getBoundingClientRect().height).toBeLessThanOrEqual(26);
    }
    return tip!;
  };

  // T.Gemini: Antigravity thought_level overrides + unset roles
  const geminiOption = document.querySelector<HTMLElement>('[data-team-option="team1"]')!;
  await userEvent.hover(geminiOption);
  await vi.waitFor(() => {
    const tip = assertHoverCardSingleLine("T.Gemini");
    const modelEffortEls = Array.from(
      tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
    );
    expect(modelEffortEls[0]?.textContent).toBe("Gemini 4 Hydrogen \u00b7 Low");
    expect(modelEffortEls[0]?.getAttribute("aria-label")).toBe("Gemini 4 Hydrogen \u00b7 Low");
    expect(modelEffortEls[1]?.textContent).toBe("Gemini 4 Neon \u00b7 XHigh");
    expect(modelEffortEls[2]?.textContent).toBe("Gemini 4 Hydrogen");
    expect(modelEffortEls[2]?.getAttribute("aria-label")).toBe("Gemini 4 Hydrogen");
    expect(modelEffortEls[2]?.querySelector('[data-slot="team-roster-effort"]')).toBeNull();
  });

  // T.GCD: mixed Claude / Codex / Gemini effort, reasoningEffort, thinkingLevel + unset roles
  const gcdOption = document.querySelector<HTMLElement>('[data-team-option="team2"]')!;
  await userEvent.hover(gcdOption);
  await vi.waitFor(() => {
    const tip = assertHoverCardSingleLine("T.GCD");
    const modelEffortEls = Array.from(
      tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
    );
    expect(modelEffortEls[0]?.textContent).toBe("Claude Opus 5.5 \u00b7 High");
    expect(modelEffortEls[1]?.textContent).toBe("GPT-5.4 \u00b7 XHigh");
    expect(modelEffortEls[2]?.textContent).toBe("Gemini 4 Hydrogen \u00b7 Medium");
    expect(modelEffortEls[3]?.textContent).toBe("Claude Opus 5.5 \u00b7 Max");
    expect(modelEffortEls[4]?.textContent).toBe("GPT-5.5");
    expect(modelEffortEls[4]?.querySelector('[data-slot="team-roster-effort"]')).toBeNull();
  });

  // T.Best: High, Max, XHigh, Auto, and unset roles
  const bestOption = document.querySelector<HTMLElement>('[data-team-option="team3"]')!;
  await userEvent.hover(bestOption);
  await vi.waitFor(() => {
    const tip = assertHoverCardSingleLine("T.Best");
    const modelEffortEls = Array.from(
      tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
    );
    expect(modelEffortEls[0]?.textContent).toBe("Claude Opus 5.5 \u00b7 Max");
    expect(modelEffortEls[1]?.textContent).toBe("Gemini 4 Neon \u00b7 XHigh");
    expect(modelEffortEls[2]?.textContent).toBe("Claude Opus 5.5 \u00b7 Auto");
    expect(modelEffortEls[3]?.textContent).toBe("GPT-5.5 \u00b7 High");
    expect(modelEffortEls[4]?.textContent).toBe("GPT-5.4");
    expect(modelEffortEls[4]?.querySelector('[data-slot="team-roster-effort"]')).toBeNull();
  });
});

it("edits only the draft machine’s roster after composer team setup", async () => {
  await page.viewport(1440, 960);
  using _environment = installFakeEnvironment([], { providers: [CODEX_PROVIDER] });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using stack = new DisposableStack();
  const primaryId = EnvironmentId.make("primary-machine");
  const draftMachineId = ENVIRONMENT_ID;
  const makePrimary = (live: EnvironmentPresentation) => ({
    ...live,
    label: "Primary machine",
    environmentId: primaryId,
    serverConfig: live.serverConfig && {
      ...live.serverConfig,
      settings: {
        ...live.serverConfig.settings,
        agentRoles: [{ id: "coder", label: "Primary machine's coder" }],
      },
    },
  });
  const readLive = await installAdditionalMachine(stack, makePrimary);
  const primary = vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primaryId);
  stack.defer(() => primary.mockRestore());
  const savedMachines = new Map<EnvironmentId, EnvironmentPresentation>();
  const read = vi.mocked(readEnvironment).mockImplementation((id) => {
    const saved = savedMachines.get(id);
    if (saved) return saved;
    if (id !== primaryId) return readLive(id);
    const live = readLive(draftMachineId);
    return live && makePrimary(live);
  });
  const allowed = vi.mocked(readEnvironmentScope).mockReturnValue(true);
  const writable = vi
    .mocked(useEnvironmentsWithScope)
    .mockImplementation((selected) => new Set(selected.map((entry) => entry.environmentId)));
  const commands = vi.mocked(useAtomCommand);
  const { useAtomCommand: originalCommand } = await vi.importActual<
    typeof import("~/state/use-atom-command")
  >("~/state/use-atom-command");
  const write = vi.fn(
    async ({
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: { patch: ServerSettingsPatch };
    }) => {
      const entry = readEnvironment(environmentId)!;
      const saved = applyServerSettingsPatch(entry.serverConfig!.settings, input.patch);
      savedMachines.set(environmentId, {
        ...entry,
        serverConfig: { ...entry.serverConfig!, settings: saved },
      });
      return AsyncResult.success(saved);
    },
  );
  commands.mockImplementation(((command, options) => {
    const run = originalCommand(command, options);
    return Object.is(command, serverEnvironment.updateSettings) ? write : run;
  }) as typeof useAtomCommand);
  stack.defer(() => {
    read.mockRestore();
    allowed.mockRestore();
    writable.mockRestore();
    commands.mockRestore();
  });
  const errors = vi.spyOn(console, "error");
  stack.defer(() => errors.mockRestore());
  const draftId = DraftId.make("set-up-team");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(draftMachineId, PROJECT_ID), draftId, {
    branch: "main",
  });
  stack.defer(() => drafts.clearDraftThread(draftId));
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const picker = screen.container.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!;
  await userEvent.click(picker);
  await expect
    .element(page.getByRole("button", { name: "Send to team" }))
    .toHaveAttribute("title", "Assign roles in Settings → Agent Teams");
  await userEvent.click(page.getByRole("button", { name: "Set up team" }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/teams");
    expect(router.state.location.search).toMatchObject({ machine: draftMachineId });
  });
  const coder = page.getByRole("textbox", { name: "Coder role name" });
  await userEvent.fill(coder, "Draft machine coder");
  await userEvent.tab();
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  expect(write.mock.calls[0]?.[0].environmentId).toBe(draftMachineId);
  expect(readEnvironment(draftMachineId)?.serverConfig?.settings.agentRoles).toContainEqual(
    expect.objectContaining({ id: "coder", label: "Draft machine coder" }),
  );
  expect(readEnvironment(primaryId)?.serverConfig?.settings.agentRoles).toEqual([
    { id: "coder", label: "Primary machine's coder" },
  ]);
  await screen.unmount();
  expect(errors.mock.calls.flat().map(String).join("\n")).not.toMatch(
    /change in the order of Hooks|error occurred in the .*component/i,
  );
});

it("redirects legacy settings with their scope and hash intact", async () => {
  using _environment = installFakeEnvironment([], {});
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings"] }));
  await router.load();
  expect(router.state.location.pathname).toBe("/settings/teams");
  await router.navigate({
    to: "/settings/worktrees",
    search: { project: "my-project", machine: ENVIRONMENT_ID, checkout: "my-checkout" },
    hash: "worktree-branches",
  });
  expect(router.state.location.pathname).toBe("/settings/projects");
  expect(router.state.location.search).toMatchObject({
    project: "my-project",
    machine: ENVIRONMENT_ID,
    checkout: "my-checkout",
  });
  expect(router.state.location.hash).toBe("worktree-branches");
});

it.each(["connections", "threads", "general"] as const)(
  "reveals the control from legacy Settings %s links",
  async (legacy) => {
    const thread = threadWithHistory("legacy-setting", 1);
    using _environment = installFakeEnvironment([thread]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText("Answer 0 for legacy-setting.")).toBeVisible();
    if (legacy === "connections") {
      await router.navigate({ to: "/settings/connections", hash: "" });
      expect(router.state.location.pathname).toBe("/settings/maintenance");
      expect(router.state.location.hash).toBe("remote-environments");
      await expect
        .element(page.getByRole("button", { name: "Add environment", exact: true }))
        .toBeVisible();
      return;
    }
    await vi.waitFor(() => expect(readProjects().length).toBeGreaterThan(0));
    const [group] = buildSidebarProjectSnapshots({
      projects: readProjects(),
      settings: DEFAULT_CLIENT_SETTINGS,
      primaryEnvironmentId: ENVIRONMENT_ID,
      resolveEnvironmentLabel: () => "Render",
    });
    await router.navigate({
      to: legacy === "threads" ? "/settings/threads" : "/settings/general",
      search: { project: group!.projectKey },
      hash: "default-permissions",
    });
    expect(router.state.location.pathname).toBe("/settings/projects");
    await expect.element(page.getByRole("combobox", { name: "Default permissions" })).toBeVisible();
    expect(router.state.location.search).toMatchObject({ project: group!.projectKey });
    expect(router.state.location.hash).toBe("project-default-permissions");
  },
);

it.each([
  ["/settings/integrations", "/settings/providers", "browser", "Browsing"],
  ["/settings/browser", "/settings/providers", "browser", "Browsing"],
  ["/settings/beta", "/settings/general", "beta", "Beta"],
] as const)("reveals the section from the bare legacy link %s", async (path, to, hash, heading) => {
  using _environment = installFakeEnvironment([], {});
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });

  expect(router.state.location.pathname).toBe(to);
  expect(router.state.location.hash).toBe(hash);
  const section = page.getByRole("heading", { name: heading, exact: true });
  await expect.element(section).toBeVisible();
  expect(section.element().closest("details")?.open).toBe(true);
});

it("lands on a visible budget anchor in Balanced mode from the legacy Providers link", async () => {
  using _environment = installFakeEnvironment([], {});
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: ["/settings/providers#usage-saver-budgets"] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });

  expect(router.state.location.pathname).toBe("/settings/teams");
  expect(router.state.location.hash).toBe("usage-saver-budgets");
  const mode = page.getByRole("combobox", { name: "Usage saver mode" });
  await expect.element(mode).toBeVisible();
  await expect.element(mode).toHaveTextContent("Balanced");
  const targets = document.querySelectorAll("#usage-saver-budgets");
  expect(targets).toHaveLength(1);
  expect(targets[0]).toBeVisible();
  expect(targets[0]).toContainElement(mode.element());
  expect(page.getByRole("spinbutton", { name: "Max total tokens" }).query()).toBeNull();
});

it("reveals Pair iPhone from the old mobile app link", async () => {
  using _environment = installFakeEnvironment([], {});
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/about#mobile-app"] }));
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });

  expect(router.state.location.pathname).toBe("/settings/maintenance");
  expect(router.state.location.hash).toBe("pair-iphone");
  const heading = page.getByRole("heading", { name: "Pair iPhone", exact: true });
  await expect.element(heading).toBeVisible();
  expect(heading.element().id).toBe(router.state.location.hash);
});

it("keeps Input & capture and Advanced folded until a deep link opens them", async () => {
  using _environment = installFakeEnvironment([], {});
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/general"] }));
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  const input = page.getByText("Input & capture", { exact: true });
  await expect.element(input).toBeVisible();
  expect(input.element().closest("details")?.open).toBe(false);
  await router.navigate({ to: "/settings/voice" });
  expect(router.state.location.hash).toBe("voice-input");
  await expect.element(page.getByRole("heading", { name: "Input", exact: true })).toBeVisible();
  await router.navigate({ to: "/settings/general", hash: "snap-shot" });
  await expect
    .element(page.getByRole("heading", { name: "SnapShots", exact: true, level: 2 }))
    .toBeVisible();

  await router.navigate({ to: "/settings/maintenance", hash: "" });
  await expect.element(page.getByRole("heading", { name: "Pair iPhone" })).toBeVisible();
  const advancedOpen = () => document.querySelector<HTMLDetailsElement>("#system-advanced")?.open;
  expect(advancedOpen()).toBe(false);
  expect(page.getByRole("heading", { name: "Mobile app" }).query()).toBeNull();
  await router.navigate({ to: "/settings/scheduled-tasks" });
  await expect.element(page.getByRole("heading", { name: "Scheduled tasks" })).toBeVisible();
  expect(advancedOpen()).toBe(true);

  await router.navigate({ to: "/settings/devices", hash: "" });
  await expect.element(page.getByRole("heading", { name: "Devices", exact: true })).toBeVisible();
  await router.navigate({ to: "/settings/labs", hash: "mcp-marketplace" });
  await expect
    .element(page.getByRole("heading", { name: "MCP servers", exact: true }))
    .toBeVisible();
  expect(router.state.location.hash).toBe("mcp-servers");

  await router.navigate({
    to: "/settings/maintenance",
    search: { machine: "missing-env" },
    hash: "",
  });
  await expect.element(page.getByText(/no longer available/)).toBeVisible();
  expect(page.getByRole("heading", { name: "Pair iPhone" }).query()).toBeNull();
  expect(page.getByRole("heading", { name: "Authorized clients" }).query()).toBeNull();
});

it("keeps device Diffs usable when a selected Git environment is offline", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using stack = new DisposableStack();
  const offlineId = EnvironmentId.make("offline-machine");
  await installAdditionalMachine(stack, (primary) => ({
    ...primary,
    environmentId: offlineId,
    label: "Offline machine",
    connection: { phase: "offline", error: null, traceId: null },
  }));
  const errors = vi.spyOn(console, "error");
  stack.defer(() => errors.mockRestore());
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/general"] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await vi.waitFor(() =>
    expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).toBe("connected"),
  );
  await router.navigate({
    to: "/settings/source-control",
    search: { machine: offlineId },
  });
  await expect
    .element(page.getByText("Reconnect Offline machine to change its settings."))
    .toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Diffs", exact: true })).toBeVisible();
  expect(page.getByRole("heading", { name: "Version Control", exact: true }).query()).toBeNull();
  await screen.unmount();
  expect(errors.mock.calls.flat().map(String).join("\n")).not.toMatch(
    /change in the order of Hooks|error occurred in the .*component/i,
  );
});
