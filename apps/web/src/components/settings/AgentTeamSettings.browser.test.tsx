import {
  ALL_BUILT_IN_AGENT_ROLES,
  DEFAULT_AGENT_ROLES,
  DEFAULT_AGENT_TEAMS,
  DEFAULT_UNIFIED_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type AgentRole,
  type AgentRoleAssignments,
  type AgentTeam,
  type ServerProvider,
  type UnifiedSettings,
} from "@egresscode/contracts";
import { createModelSelection } from "@egresscode/shared/model";
import { useState, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { render } from "../../../test/render";
import { AgentTeamEditor, AgentTeamSettings } from "./AgentTeamSettings";

const claudeInstanceId = ProviderInstanceId.make("claude-primary");
const codexInstanceId = ProviderInstanceId.make("codex-primary");

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: claudeInstanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-01T00:00:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Sonnet 4.6",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: codexInstanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-01T00:00:00.000Z",
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

const entries = deriveProviderInstanceEntries(providers);

const state = vi.hoisted(() => ({
  onPatch: vi.fn(),
}));

vi.mock(import("./useScopedSettings"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
      state.onPatch(patch);
    }) as unknown as typeof actual.useUpdateScopedSettings,
  };
});

vi.mock(import("./settingsLayout"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    SettingsRow: ({
      description,
      resetAction,
      children,
    }: {
      description?: ReactNode;
      resetAction?: ReactNode;
      children?: ReactNode;
    }) => (
      <div>
        <div>{description}</div>
        <div>{resetAction}</div>
        {children}
      </div>
    ),
  };
});

function narrowContainer() {
  const container = document.createElement("div");
  container.style.width = "300px";
  document.body.append(container);
  return {
    container,
    [Symbol.dispose]: () => container.remove(),
  };
}

function ControlledAgentTeamSettings(props: {
  readonly initialRoles?: ReadonlyArray<AgentRole>;
  readonly initialAssignments?: AgentRoleAssignments;
  readonly initialTeams?: ReadonlyArray<AgentTeam>;
  readonly readOnly?: boolean;
}) {
  const [settings, setSettings] = useState<UnifiedSettings>(() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    agentRoles: props.initialRoles ?? [...DEFAULT_AGENT_ROLES],
    agentRoleAssignments: props.initialAssignments ?? {},
    agentTeams: props.initialTeams ?? DEFAULT_AGENT_TEAMS.map((team) => ({ ...team })),
  }));
  state.onPatch.mockImplementation((patch: Partial<UnifiedSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...(patch.agentRoles !== undefined ? { agentRoles: patch.agentRoles } : {}),
      ...(patch.agentRoleAssignments !== undefined
        ? { agentRoleAssignments: patch.agentRoleAssignments }
        : {}),
      ...(patch.agentTeams !== undefined ? { agentTeams: patch.agentTeams } : {}),
    }));
  });
  return (
    <AgentTeamSettings
      entries={entries}
      providers={providers}
      settings={settings}
      environmentId={null}
      scopeKey="test-scope"
      mixed={false}
      {...(props.readOnly !== undefined ? { readOnly: props.readOnly } : {})}
      modelDisabledReason={() => null}
    />
  );
}

