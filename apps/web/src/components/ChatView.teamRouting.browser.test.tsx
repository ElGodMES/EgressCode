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
