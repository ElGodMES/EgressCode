import { describe, expect, it } from "vite-plus/test";
import {
  ALL_BUILT_IN_AGENT_ROLES,
  EXECUTION_MODES,
  ProviderDriverKind,
  ProviderInstanceId,
  SPECIALIST_AGENT_ROLES,
  USAGE_SAVER_MODES,
  type ExecutionMode,
  type UsageSaverMode,
} from "@egresscode/contracts";
import { createModelSelection } from "@egresscode/shared/model";

import {
  agentTeamSendBlockReason,
  applyTeamSendOverridePatch,
  buildAgentTeamSendPlan,
  getAntigravityProviderSendBlockReason,
  isAgentTeamThread,
  lastStartedTeamSlot,
  readTeamSendOverride,
  resolveAdaptiveExecutionSendPlan,
  resolveComposerTeamSendPlan,
  resolveAdaptiveIdleCompactionMode,
  resolveAdaptiveTurnIdleCompaction,
  resolveAgentTeamSend,
  resolveAvailableAgentRoles,
  resolveDefaultInspectorSelection,
  resolveEffectiveAdaptiveExecutionSettings,
  resolveRouteTeamPendingHandoffSelection,
  resolveUsageSaverExecutionProfile,
  toTeamSendProviderEntry,
  type TeamSendProviderEntry,
} from "./teamSendPlan.ts";

const claudeId = ProviderInstanceId.make("claude-inst");
const codexId = ProviderInstanceId.make("codex-inst");
const geminiId = ProviderInstanceId.make("gemini-inst");
const acpId = ProviderInstanceId.make("acp-inst");

const reasoningCapabilities = {
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning effort",
      type: "select" as const,
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    },
  ],
};

const readyEntries: ReadonlyArray<TeamSendProviderEntry> = [
  {
    instanceId: claudeId,
    displayName: "Claude",
    driverKind: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    isAvailable: true,
    status: "ready",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        isCustom: false,
        capabilities: reasoningCapabilities,
      },
    ],
  },
  {
    instanceId: codexId,
    displayName: "Codex",
    driverKind: ProviderDriverKind.make("codex"),
    enabled: true,
    isAvailable: true,
    status: "ready",
    models: [
      {
        slug: "gpt-5-4",
        name: "GPT 5.4",
        isCustom: false,
        capabilities: reasoningCapabilities,
      },
    ],
  },
  {
    instanceId: geminiId,
    displayName: "Gemini",
    driverKind: ProviderDriverKind.make("antigravity"),
    enabled: true,
    isAvailable: true,
    status: "ready",
    models: [
      {
        slug: "gemini-3-flash",
        name: "Gemini 3 Flash",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thinking_level",
              label: "Thinking",
              type: "select" as const,
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ],
  },
];

const orchestratorSel = createModelSelection(claudeId, "claude-sonnet-4-6", [
  { id: "reasoningEffort", value: "high" },
]);
const coderSel = createModelSelection(codexId, "gpt-5-4");
const reviewerSel = createModelSelection(geminiId, "gemini-3-flash");

const baseAssignments = {
  orchestrator: orchestratorSel,
  coder: coderSel,
  reviewer: reviewerSel,
};

describe("explicit composer team slot", () => {
  it("only restores the last started run and honors an accepted Single agent steer", () => {
    const projection = {
      runs: [
        { userMessageId: "first", startedAt: "now", status: "running" },
        { userMessageId: "future", startedAt: null, status: "queued" },
      ],
      messages: [
        { id: "first", teamSlot: "team2", acceptedTeamSteer: { slot: null } },
        { id: "future", teamSlot: "team1" },
      ],
    } as const;
    expect(lastStartedTeamSlot(projection)).toBeNull();
  });

  it("dispatches two explicit roles sharing a model with their own options", () => {
    const worker = createModelSelection(claudeId, orchestratorSel.model, [
      { id: "reasoningEffort", value: "low" },
    ]);
    const result = resolveComposerTeamSendPlan({
      teamSlot: "team2",
      messageText: "continue",
      isExistingTeam: false,
      providerInstanceEntries: readyEntries,
      roles: [
        { id: "orchestrator", label: "Lead", fallbackModelSelection: orchestratorSel },
        { id: "coder", label: "Coder", fallbackModelSelection: worker },
      ],
    });
    expect(result.teamBlockReason).toBeNull();
    expect(result.teamPlan?.selection).toEqual(orchestratorSel);
    expect(result.teamPlan?.leadPrompt).toContain(`options ${JSON.stringify(worker.options)}`);
  });

  it("dispatches a custom named team roster", () => {
    const result = resolveComposerTeamSendPlan({
      teamSlot: "cheap-models",
      messageText: "continue",
      isExistingTeam: false,
      providerInstanceEntries: readyEntries,
      roles: [
        { id: "orchestrator", label: "Lead" },
        { id: "coder", label: "Coder" },
      ],
      roleAssignments: { orchestrator: orchestratorSel },
      agentTeams: [
        {
          id: "cheap-models",
          label: "Cheap models",
          assignments: { orchestrator: coderSel, coder: reviewerSel },
        },
      ],
    });

    expect(result.teamBlockReason).toBeNull();
    expect(result.teamPlan?.selection).toEqual(coderSel);
    expect(result.teamPlan?.leadPrompt).toContain("Coder");
    expect(result.teamPlan?.leadPrompt).toContain("gemini-3-flash");
  });

  it.each(["enabled", "disabled", "auto"] as const)(
    "overrides %s delegation policy on an existing thread",
    (teamPolicy) => {
      const input = {
        messageText: "continue",
        isExistingTeam: true,
        adaptiveSettings: { executionMode: "native" as const, capabilities: { teamPolicy } },
        providerInstanceEntries: readyEntries,
        roleAssignments: baseAssignments,
        roles: [
          { id: "orchestrator", label: "Lead", fallbackModelSelection: coderSel },
          { id: "worker", label: "Worker", fallbackModelSelection: reviewerSel },
        ],
      };
      expect(
        resolveAdaptiveExecutionSendPlan({ ...input, teamSlot: "team2" }).teamPlan?.selection
          .instanceId,
      ).toBe(codexId);
      expect(resolveAdaptiveExecutionSendPlan({ ...input, teamSlot: null }).teamPlan).toBeNull();
      const missing = resolveAdaptiveExecutionSendPlan({ ...input, roles: [], teamSlot: "team2" });
      expect(missing.teamPlan).toBeNull();
      expect(missing.teamBlockReason).toBe("no-orchestrator");
      const offline = resolveComposerTeamSendPlan({
        ...input,
        teamSlot: "team2",
        composerSelection: orchestratorSel,
        providerInstanceEntries: readyEntries.map((entry) =>
          entry.instanceId === codexId ? { ...entry, isAvailable: false } : entry,
        ),
      });
      expect(offline.teamPlan).toBeNull();
      expect(offline.teamBlockReason).toBe("orchestrator-unavailable");
    },
  );
});