it("edits named teams independently at 300px and resets team defaults", async () => {
  state.onPatch.mockReset();
  using mount = narrowContainer();

  const coderSelection = createModelSelection(claudeInstanceId, "claude-sonnet-4-6", [
    { id: "effort", value: "high" },
  ]);
  const orchestratorSelection = createModelSelection(codexInstanceId, "gpt-5.4");
  const initialTeams: ReadonlyArray<AgentTeam> = [
    {
      id: "team1",
      label: "Team 1",
      assignments: { coder: coderSelection, orchestrator: orchestratorSelection },
    },
    { id: "team2", label: "Team 2", assignments: { coder: coderSelection } },
  ];

  const legacyInspector = ALL_BUILT_IN_AGENT_ROLES.find(({ id }) => id === "inspector")!;
  await using _screen = await render(
    <ControlledAgentTeamSettings
      initialTeams={initialTeams}
      initialRoles={[...DEFAULT_AGENT_ROLES, legacyInspector]}
    />,
    { container: mount.container },
  );
  await expect.element(page.getByRole("textbox", { name: "Inspector role name" })).toBeVisible();

  // Verify 300px panel layout wraps without horizontal overflow on the priority list and role header row.
  const priorityList = page.getByRole("list", { name: "Agent teams, preferred first" }).element();
  expect(priorityList.scrollWidth).toBeLessThanOrEqual(priorityList.clientWidth + 1);
  const coderInput = page.getByRole("textbox", { name: "Coder role name" }).element();
  const inputWrapper = coderInput.closest<HTMLElement>(".w-36");
  const headerRow = coderInput.closest<HTMLElement>(".flex-wrap");
  expect(inputWrapper).not.toBeNull();
  expect(headerRow).not.toBeNull();
  expect(headerRow!.scrollWidth).toBeLessThanOrEqual(headerRow!.clientWidth + 1);

  // Switching Team 1's Coder from Claude (effort) to Codex (reasoningEffort) sanitizes stale options.
  await page.getByRole("button", { name: /^Team 1 Coder model\b/ }).click();
  await userEvent.keyboard("GPT-5.4");
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  const switchedPatch = state.onPatch.mock.calls.at(-1)?.[0] as
    | Partial<UnifiedSettings>
    | undefined;
  const switchedTeam1 = switchedPatch?.agentTeams?.find((team) => team.id === "team1");
  expect(switchedTeam1?.assignments.coder).toEqual(
    createModelSelection(codexInstanceId, "gpt-5.4"),
  );
  expect(switchedPatch?.agentRoleAssignments?.coder).toEqual(
    createModelSelection(codexInstanceId, "gpt-5.4"),
  );
  await expect
    .element(page.getByRole("button", { name: /^Team 1 Coder model\b/ }))
    .toHaveTextContent("GPT-5.4");

  // Team 2 keeps its own Coder assignment when Team 1's assignment is cleared.
  await page.getByRole("button", { name: "Clear Team 1 Coder model", exact: true }).click();
  await page.getByRole("button", { name: /^Team 2\b/ }).click();
  await expect
    .element(page.getByRole("button", { name: /^Team 2 Coder model\b/ }))
    .toHaveTextContent("Sonnet 4.6High");
  await page.getByRole("button", { name: "Clear Team 2 Coder model", exact: true }).click();
  const clearedPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings> | undefined;
  expect(
    clearedPatch?.agentTeams?.find((team) => team.id === "team1")?.assignments.orchestrator,
  ).toEqual(orchestratorSelection);
  expect(
    clearedPatch?.agentTeams?.find((team) => team.id === "team2")?.assignments.coder,
  ).toBeUndefined();

  // Add, rename, duplicate, and remove a named team.
  await page.getByRole("button", { name: "Add team" }).click();
  const addedPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings> | undefined;
  expect(addedPatch?.agentTeams).toHaveLength(3);
  await expect.element(page.getByRole("textbox", { name: "Team name" })).toHaveValue("New team");
  await page.getByRole("textbox", { name: "Team name" }).fill("Cheap models");
  await page.getByRole("textbox", { name: "Coder role name" }).click();
  await expect
    .poll(() =>
      state.onPatch.mock.calls.some((call) =>
        (call[0] as Partial<UnifiedSettings>).agentTeams?.some(
          (team) => team.label === "Cheap models",
        ),
      ),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Duplicate Cheap models" }).click();
  const duplicatedPatch = state.onPatch.mock.calls.at(-1)?.[0] as
    | Partial<UnifiedSettings>
    | undefined;
  expect(duplicatedPatch?.agentTeams?.some((team) => team.label === "Cheap models copy")).toBe(
    true,
  );
  await page.getByRole("button", { name: "Remove Cheap models copy", exact: true }).click();
  const removedPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings> | undefined;
  expect(removedPatch?.agentTeams).toHaveLength(3);

  // Reset restores the two empty legacy teams and clears their mirrored fields.
  const resetBtn = page.getByRole("button", { name: "agent team" });
  await expect.element(resetBtn).toBeVisible();
  await resetBtn.click();
  const resetPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings> | undefined;
  expect(resetPatch?.agentRoles?.map(({ id }) => id)).toEqual([
    "orchestrator",
    "coder",
    "reviewer",
  ]);
  expect(resetPatch?.agentRoleAssignments).toEqual({});
  expect(resetPatch?.agentTeams).toEqual([
    { id: "team1", label: "Team 1", assignments: {} },
    { id: "team2", label: "Team 2", assignments: {} },
  ]);
});

it("clamps the review rounds input on blur when the saved value is already 100", async () => {
  state.onPatch.mockReset();
  const settings: UnifiedSettings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    adaptiveExecution: {
      ...DEFAULT_UNIFIED_SETTINGS.adaptiveExecution,
      orchestrationPolicy: {
        ...DEFAULT_UNIFIED_SETTINGS.adaptiveExecution.orchestrationPolicy,
        maxReviewRounds: 100,
      },
    },
  };

  await using _screen = await render(
    <AgentTeamSettings
      entries={entries}
      providers={providers}
      settings={settings}
      environmentId={null}
      scopeKey="test-adaptive-scope"
      mixed={false}
      modelDisabledReason={() => null}
    />,
  );

  const input = page.getByRole("spinbutton", { name: "Max review rounds" });
  await input.fill("101");
  await userEvent.tab();
  await expect.element(input).toHaveValue(100);
  expect(state.onPatch).not.toHaveBeenCalled();
});

