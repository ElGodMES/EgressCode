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
});