describe("teamSendPlan core team planning", () => {
  it("builds initial and follow-up team plans with assigned specialist roles and no implicit Inspector", () => {
    const specialistAssignments = new Map([
      ["orchestrator", orchestratorSel],
      ["coder", coderSel],
      ["security-reviewer", reviewerSel],
    ]);

    const initial = buildAgentTeamSendPlan({
      selections: [orchestratorSel, coderSel, reviewerSel],
      providerInstanceEntries: readyEntries,
      messageText: "Harden OAuth token verification",
      roleAssignments: specialistAssignments,
    });

    expect(initial).not.toBeNull();
    expect(initial?.selection.instanceId).toBe(claudeId);
    expect(initial?.promptEffort).toBe("high");
    expect(isAgentTeamThread([{ text: initial!.leadPrompt }])).toBe(true);
    expect(initial?.leadPrompt).toContain("Security Reviewer (Gemini)");
    expect(initial?.leadPrompt).not.toContain("Inspector (Gemini)");
    expect(initial?.leadPrompt).toContain("User request:");

    const followUp = buildAgentTeamSendPlan({
      selections: [orchestratorSel, coderSel, reviewerSel],
      providerInstanceEntries: readyEntries,
      messageText: "Add regression tests",
      roleAssignments: specialistAssignments,
      isFollowUp: true,
    });

    expect(followUp).not.toBeNull();
    expect(followUp?.leadPrompt).toContain("User follow-up request:");
  });

  it("includes all specialist roles in ALL_BUILT_IN_AGENT_ROLES and resolves them alongside custom roles", () => {
    expect(SPECIALIST_AGENT_ROLES.length).toBeGreaterThanOrEqual(8);
    expect(ALL_BUILT_IN_AGENT_ROLES.length).toBeGreaterThan(SPECIALIST_AGENT_ROLES.length);

    const resolved = resolveAvailableAgentRoles(
      [
        { id: "orchestrator", label: "Lead", prompt: "Custom lead brief" },
        { id: "coder", label: "Builder", prompt: "Custom coder brief" },
      ],
      { assignedRoleIds: ["orchestrator", "coder", "test-engineer"] },
    );
    expect(resolved.some((role) => role.id === "test-engineer")).toBe(true);
    expect(resolved.some((role) => role.id === "performance-specialist")).toBe(false);
  });

  it("preserves dynamic ACP options when descriptor list is empty and sanitizes unsupported options", () => {
    const acpEntry: TeamSendProviderEntry = {
      instanceId: acpId,
      displayName: "Custom ACP",
      driverKind: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      isAvailable: true,
      status: "ready",
      models: [
        { slug: "custom-acp-model", name: "ACP Model", isCustom: false, capabilities: null },
      ],
    };
    const acpLead = createModelSelection(acpId, "custom-acp-model", [
      { id: "customFlag", value: "on" },
    ]);
    const invalidOptionCoder = createModelSelection(codexId, "gpt-5-4", [
      { id: "nonexistentOption", value: "true" },
      { id: "reasoningEffort", value: "medium" },
    ]);

    const plan = buildAgentTeamSendPlan({
      selections: [acpLead, invalidOptionCoder],
      providerInstanceEntries: [...readyEntries, acpEntry],
      messageText: "Run ACP lead",
      roleAssignments: new Map([
        ["orchestrator", acpLead],
        ["coder", invalidOptionCoder],
      ]),
    });

    expect(plan).not.toBeNull();
    expect(plan?.selection.options).toEqual([{ id: "customFlag", value: "on" }]);
    expect(plan?.leadPrompt).not.toContain("nonexistentOption");
    expect(plan?.leadPrompt).toContain("reasoningEffort");
  });

  it("resolves Flash inspector automatically and adapts ServerProvider snapshots for Mobile", () => {
    const mobileServerProvider: Parameters<typeof toTeamSendProviderEntry>[0] = {
      instanceId: geminiId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity Mobile",
      enabled: true,
      installed: true,
      status: "ready",
      availability: "available",
      auth: { status: "authenticated" },
      models: readyEntries[2]!.models,
    };
    const adapted = toTeamSendProviderEntry(mobileServerProvider);
    const inspector = resolveDefaultInspectorSelection([adapted]);
    expect(inspector).toEqual({
      instanceId: geminiId,
      model: "gemini-3-flash",
      options: [{ id: "thinking_level", value: "low" }],
    });
  });

  it("reports accurate agentTeamSendBlockReason and Antigravity send blocks", () => {
    expect(
      agentTeamSendBlockReason({
        selections: [orchestratorSel, coderSel],
        roleAssignments: undefined,
        providerInstanceEntries: readyEntries,
      }),
    ).toBe("no-orchestrator");

    expect(
      agentTeamSendBlockReason({
        selections: [orchestratorSel],
        roleAssignments: { orchestrator: orchestratorSel },
        providerInstanceEntries: readyEntries,
      }),
    ).toBe("too-few-models");

    const disabledEntries = readyEntries.map((entry) =>
      entry.instanceId === claudeId ? { ...entry, enabled: false } : entry,
    );
    expect(
      agentTeamSendBlockReason({
        selections: [orchestratorSel, coderSel],
        roleAssignments: baseAssignments,
        providerInstanceEntries: disabledEntries,
      }),
    ).toBe("orchestrator-unavailable");

    expect(
      agentTeamSendBlockReason({
        selections: [orchestratorSel, coderSel],
        roleAssignments: baseAssignments,
        providerInstanceEntries: readyEntries,
      }),
    ).toBeNull();

    expect(
      getAntigravityProviderSendBlockReason(
        {
          driver: ProviderDriverKind.make("antigravity"),
          installed: true,
          auth: { status: "unauthenticated" },
          models: [],
          status: "warning",
        },
        "gemini-3-flash",
      ),
    ).toContain("Sign in");
  });

  it("uses an explicit single-agent override when a draft supplies a null previous slot", () => {
    expect(readTeamSendOverride({}, "draft", null)).toEqual({
      teamSlot: null,
      sendToTeam: false,
      sendWithoutTeam: true,
    });
    expect(readTeamSendOverride({}, "existing")).toEqual({
      sendToTeam: false,
      sendWithoutTeam: false,
    });
  });

  it("keeps per-route TeamSendOverride state isolated across routes", () => {
    let overrides: Readonly<
      Record<string, { readonly sendToTeam: boolean; readonly sendWithoutTeam: boolean }>
    > = {};
    overrides = applyTeamSendOverridePatch(overrides, "thread-a", { sendToTeam: true });

    expect(readTeamSendOverride(overrides, "thread-a")).toEqual({
      sendToTeam: true,
      sendWithoutTeam: false,
    });
    expect(readTeamSendOverride(overrides, "thread-b")).toEqual({
      sendToTeam: false,
      sendWithoutTeam: false,
    });

    const handoffA = resolveRouteTeamPendingHandoffSelection({
      overridesByRouteKey: overrides,
      routeKey: "thread-a",
      selectedModelSelection: coderSel,
      isExistingTeam: false,
      multipleModelSelections: null,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    const handoffB = resolveRouteTeamPendingHandoffSelection({
      overridesByRouteKey: overrides,
      routeKey: "thread-b",
      selectedModelSelection: coderSel,
      isExistingTeam: false,
      multipleModelSelections: null,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });

    expect(handoffA).toEqual(orchestratorSel);
    expect(handoffB).toEqual(coderSel);

    const resA = resolveAgentTeamSend({
      overridesByRouteKey: overrides,
      routeKey: "thread-a",
      isExistingTeam: false,
      multipleModelSelections: null,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
      messageText: "Coordinate workstreams",
    });
    const resB = resolveAgentTeamSend({
      overridesByRouteKey: overrides,
      routeKey: "thread-b",
      isExistingTeam: false,
      multipleModelSelections: null,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
      messageText: "Quick edit",
    });

    expect(resA.kind).toBe("team");
    expect(resB.kind).toBe("none");
  });
});

describe("resolveAdaptiveExecutionSendPlan", () => {
  const modeCases: ReadonlyArray<{
    readonly executionMode: ExecutionMode;
    readonly expectedResolved: "native" | "augmented" | "team" | "hybrid";
    readonly expectedCode: "Mode A" | "Mode B" | "Mode C" | "Mode D";
  }> = [
    { executionMode: "native", expectedResolved: "native", expectedCode: "Mode A" },
    { executionMode: "augmented", expectedResolved: "augmented", expectedCode: "Mode B" },
    { executionMode: "team", expectedResolved: "team", expectedCode: "Mode C" },
    { executionMode: "hybrid", expectedResolved: "hybrid", expectedCode: "Mode D" },
    { executionMode: "manual", expectedResolved: "native", expectedCode: "Mode A" },
    { executionMode: "auto", expectedResolved: "native", expectedCode: "Mode A" },
  ];

  it.each(modeCases)(
    "resolves $executionMode to $expectedResolved ($expectedCode) cleanly",
    ({ executionMode, expectedResolved, expectedCode }) => {
      const preview = resolveAdaptiveExecutionSendPlan({
        adaptiveSettings: { executionMode },
        messageText: "Fix typo in README",
        isExistingTeam: false,
        roleAssignments: baseAssignments,
        providerInstanceEntries: readyEntries,
      });

      expect(preview.requestedMode).toBe(executionMode);
      expect(preview.resolvedMode).toBe(expectedResolved);
      expect(preview.modeCode).toBe(expectedCode);
      expect(preview.rationaleSummary).not.toContain("\u2014");
      if (expectedResolved === "team" || expectedResolved === "hybrid") {
        expect(preview.teamPlan).not.toBeNull();
        expect(preview.activatedCapabilities).toContain("team");
        expect(preview.activatedCapabilities).toContain("reservations");
      } else {
        expect(preview.teamPlan).toBeNull();
      }
    },
  );

  const usageSaverCases: ReadonlyArray<{
    readonly mode: UsageSaverMode;
    readonly expectedIdleCompaction: "beforeCacheExpires" | "onReturn";
    readonly minParallel: number;
    readonly maxParallel: number;
  }> = [
    {
      mode: "efficiency-first",
      expectedIdleCompaction: "beforeCacheExpires",
      minParallel: 1,
      maxParallel: 2,
    },
    { mode: "balanced", expectedIdleCompaction: "onReturn", minParallel: 4, maxParallel: 4 },
    { mode: "quality-first", expectedIdleCompaction: "onReturn", minParallel: 4, maxParallel: 8 },
    {
      mode: "maximum-verification",
      expectedIdleCompaction: "onReturn",
      minParallel: 6,
      maxParallel: 16,
    },
    {
      mode: "custom",
      expectedIdleCompaction: "beforeCacheExpires",
      minParallel: 3,
      maxParallel: 3,
    },
  ];

  it.each(usageSaverCases)(
    "maps UsageSaverMode $mode to expected compaction and parallelism bounds",
    ({ mode, expectedIdleCompaction, minParallel, maxParallel }) => {
      const usageSaver =
        mode === "custom"
          ? {
              mode,
              preserveVerificationQuality: true,
              customBudget: { maxTotalTokens: 80_000, maxParallelSubagents: 3 },
            }
          : { mode, preserveVerificationQuality: true };

      const profile = resolveUsageSaverExecutionProfile(usageSaver);
      expect(profile.idleCompactionMode).toBe(expectedIdleCompaction);
      expect(profile.maxParallelAgents).toBeGreaterThanOrEqual(minParallel);
      expect(profile.maxParallelAgents).toBeLessThanOrEqual(maxParallel);

      const preview = resolveAdaptiveExecutionSendPlan({
        adaptiveSettings: { executionMode: "auto", usageSaver },
        messageText: "Inspect error",
        isExistingTeam: false,
        roleAssignments: baseAssignments,
        providerInstanceEntries: readyEntries,
      });
      expect(preview.idleCompactionMode).toBe(expectedIdleCompaction);
      expect(preview.turnIdleCompaction).toBe(expectedIdleCompaction);
    },
  );

  it("covers every ExecutionMode x UsageSaverMode matrix cell without throwing or emitting em-dashes", () => {
    const matrix: Array<{ readonly mode: ExecutionMode; readonly saver: UsageSaverMode }> = [];
    for (const mode of EXECUTION_MODES) {
      for (const saver of USAGE_SAVER_MODES) {
        matrix.push({ mode, saver });
      }
    }
    expect(matrix).toHaveLength(EXECUTION_MODES.length * USAGE_SAVER_MODES.length);
    for (const { mode, saver } of matrix) {
      const preview = resolveAdaptiveExecutionSendPlan({
        adaptiveSettings: {
          executionMode: mode,
          usageSaver: { mode: saver, preserveVerificationQuality: true },
        },
        messageText: "Implement feature with unit tests",
        isExistingTeam: false,
        roleAssignments: baseAssignments,
        providerInstanceEntries: readyEntries,
      });
      expect(["native", "augmented", "team", "hybrid"]).toContain(preview.resolvedMode);
      expect(preview.rationaleSummary.length).toBeGreaterThan(0);
      expect(preview.rationaleSummary).not.toContain("\u2014");
    }
  });

  it("respects default resting state, capability overrides, and graceful downgrade when team is unavailable", () => {
    const resting = resolveAdaptiveExecutionSendPlan({
      messageText: "Rename variable",
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(resting.isDefaultRestingState).toBe(true);
    expect(resting.resolvedMode).toBe("native");

    const manualAugmented = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: {
        executionMode: "manual",
        capabilities: {
          scratchpadPolicy: "enabled",
          checklistPolicy: "disabled",
          teamPolicy: "disabled",
        },
      },
      messageText: "Track findings",
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(manualAugmented.resolvedMode).toBe("augmented");
    expect(manualAugmented.activatedCapabilities).toContain("scratchpad");
    expect(manualAugmented.activatedCapabilities).not.toContain("checklist");
    expect(manualAugmented.activatedCapabilities).not.toContain("team");

    const downgraded = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: { executionMode: "auto" },
      messageText:
        "Refactor auth token validation across web and mobile in parallel workstreams with full security audit",
      workspaceRootCount: 2,
      isExistingTeam: false,
      roleAssignments: undefined,
      providerInstanceEntries: readyEntries,
    });
    expect(downgraded.resolvedMode).toBe("augmented");
    expect(downgraded.reasonCodes).toContain("team_unavailable_downgraded");
    expect(downgraded.recommendedRoles).toContain("security-reviewer");
    expect(downgraded.recommendedRoles).toContain("integration-specialist");
  });

  it("auto-selects Mode D hybrid for uncertain medium-complex tasks and Mode C team for multi-workstream tasks", () => {
    const hybrid = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: { executionMode: "auto" },
      messageText: "Why does the race condition crash intermittently under load?",
      signals: { complexityScore: 0.55, uncertaintyScore: 0.72, parallelizableWorkstreams: 1 },
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(hybrid.resolvedMode).toBe("hybrid");
    expect(hybrid.modeCode).toBe("Mode D");
    expect(hybrid.teamPlan).not.toBeNull();
    expect(hybrid.recommendedRoles).toContain("debugger");

    const team = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: { executionMode: "auto" },
      messageText: "Run parallel workstreams across contracts, server, web and mobile",
      signals: { complexityScore: 0.85, parallelizableWorkstreams: 3 },
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(team.resolvedMode).toBe("team");
    expect(team.modeCode).toBe("Mode C");
    expect(team.teamPlan).not.toBeNull();
    expect(team.recommendedRoles).toContain("architect");
  });

  it("merges route overrides cleanly and honors explicit idleCompaction off", () => {
    const merged = resolveEffectiveAdaptiveExecutionSettings(
      {
        executionMode: "auto",
        orchestrationPolicy: { maxParallelAgents: 6, reservationConflictMode: "enforce" },
        usageSaver: {
          mode: "custom",
          preserveVerificationQuality: true,
          customBudget: { maxInputTokens: 64_000, maxParallelSubagents: 5 },
        },
      },
      {
        executionMode: "hybrid",
        capabilities: { scratchpadPolicy: "enabled" },
        usageSaver: { customBudget: { maxParallelSubagents: 2 } },
      },
    );
    expect(merged.executionMode).toBe("hybrid");
    expect(merged.capabilities.scratchpadPolicy).toBe("enabled");
    expect(merged.orchestrationPolicy.maxParallelAgents).toBe(6);
    expect(merged.orchestrationPolicy.reservationConflictMode).toBe("enforce");
    expect(merged.usageSaver.customBudget).toEqual({
      maxInputTokens: 64_000,
      maxParallelSubagents: 2,
    });

    const idleOff = resolveAdaptiveIdleCompactionMode({
      usageSaver: { mode: "efficiency-first", preserveVerificationQuality: true },
      configuredIdleCompaction: "off",
    });
    expect(idleOff).toBe("off");
    expect(resolveAdaptiveTurnIdleCompaction(idleOff)).toBeUndefined();
  });

  it("routes explicit teamSlot:null Single Agent through enabled local capabilities without team delegation and honors native/disabled opt-outs", () => {
    const substantialPrompt =
      "1. Audit OAuth token validation in apps/server/src/auth.ts\n2. Update login state in apps/web/src/auth.tsx\n3. Add regression tests in apps/server/src/auth.test.ts";

    const soloSubstantial = resolveAdaptiveExecutionSendPlan({
      teamSlot: null,
      adaptiveSettings: { executionMode: "auto" },
      messageText: substantialPrompt,
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(soloSubstantial.resolvedMode).toBe("augmented");
    expect(soloSubstantial.teamPlan).toBeNull();
    expect(soloSubstantial.teamBlockReason).toBeNull();
    expect(soloSubstantial.activatedCapabilities).toContain("scratchpad");
    expect(soloSubstantial.activatedCapabilities).toContain("checklist");
    expect(soloSubstantial.activatedCapabilities).toContain("review");
    expect(soloSubstantial.activatedCapabilities).not.toContain("team");
    expect(soloSubstantial.activatedCapabilities).not.toContain("reservations");
    expect(soloSubstantial.recommendedRoles).toEqual([]);
    expect(soloSubstantial.maxParallelAgents).toBe(1);

    const soloLight = resolveAdaptiveExecutionSendPlan({
      teamSlot: null,
      adaptiveSettings: { executionMode: "auto" },
      messageText: "Fix typo in README",
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(soloLight.resolvedMode).toBe("native");
    expect(soloLight.teamPlan).toBeNull();

    const soloDisabledPolicies = resolveAdaptiveExecutionSendPlan({
      teamSlot: null,
      adaptiveSettings: {
        executionMode: "auto",
        capabilities: {
          scratchpadPolicy: "disabled",
          checklistPolicy: "disabled",
          teamPolicy: "enabled",
        },
      },
      messageText: "Update parser in src/parser.ts and src/lexer.ts with 3 steps",
      signals: {
        complexityScore: 0.5,
        riskScore: 0.1,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        estimatedFileCount: 3,
        estimatedStepCount: 3,
      },
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(soloDisabledPolicies.resolvedMode).toBe("native");
    expect(soloDisabledPolicies.activatedCapabilities).not.toContain("scratchpad");
    expect(soloDisabledPolicies.activatedCapabilities).not.toContain("checklist");
    expect(soloDisabledPolicies.activatedCapabilities).not.toContain("team");
    expect(soloDisabledPolicies.teamPlan).toBeNull();

    const soloExplicitNative = resolveAdaptiveExecutionSendPlan({
      teamSlot: null,
      adaptiveSettings: { executionMode: "native" },
      messageText: substantialPrompt,
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(soloExplicitNative.resolvedMode).toBe("native");
    expect(soloExplicitNative.activatedCapabilities).not.toContain("scratchpad");
    expect(soloExplicitNative.activatedCapabilities).not.toContain("checklist");
    expect(soloExplicitNative.activatedCapabilities).not.toContain("review");
    expect(soloExplicitNative.teamPlan).toBeNull();

    const namedTeamOverDisabledPolicy = resolveAdaptiveExecutionSendPlan({
      teamSlot: "team1",
      adaptiveSettings: {
        executionMode: "auto",
        capabilities: {
          scratchpadPolicy: "auto",
          checklistPolicy: "auto",
          teamPolicy: "disabled",
        },
      },
      messageText: substantialPrompt,
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(namedTeamOverDisabledPolicy.resolvedMode).toBe("team");
    expect(namedTeamOverDisabledPolicy.teamPlan).not.toBeNull();
  });

  it("enforces explicit-only Manual Single Agent capabilities across the full 162-case matrix while preserving named teams and idle compaction", () => {
    const policies = ["auto", "enabled", "disabled"] as const;
    const savers = ["efficiency-first", "balanced", "maximum-verification"] as const;
    const prompts = [
      "Fix typo in README",
      "1. Audit OAuth authentication and token validation in apps/server/src/auth.ts\n2. Harden permission checks in apps/server/src/guard.ts\n3. Add security regression tests in apps/server/src/auth.test.ts",
    ] as const;

    let checked = 0;
    for (const scratchpadPolicy of policies) {
      for (const checklistPolicy of policies) {
        for (const teamPolicy of policies) {
          for (const saver of savers) {
            for (const messageText of prompts) {
              checked += 1;
              const preview = resolveAdaptiveExecutionSendPlan({
                teamSlot: null,
                adaptiveSettings: {
                  executionMode: "manual",
                  capabilities: {
                    scratchpadPolicy,
                    checklistPolicy,
                    teamPolicy,
                  },
                  usageSaver: { mode: saver, preserveVerificationQuality: true },
                },
                messageText,
                isExistingTeam: false,
                roleAssignments: baseAssignments,
                providerInstanceEntries: readyEntries,
              });
              const expectedLocalCaps = [
                ...(scratchpadPolicy === "enabled" ? (["scratchpad"] as const) : []),
                ...(checklistPolicy === "enabled" ? (["checklist"] as const) : []),
              ];
              expect(preview.resolvedMode).toBe(
                expectedLocalCaps.length > 0 ? "augmented" : "native",
              );
              expect(preview.activatedCapabilities.filter((cap) => cap !== "compaction")).toEqual(
                expectedLocalCaps,
              );
              expect(preview.activatedCapabilities).toContain("compaction");
              expect(preview.teamPlan).toBeNull();
              expect(preview.recommendedRoles).toEqual([]);
              expect(preview.maxParallelAgents).toBe(1);
            }
          }
        }
      }
    }
    expect(checked).toBe(162);

    const idleOff = resolveAdaptiveExecutionSendPlan({
      teamSlot: null,
      adaptiveSettings: {
        executionMode: "manual",
        capabilities: {
          scratchpadPolicy: "auto",
          checklistPolicy: "enabled",
          teamPolicy: "enabled",
        },
      },
      configuredIdleCompaction: "off",
      messageText: prompts[1],
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(idleOff.activatedCapabilities).toEqual(["checklist"]);
    expect(idleOff.idleCompactionMode).toBe("off");

    const namedTeamManual = resolveAdaptiveExecutionSendPlan({
      teamSlot: "team1",
      adaptiveSettings: {
        executionMode: "manual",
        capabilities: {
          scratchpadPolicy: "auto",
          checklistPolicy: "enabled",
          teamPolicy: "disabled",
        },
      },
      messageText: prompts[1],
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: readyEntries,
    });
    expect(namedTeamManual.resolvedMode).toBe("team");
    expect(namedTeamManual.teamPlan).not.toBeNull();
    expect(namedTeamManual.activatedCapabilities).toContain("team");
  });
});

describe("teamSendPlan OpenAI billing isolation", () => {
  const openAiAId = ProviderInstanceId.make("openai-team-a");
  const openAiBId = ProviderInstanceId.make("openai-team-b");
  const openAiDriver = ProviderDriverKind.make("openai");
  const openAiASel = { instanceId: openAiAId, model: "gpt-6.2-sol" };
  const openAiBSel = { instanceId: openAiBId, model: "gpt-6.2-mini" };
  const openAiEntryA: TeamSendProviderEntry = {
    instanceId: openAiAId,
    driverKind: openAiDriver,
    displayName: "OpenAI Team A",
    enabled: true,
    isAvailable: true,
    status: "ready",
    models: [
      {
        slug: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      {
        slug: "gpt-5-mini",
        name: "GPT-5 Mini",
        isCustom: false,
        isDefault: false,
        capabilities: null,
      },
    ],
  };
  const openAiEntryB: TeamSendProviderEntry = {
    instanceId: openAiBId,
    driverKind: openAiDriver,
    displayName: "OpenAI Team B",
    enabled: true,
    isAvailable: true,
    status: "ready",
    models: [
      {
        slug: "gpt-6.2-mini",
        name: "GPT-6.2 Mini",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
  };
  const complexPrompt =
    "1. Audit authentication across apps/server/src/auth.ts and apps/web/src/auth.ts\n2. Refactor token validation in packages/contracts/src/auth.ts\n3. Verify with integration tests";

  it("never auto-selects a native OpenAI instance as the default Inspector while preserving explicit OpenAI Inspector rosters", () => {
    expect(resolveDefaultInspectorSelection([openAiEntryA])).toBeNull();
    expect(resolveDefaultInspectorSelection([openAiEntryA, ...readyEntries])?.instanceId).toBe(
      geminiId,
    );

    const explicitPlan = buildAgentTeamSendPlan({
      selections: [openAiASel, coderSel],
      providerInstanceEntries: [openAiEntryA, ...readyEntries],
      messageText: "Inspect auth flow",
      roleAssignments: new Map([
        ["orchestrator", openAiASel],
        ["coder", coderSel],
        ["inspector", { instanceId: openAiAId, model: "gpt-5-mini" }],
      ]),
    });
    expect(explicitPlan?.selection.instanceId).toBe(openAiAId);
    expect(explicitPlan?.leadPrompt).toContain("Inspector (OpenAI Team A)");
  });

  it("never falls back team lead out of, into, or between native OpenAI accounts while preserving non-OpenAI lead fallback", () => {
    const entriesWithOfflineOpenAiA = [
      { ...openAiEntryA, isAvailable: false },
      openAiEntryB,
      ...readyEntries,
    ];
    expect(
      buildAgentTeamSendPlan({
        selections: [openAiASel, coderSel],
        providerInstanceEntries: entriesWithOfflineOpenAiA,
        messageText: "Run team",
        roleAssignments: new Map([
          ["orchestrator", openAiASel],
          ["coder", coderSel],
        ]),
        composerSelection: coderSel,
      }),
    ).toBeNull();

    expect(
      buildAgentTeamSendPlan({
        selections: [openAiASel, coderSel],
        providerInstanceEntries: entriesWithOfflineOpenAiA,
        messageText: "Run team",
        roleAssignments: new Map([
          ["orchestrator", openAiASel],
          ["coder", coderSel],
        ]),
        composerSelection: openAiBSel,
      }),
    ).toBeNull();

    const entriesWithOfflineCodex = [
      openAiEntryA,
      ...readyEntries.map((entry) =>
        entry.instanceId === codexId ? { ...entry, isAvailable: false } : entry,
      ),
    ];
    expect(
      buildAgentTeamSendPlan({
        selections: [coderSel, orchestratorSel],
        providerInstanceEntries: entriesWithOfflineCodex,
        messageText: "Run team",
        roleAssignments: new Map([
          ["orchestrator", coderSel],
          ["reviewer", orchestratorSel],
        ]),
        composerSelection: openAiASel,
      }),
    ).toBeNull();

    const nonOpenAiFallback = buildAgentTeamSendPlan({
      selections: [coderSel, orchestratorSel],
      providerInstanceEntries: entriesWithOfflineCodex,
      messageText: "Run team",
      roleAssignments: new Map([
        ["orchestrator", coderSel],
        ["reviewer", orchestratorSel],
      ]),
      composerSelection: orchestratorSel,
    });
    expect(nonOpenAiFallback?.selection.instanceId).toBe(claudeId);
  });

  it("keeps preview and dispatch consistent when blocking auto-escalation and unavailable OpenAI leads", () => {
    const entriesWithOpenAi = [openAiEntryA, ...readyEntries];
    const openAiTeamAssignments = {
      orchestrator: openAiASel,
      coder: coderSel,
    };

    // Automatic mode on Codex must NOT auto-escalate into a team that bills OpenAI.
    const autoIntoOpenAiPreview = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: { executionMode: "auto" },
      messageText: complexPrompt,
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: entriesWithOpenAi,
      composerSelection: coderSel,
    });
    const autoIntoOpenAiSend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "auto" },
      messageText: complexPrompt,
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: entriesWithOpenAi,
      composerSelection: coderSel,
    });
    expect(autoIntoOpenAiPreview.teamPlan).toBeNull();
    expect(autoIntoOpenAiSend.teamPlan).toBeNull();
    expect(autoIntoOpenAiPreview.resolvedMode).not.toBe("team");

    // Automatic mode on OpenAI must NOT auto-escalate out of OpenAI into a Codex/Claude team.
    const autoOutOfOpenAiPreview = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: { executionMode: "auto" },
      messageText: complexPrompt,
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: entriesWithOpenAi,
      composerSelection: openAiASel,
    });
    expect(autoOutOfOpenAiPreview.teamPlan).toBeNull();
    expect(autoOutOfOpenAiPreview.resolvedMode).not.toBe("team");

    // Explicit team opt-in with unavailable OpenAI lead must block identically in preview and dispatch.
    const offlineOpenAiEntries = [{ ...openAiEntryA, enabled: false }, ...readyEntries];
    const blockedPreview = resolveAdaptiveExecutionSendPlan({
      sendToTeam: true,
      messageText: "Run explicit OpenAI team",
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: offlineOpenAiEntries,
      composerSelection: coderSel,
    });
    const blockedDispatch = resolveComposerTeamSendPlan({
      sendToTeam: true,
      messageText: "Run explicit OpenAI team",
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: offlineOpenAiEntries,
      composerSelection: coderSel,
    });
    expect(blockedPreview.teamPlan).toBeNull();
    expect(blockedPreview.teamBlockReason).toBe("orchestrator-unavailable");
    expect(blockedDispatch.teamPlan).toBeNull();
    expect(blockedDispatch.teamBlockReason).toBe("orchestrator-unavailable");

    // Explicit team opt-in with ready OpenAI lead works in both preview and dispatch.
    const explicitOpenAiSend = resolveComposerTeamSendPlan({
      sendToTeam: true,
      messageText: "Run explicit OpenAI team",
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: entriesWithOpenAi,
      composerSelection: coderSel,
    });
    expect(explicitOpenAiSend.teamPlan?.selection.instanceId).toBe(openAiAId);
    expect(explicitOpenAiSend.teamBlockReason).toBeNull();

    // Pending handoff preview does not silently switch an unavailable OpenAI lead to Codex.
    const pendingHandoff = resolveRouteTeamPendingHandoffSelection({
      overridesByRouteKey: { "thread-openai": { sendToTeam: true, sendWithoutTeam: false } },
      routeKey: "thread-openai",
      selectedModelSelection: coderSel,
      isExistingTeam: false,
      multipleModelSelections: null,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: offlineOpenAiEntries,
    });
    expect(pendingHandoff).toEqual(openAiASel);
  });

  it("preserves hybrid solo sends when non-OpenAI team roster is absent while blocking OpenAI lead substitution", () => {
    const codexOnlyEntries: ReadonlyArray<TeamSendProviderEntry> = [readyEntries[0]!];

    // Ordinary Codex-only hybrid with no orchestrator: preview reports no-orchestrator, actual send stays solo.
    const hybridNoOrchPreview = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      messageText: "Investigate the retry path",
      isExistingTeam: false,
      roleAssignments: undefined,
      providerInstanceEntries: codexOnlyEntries,
      composerSelection: coderSel,
    });
    const hybridNoOrchSend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      messageText: "Investigate the retry path",
      isExistingTeam: false,
      roleAssignments: undefined,
      providerInstanceEntries: codexOnlyEntries,
      composerSelection: coderSel,
    });
    expect(hybridNoOrchPreview.resolvedMode).toBe("hybrid");
    expect(hybridNoOrchPreview.teamPlan).toBeNull();
    expect(hybridNoOrchPreview.teamBlockReason).toBe("no-orchestrator");
    expect(hybridNoOrchSend.teamPlan).toBeNull();
    expect(hybridNoOrchSend.teamBlockReason).toBeNull();

    // Ordinary Codex-only hybrid with fewer than 2 models also sends solo.
    const hybridTooFewSend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      messageText: "Investigate the retry path",
      isExistingTeam: false,
      roleAssignments: { orchestrator: coderSel },
      providerInstanceEntries: codexOnlyEntries,
      composerSelection: coderSel,
    });
    expect(hybridTooFewSend.teamPlan).toBeNull();
    expect(hybridTooFewSend.teamBlockReason).toBeNull();

    // Explicit team mode with no orchestrator still blocks.
    const explicitTeamNoOrch = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "team" },
      messageText: "Run as team",
      isExistingTeam: false,
      roleAssignments: undefined,
      providerInstanceEntries: codexOnlyEntries,
      composerSelection: coderSel,
    });
    expect(explicitTeamNoOrch.teamPlan).toBeNull();
    expect(explicitTeamNoOrch.teamBlockReason).toBe("no-orchestrator");

    // Hybrid mode with unavailable OpenAI lead blocks instead of silently falling back to Codex solo.
    const offlineOpenAiEntries = [{ ...openAiEntryA, enabled: false }, ...readyEntries];
    const openAiTeamAssignments = {
      orchestrator: openAiASel,
      coder: coderSel,
    };
    const hybridOpenAiBlockedPreview = resolveAdaptiveExecutionSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      messageText: "Investigate on OpenAI hybrid team",
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: offlineOpenAiEntries,
      composerSelection: coderSel,
    });
    const hybridOpenAiBlockedSend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      messageText: "Investigate on OpenAI hybrid team",
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: offlineOpenAiEntries,
      composerSelection: coderSel,
    });
    expect(hybridOpenAiBlockedPreview.teamPlan).toBeNull();
    expect(hybridOpenAiBlockedPreview.teamBlockReason).toBe("orchestrator-unavailable");
    expect(hybridOpenAiBlockedSend.teamPlan).toBeNull();
    expect(hybridOpenAiBlockedSend.teamBlockReason).toBe("orchestrator-unavailable");

    // Hybrid mode with unavailable Codex lead must not silently fall back into an OpenAI composer selection.
    const offlineCodexEntries = [
      openAiEntryA,
      { ...readyEntries[0]!, enabled: false },
      { ...readyEntries[1]!, enabled: false },
    ];
    const hybridIntoOpenAiBlockedSend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      messageText: "Investigate on Codex hybrid team",
      isExistingTeam: false,
      roleAssignments: baseAssignments,
      providerInstanceEntries: offlineCodexEntries,
      composerSelection: openAiASel,
    });
    expect(hybridIntoOpenAiBlockedSend.teamPlan).toBeNull();
    expect(hybridIntoOpenAiBlockedSend.teamBlockReason).toBe("orchestrator-unavailable");

    // Ready OpenAI lead in hybrid mode builds the team plan in both preview and send.
    const hybridOpenAiReadySend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      messageText: "Investigate on ready OpenAI hybrid team",
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: [openAiEntryA, ...readyEntries],
      composerSelection: coderSel,
    });
    expect(hybridOpenAiReadySend.teamPlan?.selection.instanceId).toBe(openAiAId);
    expect(hybridOpenAiReadySend.teamBlockReason).toBeNull();

    // Explicit sendWithoutTeam bypasses the unavailable OpenAI lead block.
    const hybridExplicitSolo = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "hybrid" },
      sendWithoutTeam: true,
      messageText: "Send solo anyway",
      isExistingTeam: false,
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: offlineOpenAiEntries,
      composerSelection: coderSel,
    });
    expect(hybridExplicitSolo.teamPlan).toBeNull();
    expect(hybridExplicitSolo.teamBlockReason).toBeNull();

    // Team mode with sendToTeam=false, sendWithoutTeam=false, no slot (web server-thread default)
    // must match preview and block in both directions plus absent remapped built-in codex->openai.
    const teamModeNoOptInInput = {
      adaptiveSettings: { executionMode: "team" as const },
      sendToTeam: false,
      sendWithoutTeam: false,
      isExistingTeam: false,
      messageText: "Ship feature on team mode",
      roleAssignments: openAiTeamAssignments,
      providerInstanceEntries: offlineOpenAiEntries,
      composerSelection: coderSel,
    };
    const teamModePreview = resolveAdaptiveExecutionSendPlan(teamModeNoOptInInput);
    const teamModeSend = resolveComposerTeamSendPlan(teamModeNoOptInInput);
    expect(teamModePreview.teamBlockReason).toBe("orchestrator-unavailable");
    expect(teamModeSend.teamPlan).toBeNull();
    expect(teamModeSend.teamBlockReason).toBe("orchestrator-unavailable");

    const teamModeReverseSend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "team" },
      sendToTeam: false,
      sendWithoutTeam: false,
      isExistingTeam: false,
      messageText: "Ship feature on team mode",
      roleAssignments: baseAssignments,
      providerInstanceEntries: offlineCodexEntries,
      composerSelection: openAiASel,
    });
    expect(teamModeReverseSend.teamPlan).toBeNull();
    expect(teamModeReverseSend.teamBlockReason).toBe("orchestrator-unavailable");

    const remappedCodexTeamSend = resolveComposerTeamSendPlan({
      adaptiveSettings: { executionMode: "team" },
      sendToTeam: false,
      sendWithoutTeam: false,
      isExistingTeam: false,
      messageText: "Ship feature with absent remapped codex lead",
      roleAssignments: {
        orchestrator: createModelSelection(codexId, "gpt-6-luna"),
        coder: createModelSelection(claudeId, "claude-sonnet-4-6"),
      },
      providerInstanceEntries: [readyEntries[0]!],
      providerInstances: {
        [codexId]: { driver: ProviderDriverKind.make("openai"), enabled: false, config: {} },
      },
      composerSelection: createModelSelection(claudeId, "claude-sonnet-4-6"),
    });
    expect(remappedCodexTeamSend.teamPlan).toBeNull();
    expect(remappedCodexTeamSend.teamBlockReason).toBe("orchestrator-unavailable");

    const teamModeExplicitSolo = resolveComposerTeamSendPlan({
      ...teamModeNoOptInInput,
      sendWithoutTeam: true,
    });
    expect(teamModeExplicitSolo.teamPlan).toBeNull();
    expect(teamModeExplicitSolo.teamBlockReason).toBeNull();
  });
});