it("commits role renames on blur and preserves usageSaver when resetting adaptive strategy", async () => {
  state.onPatch.mockReset();
  using mount = narrowContainer();

  const inspectorSelection = createModelSelection(claudeInstanceId, "claude-sonnet-4-6", [
    { id: "effort", value: "high" },
  ]);

  function ControlledMixedSettings() {
    const [settings, setSettings] = useState<UnifiedSettings>(() => ({
      ...DEFAULT_UNIFIED_SETTINGS,
      agentTeams: [
        {
          id: "release",
          label: "Release",
          assignments: {
            coder: inspectorSelection,
            inspector: inspectorSelection,
            reviewer: inspectorSelection,
          },
        },
        {
          id: "fallback",
          label: "Fallback",
          assignments: { inspector: inspectorSelection },
        },
      ],
      adaptiveExecution: {
        ...DEFAULT_UNIFIED_SETTINGS.adaptiveExecution,
        executionMode: "hybrid",
        usageSaver: {
          mode: "efficiency-first",
          preserveVerificationQuality: false,
        },
      },
    }));
    state.onPatch.mockImplementation((patch: Partial<UnifiedSettings>) => {
      setSettings((prev) => ({
        ...prev,
        ...patch,
      }));
    });
    return (
      <AgentTeamSettings
        entries={entries}
        providers={providers}
        settings={settings}
        environmentId={null}
        scopeKey="test-adaptive-scope"
        mixed={false}
        modelDisabledReason={() => null}
      />
    );
  }

  await using _screen = await render(<ControlledMixedSettings />, { container: mount.container });

  const coderInput = page.getByRole("textbox", { name: "Coder role name" });
  await coderInput.fill("Implementer");
  await page.getByRole("textbox", { name: "Orchestrator role name" }).click();
  await expect
    .poll(() =>
      state.onPatch.mock.calls.some((call) =>
        (call[0] as Partial<UnifiedSettings>).agentRoles?.some(
          (role) => role.label === "Implementer",
        ),
      ),
    )
    .toBe(true);

  const renamePatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
  expect(renamePatch.agentTeams?.[0]?.assignments.inspector).toEqual(inspectorSelection);
  expect(renamePatch.agentRoleAssignments?.inspector).toEqual(inspectorSelection);

  await page.getByRole("textbox", { name: "Implementer instructions" }).fill("Check callers.");
  await page.getByRole("textbox", { name: "Orchestrator role name" }).click();
  const promptPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
  expect(promptPatch.agentRoles?.find((role) => role.id === "coder")?.prompt).toBe(
    "Check callers.",
  );
  expect(promptPatch.agentTeams?.[0]?.assignments.inspector).toEqual(inspectorSelection);

  await page.getByRole("button", { name: "Remove Implementer", exact: true }).click();
  const removalPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
  expect(removalPatch.agentTeams?.[0]?.assignments).toEqual({
    inspector: inspectorSelection,
    reviewer: inspectorSelection,
  });

  await expect
    .element(page.getByRole("button", { name: /^Release Inspector model\b/ }))
    .toHaveTextContent("Sonnet 4.6High");
  await page.getByRole("button", { name: "Clear Release Inspector model" }).click();
  const clearPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
  expect(clearPatch.agentTeams?.[0]?.assignments).toEqual({ reviewer: inspectorSelection });
  expect(clearPatch.agentTeams?.[1]?.assignments.inspector).toEqual(inspectorSelection);
  await expect
    .element(page.getByRole("button", { name: /^Release Inspector model\b/ }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: /^Fallback\b/ }).click();
  await expect
    .element(page.getByRole("button", { name: "Clear Fallback Inspector model" }))
    .toBeVisible();

  const strategyReset = page.getByRole("button", { name: "execution strategy" });
  await expect.element(strategyReset).toBeVisible();
  await strategyReset.click();
  const adaptivePatch = state.onPatch.mock.calls.at(-1)?.[0] as
    | Partial<UnifiedSettings>
    | undefined;
  expect(adaptivePatch?.adaptiveExecution).toEqual({
    executionMode: DEFAULT_UNIFIED_SETTINGS.adaptiveExecution.executionMode,
    capabilities: DEFAULT_UNIFIED_SETTINGS.adaptiveExecution.capabilities,
    orchestrationPolicy: DEFAULT_UNIFIED_SETTINGS.adaptiveExecution.orchestrationPolicy,
  });
});

it("reorders team priority with Make preferred, step buttons, and respects readOnly", async () => {
  state.onPatch.mockReset();

  const claudeSel = createModelSelection(claudeInstanceId, "claude-sonnet-4-6");
  const geminiSel = createModelSelection(codexInstanceId, "gpt-5.4", [
    { id: "reasoningEffort", value: "low" },
  ]);
  const bestSel = createModelSelection(codexInstanceId, "gpt-5.4", [
    { id: "reasoningEffort", value: "high" },
  ]);

  const initialTeams: ReadonlyArray<AgentTeam> = [
    { id: "team1", label: "T.Claude", assignments: { orchestrator: claudeSel, coder: claudeSel } },
    { id: "team2", label: "T.Gemini", assignments: { orchestrator: geminiSel, coder: geminiSel } },
    { id: "team-best", label: "T.Best", assignments: { orchestrator: bestSel, coder: bestSel } },
  ];

  {
    await using _screen = await render(<ControlledAgentTeamSettings initialTeams={initialTeams} />);
    const list = page.getByRole("list", { name: "Agent teams, preferred first" });

    await expect
      .element(list.getByRole("button", { name: /^T\.Claude\b/ }))
      .toHaveTextContent("T.ClaudePreferred");
    await expect
      .element(list.getByRole("button", { name: /^T\.Gemini\b/ }))
      .toHaveTextContent("T.GeminiFallback");
    await expect
      .element(list.getByRole("button", { name: "Move T.Claude up", exact: true }))
      .toBeDisabled();
    await expect
      .element(list.getByRole("button", { name: "Move T.Best down", exact: true }))
      .toBeDisabled();

    await list.getByRole("button", { name: /^T\.Best\b/ }).click();
    await page.getByRole("button", { name: "Make preferred", exact: true }).click();

    const makePreferredPatch = state.onPatch.mock.calls.at(-1)?.[0] as
      | Partial<UnifiedSettings>
      | undefined;
    expect(makePreferredPatch?.agentTeams?.map((t) => t.id)).toEqual([
      "team-best",
      "team1",
      "team2",
    ]);
    expect(makePreferredPatch?.agentTeams?.[0]?.assignments).toEqual({
      orchestrator: bestSel,
      coder: bestSel,
    });
    expect(makePreferredPatch?.agentTeams?.[1]?.assignments).toEqual({
      orchestrator: claudeSel,
      coder: claudeSel,
    });
    expect(makePreferredPatch?.agentRoleAssignments).toEqual({
      orchestrator: bestSel,
      coder: bestSel,
    });
    expect(
      makePreferredPatch?.agentRoles?.find((r) => r.id === "orchestrator")?.fallbackModelSelection,
    ).toEqual(claudeSel);
    await expect
      .element(list.getByRole("button", { name: /^T\.Best\b/ }))
      .toHaveTextContent("T.BestPreferred");
    await expect
      .element(list.getByRole("button", { name: /^T\.Claude\b/ }))
      .toHaveTextContent("T.ClaudeFallback");

    await list.getByRole("button", { name: "Move T.Best down", exact: true }).click();
    const moveDownPatch = state.onPatch.mock.calls.at(-1)?.[0] as
      | Partial<UnifiedSettings>
      | undefined;
    expect(moveDownPatch?.agentTeams?.map((t) => t.id)).toEqual(["team1", "team-best", "team2"]);
    expect(moveDownPatch?.agentRoleAssignments).toEqual({
      orchestrator: claudeSel,
      coder: claudeSel,
    });
    expect(
      moveDownPatch?.agentRoles?.find((r) => r.id === "coder")?.fallbackModelSelection,
    ).toEqual(bestSel);

    await list.getByRole("button", { name: "Move T.Best up", exact: true }).click();
    const moveUpPatch = state.onPatch.mock.calls.at(-1)?.[0] as
      | Partial<UnifiedSettings>
      | undefined;
    expect(moveUpPatch?.agentTeams?.map((t) => t.id)).toEqual(["team-best", "team1", "team2"]);
    expect(moveUpPatch?.agentTeams?.[0]?.assignments).toEqual({
      orchestrator: bestSel,
      coder: bestSel,
    });
    expect(moveUpPatch?.agentTeams?.[1]?.assignments).toEqual({
      orchestrator: claudeSel,
      coder: claudeSel,
    });
    expect(moveUpPatch?.agentTeams?.[2]?.assignments).toEqual({
      orchestrator: geminiSel,
      coder: geminiSel,
    });
    expect(moveUpPatch?.agentRoleAssignments).toEqual({
      orchestrator: bestSel,
      coder: bestSel,
    });
    expect(moveUpPatch?.agentRoles?.find((r) => r.id === "coder")?.fallbackModelSelection).toEqual(
      claudeSel,
    );
    await expect
      .element(list.getByRole("button", { name: "Move T.Best up", exact: true }))
      .toBeDisabled();
    await expect
      .element(list.getByRole("button", { name: "Move T.Gemini down", exact: true }))
      .toBeDisabled();
  }

  {
    await using _readOnlyScreen = await render(
      <ControlledAgentTeamSettings initialTeams={initialTeams} readOnly />,
    );
    const list = page.getByRole("list", { name: "Agent teams, preferred first" });
    await expect
      .element(list.getByRole("button", { name: "Move T.Claude down", exact: true }))
      .toBeDisabled();
    await expect
      .element(list.getByRole("button", { name: "Move T.Gemini up", exact: true }))
      .toBeDisabled();
    await list.getByRole("button", { name: /^T\.Best\b/ }).click();
    await expect
      .element(page.getByRole("button", { name: "Make preferred", exact: true }))
      .toBeDisabled();
  }
});

it("preserves explicit multi-provider team assignments alongside an OpenAI API instance", async () => {
  const openaiInstanceId = ProviderInstanceId.make("openai-work");
  const multiProviders: ReadonlyArray<ServerProvider> = [
    ...providers,
    {
      instanceId: openaiInstanceId,
      driver: ProviderDriverKind.make("openai"),
      displayName: "OpenAI Work",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", canLogout: true },
      checkedAt: "2026-12-15T00:00:00.000Z",
      models: [
        {
          slug: "gpt-5.4-mini",
          name: "GPT-5.4 Mini",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                currentValue: "none",
                options: [
                  { id: "none", label: "None", isDefault: true },
                  { id: "low", label: "Low" },
                ],
              },
            ],
          },
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  const multiEntries = deriveProviderInstanceEntries(multiProviders);
  const claudeSel = createModelSelection(claudeInstanceId, "claude-sonnet-4-6");
  const codexSel = createModelSelection(codexInstanceId, "gpt-5.4");
  const openaiSel = createModelSelection(openaiInstanceId, "gpt-5.4-mini", [
    { id: "reasoningEffort", value: "none" },
  ]);
  const team: AgentTeam = {
    id: "team-mixed",
    label: "Mixed OpenAI Team",
    assignments: {
      orchestrator: claudeSel,
      coder: codexSel,
      researcher: openaiSel,
    },
  };

  await using screen = await render(
    <AgentTeamSettings
      entries={multiEntries}
      providers={multiProviders}
      settings={{
        ...DEFAULT_UNIFIED_SETTINGS,
        agentRoles: DEFAULT_AGENT_ROLES,
        agentTeams: [team],
        agentRoleAssignments: team.assignments,
      }}
      environmentId={null}
      scopeKey="test-openai-scope"
      mixed={false}
      readOnly={false}
      modelDisabledReason={() => null}
    />,
  );

  expect(screen.container.textContent).toContain("Mixed OpenAI Team");
  expect(screen.container.textContent).toContain("Sonnet 4.6");
  expect(screen.container.textContent).toContain("GPT-5.4");
  expect(screen.container.textContent).toContain("5.4 Mini");
  expect(screen.container.textContent).toContain("None");
});

it("hides built-in planner across legacy, assignment-only, and override editors while preserving saved legacy data and custom roles", async () => {
  state.onPatch.mockReset();

  const claudeSel = createModelSelection(claudeInstanceId, "claude-sonnet-4-6");
  const codexSel = createModelSelection(codexInstanceId, "gpt-5.4");
  const unavailablePlannerSel = createModelSelection(
    ProviderInstanceId.make("retired-provider"),
    "retired-planner",
  );
  const customPlannerRole: AgentRole = {
    id: "custom-planner",
    label: "Release Planner",
    prompt: "Coordinate release windows.",
  };
  const legacyRoles: ReadonlyArray<AgentRole> = [
    ...DEFAULT_AGENT_ROLES.map((role) =>
      role.id === "planner"
        ? {
            ...role,
            prompt: "Legacy custom planner prompt.",
            fallbackModelSelection: codexSel,
          }
        : role,
    ),
    customPlannerRole,
  ];
  const legacyTeams: ReadonlyArray<AgentTeam> = [
    {
      id: "team1",
      label: "Team 1",
      assignments: {
        orchestrator: codexSel,
        planner: unavailablePlannerSel,
        coder: claudeSel,
        reviewer: codexSel,
        "custom-planner": claudeSel,
      },
    },
    {
      id: "team2",
      label: "Team 2",
      assignments: {
        orchestrator: claudeSel,
        planner: codexSel,
        coder: codexSel,
      },
    },
  ];

  // 1. Legacy saved team in Settings: hides built-in Planner, ignores its unavailable model & custom
  // prompt for readiness/prompt-reset, preserves its data & indices across unrelated edits, and
  // keeps custom roles visible.
  {
    function ControlledLegacyTeamSettings() {
      const [settings, setSettings] = useState<UnifiedSettings>(() => ({
        ...DEFAULT_UNIFIED_SETTINGS,
        agentRoles: legacyRoles,
        agentRoleAssignments: legacyTeams[0]!.assignments,
        agentTeams: legacyTeams,
      }));
      state.onPatch.mockImplementation((patch: Partial<UnifiedSettings>) => {
        setSettings((prev) => ({
          ...prev,
          ...(patch.agentRoles !== undefined ? { agentRoles: patch.agentRoles } : {}),
          ...(patch.agentRoleAssignments !== undefined
            ? { agentRoleAssignments: patch.agentRoleAssignments }
            : {}),
          ...(patch.agentTeams !== undefined ? { agentTeams: patch.agentTeams } : {}),
        }));
      });
      return (
        <AgentTeamSettings
          entries={entries}
          providers={providers}
          settings={settings}
          environmentId={null}
          scopeKey="legacy-planner-scope"
          mixed={false}
          modelDisabledReason={(instanceId) =>
            instanceId === unavailablePlannerSel.instanceId ? "Unavailable provider" : null
          }
        />
      );
    }

    await using _screen = await render(<ControlledLegacyTeamSettings />);

    await expect.element(page.getByText("All roles ready")).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Planner role name", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: /^Team 1 Planner model\b/ }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Use default role prompts", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("textbox", { name: "Release Planner role name", exact: true }))
      .toBeVisible();

    // Rename Coder (index 2 in roles because hidden planner is at index 1) and verify indices + legacy planner survive.
    const coderInput = page.getByRole("textbox", { name: "Coder role name", exact: true });
    await coderInput.fill("Builder");
    await page.getByRole("textbox", { name: "Orchestrator role name", exact: true }).click();
    await expect
      .poll(() =>
        state.onPatch.mock.calls.some((call) =>
          (call[0] as Partial<UnifiedSettings>).agentRoles?.some(
            (role) => role.id === "coder" && role.label === "Builder",
          ),
        ),
      )
      .toBe(true);

    const renamePatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
    expect(renamePatch.agentRoles?.map((role) => role.id)).toEqual([
      "orchestrator",
      "planner",
      "coder",
      "reviewer",
      "custom-planner",
    ]);
    expect(renamePatch.agentRoles?.[1]).toMatchObject({
      id: "planner",
      label: "Planner",
      prompt: "Legacy custom planner prompt.",
      fallbackModelSelection: codexSel,
    });
    expect(renamePatch.agentTeams?.[0]?.assignments.planner).toEqual(unavailablePlannerSel);
    expect(renamePatch.agentTeams?.[1]?.assignments.planner).toEqual(codexSel);
    expect(renamePatch.agentRoleAssignments?.planner).toEqual(unavailablePlannerSel);

    // Edit Reviewer instructions (index 3 in roles) and verify hidden planner is untouched.
    await page
      .getByRole("textbox", { name: "Reviewer instructions", exact: true })
      .fill("Audit diff carefully.");
    await page.getByRole("textbox", { name: "Orchestrator role name", exact: true }).click();
    const promptPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
    expect(promptPatch.agentRoles?.[1]?.prompt).toBe("Legacy custom planner prompt.");
    expect(promptPatch.agentRoles?.[3]).toMatchObject({
      id: "reviewer",
      prompt: "Audit diff carefully.",
    });

    // "Use default role prompts" resets visible built-in Reviewer while preserving hidden legacy Planner prompt.
    await page.getByRole("button", { name: "Use default role prompts", exact: true }).click();
    const resetPromptsPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
    expect(resetPromptsPatch.agentRoles?.[1]?.prompt).toBe("Legacy custom planner prompt.");
    expect(resetPromptsPatch.agentRoles?.[3]?.prompt).toBe(
      DEFAULT_AGENT_ROLES.find((role) => role.id === "reviewer")?.prompt,
    );

    // Removing Builder leaves hidden legacy planner intact and offers "+ Coder" without "+ Planner".
    await page.getByRole("button", { name: "Remove Builder", exact: true }).click();
    const removePatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
    expect(removePatch.agentRoles?.map((role) => role.id)).toEqual([
      "orchestrator",
      "planner",
      "reviewer",
      "custom-planner",
    ]);
    expect(removePatch.agentTeams?.[0]?.assignments.planner).toEqual(unavailablePlannerSel);
    await expect.element(page.getByRole("button", { name: "Coder", exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Planner", exact: true }))
      .not.toBeInTheDocument();

    // Reset restores defaults without built-in planner and clears dirty state.
    const resetButton = page.getByRole("button", { name: "agent team" });
    await expect.element(resetButton).toBeVisible();
    await resetButton.click();
    const resetPatch = state.onPatch.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings>;
    expect(resetPatch.agentRoles?.map((role) => role.id)).toEqual([
      "orchestrator",
      "coder",
      "reviewer",
    ]);
    expect(resetPatch.agentRoleAssignments).toEqual({});
    expect(resetPatch.agentTeams).toEqual([
      { id: "team1", label: "Team 1", assignments: {} },
      { id: "team2", label: "Team 2", assignments: {} },
    ]);
    await expect.element(page.getByRole("button", { name: "agent team" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Planner", exact: true }))
      .not.toBeInTheDocument();
  }

  // 2. Assignment-only planner in a thread-override AgentTeamEditor: stays hidden, ignored for
  // readiness, no "+ Planner" preset, and preserved when an unrelated role assignment changes.
  {
    const onOverrideUpdate = vi.fn();
    const rolesWithoutPlanner = DEFAULT_AGENT_ROLES.filter((role) => role.id !== "planner");
    const overrideTeams: ReadonlyArray<AgentTeam> = [
      {
        id: "team1",
        label: "Thread Team",
        assignments: {
          orchestrator: codexSel,
          planner: unavailablePlannerSel,
          coder: claudeSel,
          reviewer: codexSel,
        },
      },
    ];

    await using _editorScreen = await render(
      <AgentTeamEditor
        entries={entries}
        providers={providers}
        settings={DEFAULT_UNIFIED_SETTINGS}
        environmentId={null}
        scopeKey="thread-override-scope"
        roles={rolesWithoutPlanner}
        teams={overrideTeams}
        mixed={false}
        modelDisabledReason={(instanceId) =>
          instanceId === unavailablePlannerSel.instanceId ? "Unavailable provider" : null
        }
        update={onOverrideUpdate}
      />,
    );

    await expect.element(page.getByText("All roles ready")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /^Thread Team Planner model\b/ }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Planner", exact: true }))
      .not.toBeInTheDocument();

    await page.getByRole("button", { name: "Clear Thread Team Coder model", exact: true }).click();
    expect(onOverrideUpdate).toHaveBeenCalledTimes(1);
    const overridePatch = onOverrideUpdate.mock.calls[0]?.[0] as {
      readonly agentTeams?: ReadonlyArray<AgentTeam>;
    };
    expect(overridePatch.agentTeams?.[0]?.assignments).toEqual({
      orchestrator: codexSel,
      planner: unavailablePlannerSel,
      reviewer: codexSel,
    });
  }
});
