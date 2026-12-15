import { assert, describe, expect, it } from "@effect/vitest";
import {
  AdaptiveExecutionDecision,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_ADAPTIVE_PROVIDER_CAPABILITIES,
  ExecutionModeTransition,
  OrchestrationV2ProviderCapabilities,
  UsageProviderKind,
  type AdaptiveExecutionSettings,
  type ServerProviderModel,
} from "@egresscode/contracts";
import * as Schema from "effect/Schema";

import {
  canAuthorizeNamedTeam,
  constrainSoloExecutionDecision,
  evaluateAdaptiveExecution,
  evaluateInFlightTransition,
  extractTaskSignalProfile,
  isSlashCommandPrompt,
  resolveAdaptiveContextByteBudget,
  resolveAdaptiveContextCeilingBytes,
  resolveSoloBaselineCapabilities,
  resolveSoloExecutionSettings,
  sanitizeRationaleSummary,
} from "./adaptiveRouter.ts";
import { resolveValidatedProviderCapabilities } from "./server/capabilityDiscovery.ts";
import {
  EC_CODE_ORCHESTRATION_INSTRUCTIONS,
  ecAcpPromptWithInstructions,
  ecCodeOrchestrationSections,
  ecOrchestrationSystemPrompt,
  type EcAcpInstructionState,
} from "./server/orchestrationInstructions.ts";
import {
  PROVIDER_DRIVER_TO_USAGE_PROVIDER,
  USAGE_PROVIDER_KINDS,
  isUsageProviderKind,
  usageProviderKindForDriver,
} from "./server/usage.ts";

const FIXED_TIMESTAMP = "2026-11-24T08:00:00.000Z";
const decodeDecision = Schema.decodeUnknownSync(AdaptiveExecutionDecision);
const decodeTransition = Schema.decodeUnknownSync(ExecutionModeTransition);
const decodeCapabilities = Schema.decodeUnknownSync(OrchestrationV2ProviderCapabilities);

function makeProviderCapabilities(
  overrides?: Partial<{
    supportsMcpTools: boolean;
    supportsSubagents: boolean;
    approvalsCanOriginateFromSubagents: boolean;
    supportsCompaction: boolean;
    defaultContextWindowTokens: number | null;
    maxConcurrentSubagents: number;
    maxRecommendedHandoffChars: number | null;
  }>,
): OrchestrationV2ProviderCapabilities {
  return {
    sessions: {
      supportsMultipleProviderThreadsPerSession: true,
      supportsModelSwitchInSession: true,
      supportsProviderSwitchingViaHandoff: true,
      supportsRuntimeModeSwitchInSession: true,
      pendingRequestsSurviveRestart: false,
    },
    threads: {
      canCreateEmptyThread: true,
      canReadThreadSnapshot: true,
      canRollbackThread: false,
      canForkThread: false,
      canForkFromTurn: false,
      canForkFromSubagentThread: false,
      exposesNativeThreadId: true,
    },
    turns: {
      exposesNativeTurnId: true,
      emitsTurnStarted: true,
      emitsTurnCompleted: true,
      supportsInterrupt: true,
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: true,
      supportsQueuedMessages: false,
      terminalStatusQuality: "strong",
    },
    streaming: {
      streamsAssistantText: true,
      streamsReasoning: true,
      streamsToolOutput: true,
      streamsPlanText: false,
      emitsMessageCompleted: true,
    },
    tools: {
      exposesToolItemIds: true,
      emitsToolStarted: true,
      emitsToolCompleted: true,
      emitsToolOutput: true,
      supportsMcpTools: overrides?.supportsMcpTools ?? true,
      supportsDynamicToolCallbacks: false,
    },
    approvals: {
      supportsCommandApproval: true,
      supportsFileReadApproval: false,
      supportsFileChangeApproval: true,
      supportsApplyPatchApproval: false,
      approvalsHaveNativeRequestIds: true,
      approvalCallbacksAreLiveOnly: true,
      approvalsCanOriginateFromSubagents: overrides?.approvalsCanOriginateFromSubagents ?? true,
    },
    planning: {
      emitsPlanUpdated: false,
      emitsTodoList: false,
      emitsProposedPlan: false,
      supportsStructuredQuestions: false,
      planDeltasHaveItemIds: false,
    },
    subagents: {
      supportsSubagents: overrides?.supportsSubagents ?? true,
      exposesSubagentThreadIds: true,
      emitsSubagentLifecycle: true,
      canWaitForSubagents: true,
      canCloseSubagents: true,
      canForkSubagentThread: false,
    },
    context: {
      acceptsSystemContext: true,
      acceptsDeveloperContext: true,
      acceptsSyntheticUserContext: true,
      canGenerateSummaries: true,
      canConsumeHandoffSummaries: true,
      supportsDeltaHandoff: false,
      supportsFullThreadHandoff: true,
      maxRecommendedHandoffChars: overrides?.maxRecommendedHandoffChars ?? 64_000,
    },
    checkpointing: {
      appCanCheckpointFilesystem: true,
      supportsNestedCheckpointScopes: false,
      providerCanRollbackConversation: false,
      providerRollbackReturnsSnapshot: false,
      providerCanReadConversationSnapshot: false,
    },
    identity: {
      nativeThreadIds: "strong",
      nativeTurnIds: "strong",
      nativeItemIds: "strong",
      nativeRequestIds: "strong",
    },
    runtimePolicy: {
      enforcement: "native",
    },
    adaptiveExecution: {
      ...DEFAULT_ADAPTIVE_PROVIDER_CAPABILITIES,
      supportsCompaction: overrides?.supportsCompaction ?? false,
      defaultContextWindowTokens: overrides?.defaultContextWindowTokens ?? 200_000,
      maxConcurrentSubagents: overrides?.maxConcurrentSubagents ?? 6,
    },
  };
}

describe("adaptiveRouter: Mode A/B/C/D routing", () => {
  it("routes straightforward localized tasks to Mode A native with zero overhead", () => {
    const decisionA = evaluateAdaptiveExecution({
      prompt: "Explain what totalTokens in packages/provider-core/src/server/usage.ts does.",
      decidedAt: FIXED_TIMESTAMP,
    });
    const decisionB = evaluateAdaptiveExecution({
      prompt: "Explain what totalTokens in packages/provider-core/src/server/usage.ts does.",
      decidedAt: FIXED_TIMESTAMP,
    });

    expect(decisionA).toEqual(decisionB);
    expect(() => decodeDecision(decisionA)).not.toThrow();
    expect(decisionA.resolvedMode).toBe("native");
    expect(decisionA.activatedCapabilities).toEqual([]);
    expect(decisionA.recommendedRoles).toBeUndefined();
    expect(decisionA.maxParallelAgents).toBe(1);
    expect(
      resolveAdaptiveContextByteBudget({
        resolvedMode: decisionA.resolvedMode,
        activatedCapabilities: decisionA.activatedCapabilities,
      }),
    ).toBe(0);
  });

  it("activates Scratchpad and Checklist independently in Mode B augmented", () => {
    const scratchpadOnly = evaluateAdaptiveExecution({
      prompt: "Read packages/provider-core/src/server/usage.ts and note findings.",
      signals: {
        complexityScore: 0.36,
        riskScore: 0.15,
        uncertaintyScore: 0.48,
        estimatedFileCount: 3,
        estimatedStepCount: 1,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 64,
        complexityTier: "simple",
        riskLevel: "low",
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(scratchpadOnly.resolvedMode).toBe("augmented");
    expect(scratchpadOnly.activatedCapabilities).toEqual(["scratchpad"]);

    const checklistOnly = evaluateAdaptiveExecution({
      prompt: "Apply these four clean edits in sequence.",
      signals: {
        complexityScore: 0.36,
        riskScore: 0.12,
        uncertaintyScore: 0.12,
        estimatedFileCount: 2,
        estimatedStepCount: 4,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 41,
        complexityTier: "simple",
        riskLevel: "low",
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(checklistOnly.resolvedMode).toBe("augmented");
    expect(checklistOnly.activatedCapabilities).toEqual(["checklist"]);

    const disabledScratchpad = evaluateAdaptiveExecution({
      prompt: "Investigate existing state.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        capabilities: {
          scratchpadPolicy: "disabled",
          checklistPolicy: "enabled",
          teamPolicy: "auto",
        },
      },
      signals: {
        complexityScore: 0.4,
        riskScore: 0.1,
        uncertaintyScore: 0.5,
        estimatedFileCount: 4,
        estimatedStepCount: 2,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: true,
        hasExistingScratchpadState: true,
        hasExistingChecklistState: false,
        promptCharCount: 120,
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(disabledScratchpad.activatedCapabilities).not.toContain("scratchpad");
    expect(disabledScratchpad.activatedCapabilities).toContain("checklist");
  });

  it("routes parallel multi-workstream high-risk tasks to Mode C team with selective specialist roles", () => {
    const decision = evaluateAdaptiveExecution({
      prompt:
        "Implement OAuth token authentication and cross-surface parity across apps/server/src/auth.ts, apps/web/src/auth.tsx, and apps/mobile/src/auth.tsx in parallel with independent security audit.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        orchestrationPolicy: {
          ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy,
          maxParallelAgents: 3,
        },
      },
      signalHints: {
        workspaceRootCount: 2,
        parallelizableWorkstreams: 3,
      },
      providerCapabilities: makeProviderCapabilities({ maxConcurrentSubagents: 6 }),
      decidedAt: FIXED_TIMESTAMP,
    });

    expect(() => decodeDecision(decision)).not.toThrow();
    expect(decision.resolvedMode).toBe("team");
    expect(decision.activatedCapabilities).toContain("team");
    expect(decision.activatedCapabilities).toContain("review");
    expect(decision.activatedCapabilities).toContain("reservations");
    expect(decision.maxParallelAgents).toBe(3);
    expect(decision.recommendedRoles).toBeDefined();
    expect(decision.recommendedRoles!.length).toBeLessThanOrEqual(3);
    expect(decision.recommendedRoles).toContain("security-reviewer");
  });

  it("selects Mode D hybrid for uncertain borderline tasks without upfront team overhead", () => {
    const decision = evaluateAdaptiveExecution({
      prompt: "Investigate why intermittent queue delays occur and compare tradeoffs.",
      signals: {
        complexityScore: 0.35,
        riskScore: 0.3,
        uncertaintyScore: 0.65,
        estimatedFileCount: 2,
        estimatedStepCount: 2,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 72,
        complexityTier: "simple",
        riskLevel: "low",
      },
      decidedAt: FIXED_TIMESTAMP,
    });

    expect(decision.resolvedMode).toBe("hybrid");
    expect(decision.activatedCapabilities).toContain("scratchpad");
    expect(decision.activatedCapabilities).not.toContain("team");
    expect(decision.recommendedRoles).toBeUndefined();
  });

  it("caps parallel delegation under supervised runtimeMode when subagent approvals are unsupported", () => {
    const decision = evaluateAdaptiveExecution({
      prompt:
        "Refactor apps/server/src/a.ts, apps/web/src/b.tsx, apps/mobile/src/c.tsx in parallel across web and mobile with security checks.",
      runtimeMode: "approval-required",
      providerCapabilities: makeProviderCapabilities({
        approvalsCanOriginateFromSubagents: false,
      }),
      decidedAt: FIXED_TIMESTAMP,
    });

    expect(decision.resolvedMode).not.toBe("team");
    expect(decision.maxParallelAgents).toBe(1);
    expect(decision.reasonCodes).toContain("runtime_mode_supervised_cap");
  });

  it("keeps auto teamPolicy:disabled non-delegating, preserves explicit team overrides with provider restrictions, and shares context ceilings", () => {
    const disabledAutoUncertain = evaluateAdaptiveExecution({
      prompt: "Investigate why intermittent queue delays occur and compare tradeoffs.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "auto",
        capabilities: {
          scratchpadPolicy: "disabled",
          checklistPolicy: "disabled",
          teamPolicy: "disabled",
        },
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(disabledAutoUncertain.resolvedMode).toBe("native");
    expect(disabledAutoUncertain.activatedCapabilities).toEqual([]);

    const explicitTeamOverDisabledPolicy = evaluateAdaptiveExecution({
      prompt: "Refactor server auth and web login flow across multiple modules.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "team",
        capabilities: {
          scratchpadPolicy: "auto",
          checklistPolicy: "auto",
          teamPolicy: "disabled",
        },
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(explicitTeamOverDisabledPolicy.resolvedMode).toBe("team");
    expect(explicitTeamOverDisabledPolicy.activatedCapabilities).toContain("team");

    const explicitTeamBlockedByProvider = evaluateAdaptiveExecution({
      prompt: "Refactor server auth and web login flow across multiple modules.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "team",
        capabilities: {
          scratchpadPolicy: "auto",
          checklistPolicy: "auto",
          teamPolicy: "disabled",
        },
      },
      providerCapabilities: makeProviderCapabilities({
        supportsMcpTools: false,
        supportsSubagents: false,
      }),
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(explicitTeamBlockedByProvider.resolvedMode).toBe("augmented");
    expect(explicitTeamBlockedByProvider.reasonCodes).toContain(
      "provider_lacks_delegation_fallback",
    );
    expect(explicitTeamBlockedByProvider.activatedCapabilities).not.toContain("team");
    expect(explicitTeamBlockedByProvider.maxParallelAgents).toBe(1);

    expect(resolveAdaptiveContextCeilingBytes({})).toBeUndefined();
    expect(
      resolveAdaptiveContextCeilingBytes({
        usageSaver: {
          mode: "custom",
          preserveVerificationQuality: true,
          customBudget: { maxInputTokens: 2_000, maxTotalTokens: 1_500 },
        },
        contextWindowTokens: 1_200,
      }),
    ).toBe(Math.floor(1_200 * 0.1 * 4));

    const soloFromTeamSettings = resolveSoloExecutionSettings({
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "team",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "auto",
        teamPolicy: "enabled",
      },
    });
    expect(soloFromTeamSettings.executionMode).toBe("auto");
    expect(soloFromTeamSettings.capabilities.teamPolicy).toBe("disabled");

    const constrainedHybrid = constrainSoloExecutionDecision(
      {
        ...explicitTeamOverDisabledPolicy,
        resolvedMode: "hybrid",
        activatedCapabilities: ["team", "reservations", "scratchpad", "checklist"],
        recommendedRoles: ["implementer", "reviewer"],
        maxParallelAgents: 3,
      },
      soloFromTeamSettings,
    );
    expect(constrainedHybrid.resolvedMode).toBe("augmented");
    expect(constrainedHybrid.activatedCapabilities).toEqual(["checklist"]);
    expect(constrainedHybrid.recommendedRoles).toBeUndefined();
    expect(constrainedHybrid.maxParallelAgents).toBe(1);

    const constrainedAllDisabled = constrainSoloExecutionDecision(constrainedHybrid, {
      ...soloFromTeamSettings,
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "disabled",
        teamPolicy: "disabled",
      },
    });
    expect(constrainedAllDisabled.resolvedMode).toBe("native");
    expect(constrainedAllDisabled.activatedCapabilities).toEqual([]);
  });
});

describe("adaptiveRouter: Usage Saver and user autonomy", () => {
  it("scales budgets and thresholds in efficiency-first while preserving required verification", () => {
    const efficiencySettings: AdaptiveExecutionSettings = {
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      usageSaver: {
        mode: "efficiency-first",
        preserveVerificationQuality: true,
      },
    };
    const maxVerifySettings: AdaptiveExecutionSettings = {
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      usageSaver: {
        mode: "maximum-verification",
        preserveVerificationQuality: true,
      },
    };

    const securityDecision = evaluateAdaptiveExecution({
      prompt:
        "Update OAuth permission validation in apps/server/src/auth.ts and apps/web/src/auth.tsx with independent security audit.",
      settings: efficiencySettings,
      signalHints: { parallelizableWorkstreams: 2 },
      decidedAt: FIXED_TIMESTAMP,
    });

    expect(securityDecision.resolvedMode).toBe("team");
    expect(securityDecision.maxParallelAgents).toBe(2);
    expect(securityDecision.activatedCapabilities).toContain("review");
    expect(securityDecision.recommendedRoles).toContain("security-reviewer");

    const efficiencyBudget = resolveAdaptiveContextByteBudget({
      usageSaver: efficiencySettings.usageSaver,
      resolvedMode: "team",
      activatedCapabilities: ["team", "scratchpad", "review"],
    });
    const maxVerifyBudget = resolveAdaptiveContextByteBudget({
      usageSaver: maxVerifySettings.usageSaver,
      resolvedMode: "team",
      activatedCapabilities: ["team", "scratchpad", "review"],
    });
    expect(efficiencyBudget).toBeLessThan(maxVerifyBudget);

    const moderatePrompt =
      "Update packages/provider-core/src/a.ts and packages/provider-core/src/b.ts.";
    const effModerate = evaluateAdaptiveExecution({
      prompt: moderatePrompt,
      settings: efficiencySettings,
      signals: {
        complexityScore: 0.47,
        riskScore: 0.25,
        uncertaintyScore: 0.2,
        estimatedFileCount: 3,
        estimatedStepCount: 3,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: moderatePrompt.length,
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    const maxModerate = evaluateAdaptiveExecution({
      prompt: moderatePrompt,
      settings: maxVerifySettings,
      signals: effModerate.signals,
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(effModerate.resolvedMode).toBe("native");
    expect(maxModerate.resolvedMode).toBe("team");
    expect(maxModerate.activatedCapabilities).toContain("review");
  });

  it("honors custom Usage Saver token and parallel subagent budgets", () => {
    const customUsageSaver = {
      mode: "custom" as const,
      preserveVerificationQuality: true,
      customBudget: {
        maxInputTokens: 10_000,
        maxParallelSubagents: 2,
      },
    };
    const budget = resolveAdaptiveContextByteBudget({
      usageSaver: customUsageSaver,
      resolvedMode: "augmented",
      activatedCapabilities: ["scratchpad", "checklist"],
    });
    expect(budget).toBeLessThanOrEqual(6_000);
    expect(budget).toBeGreaterThanOrEqual(1_024);

    const decision = evaluateAdaptiveExecution({
      prompt:
        "Parallel multi-root refactor across apps/server/a.ts, apps/web/b.tsx, apps/mobile/c.tsx.",
      usageSaver: customUsageSaver,
      signalHints: { workspaceRootCount: 2, parallelizableWorkstreams: 3 },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(decision.maxParallelAgents).toBe(2);
  });

  it("respects explicit native, augmented, team, and manual executionMode overrides", () => {
    const heavyPrompt =
      "Implement multi-root security auth migration across apps/server/a.ts, apps/web/b.tsx, and apps/mobile/c.tsx in parallel.";

    const nativeOverride = evaluateAdaptiveExecution({
      prompt: heavyPrompt,
      settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "native" },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(nativeOverride.resolvedMode).toBe("native");
    expect(nativeOverride.activatedCapabilities).toEqual([]);
    expect(nativeOverride.maxParallelAgents).toBe(1);

    const augmentedOverride = evaluateAdaptiveExecution({
      prompt: heavyPrompt,
      settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "augmented" },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(augmentedOverride.resolvedMode).toBe("augmented");
    expect(augmentedOverride.activatedCapabilities).not.toContain("team");

    const teamFallback = evaluateAdaptiveExecution({
      prompt: "Small fix in foo.ts",
      settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "team" },
      providerCapabilities: makeProviderCapabilities({
        supportsMcpTools: false,
        supportsSubagents: false,
      }),
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(teamFallback.resolvedMode).toBe("augmented");
    expect(teamFallback.reasonCodes).toContain("provider_lacks_delegation_fallback");

    const manualMode = evaluateAdaptiveExecution({
      prompt: heavyPrompt,
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "manual",
        capabilities: {
          scratchpadPolicy: "enabled",
          checklistPolicy: "auto",
          teamPolicy: "auto",
        },
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(manualMode.resolvedMode).toBe("augmented");
    expect(manualMode.activatedCapabilities).toEqual(["scratchpad"]);
  });
});

describe("adaptiveRouter: Mode D in-flight transitions with hysteresis", () => {
  it("escalates A -> B on growing dependencies or pre-compaction context pressure", () => {
    const initialNative = evaluateAdaptiveExecution({
      prompt: "Fix typo in README.md",
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(initialNative.resolvedMode).toBe("native");

    const onDependencies = evaluateInFlightTransition({
      currentDecision: initialNative,
      discoveredDependencyCount: 3,
      turnId: "turn-2",
      transitionedAt: FIXED_TIMESTAMP,
    });
    expect(onDependencies.shouldTransition).toBe(true);
    expect(onDependencies.transition).not.toBeNull();
    expect(() => decodeTransition(onDependencies.transition!)).not.toThrow();
    expect(onDependencies.transition!.fromMode).toBe("native");
    expect(onDependencies.transition!.toMode).toBe("augmented");
    expect(onDependencies.transition!.direction).toBe("escalate");
    expect(onDependencies.nextDecision.activatedCapabilities).toContain("checklist");

    const onContextPressure = evaluateInFlightTransition({
      currentDecision: initialNative,
      contextOccupancyRatio: 0.82,
      providerCapabilities: makeProviderCapabilities({ supportsCompaction: true }),
      turnId: "turn-3",
      transitionedAt: FIXED_TIMESTAMP,
    });
    expect(onContextPressure.shouldTransition).toBe(true);
    expect(onContextPressure.transition!.toMode).toBe("augmented");
    expect(onContextPressure.nextDecision.activatedCapabilities).toContain("scratchpad");
    expect(onContextPressure.nextDecision.activatedCapabilities).toContain("compaction");
  });

  it("escalates B -> C introducing security-reviewer when risk crosses threshold, then de-escalates with hysteresis", () => {
    const augmentedStart = evaluateAdaptiveExecution({
      prompt: "Update packages/provider-core/src/a.ts in three steps.",
      signals: {
        complexityScore: 0.45,
        riskScore: 0.2,
        uncertaintyScore: 0.2,
        estimatedFileCount: 3,
        estimatedStepCount: 3,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 55,
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(augmentedStart.resolvedMode).toBe("augmented");

    const escalatedToTeam = evaluateInFlightTransition({
      currentDecision: augmentedStart,
      signals: {
        ...augmentedStart.signals!,
        riskScore: 0.82,
        riskLevel: "high",
        hasSecuritySensitiveScope: true,
        requiresIndependentVerification: true,
      },
      turnId: "turn-4",
      transitionedAt: FIXED_TIMESTAMP,
    });
    expect(escalatedToTeam.shouldTransition).toBe(true);
    expect(escalatedToTeam.transition!.fromMode).toBe("augmented");
    expect(escalatedToTeam.transition!.toMode).toBe("team");
    expect(escalatedToTeam.transition!.direction).toBe("escalate");
    expect(escalatedToTeam.nextDecision.recommendedRoles).toContain("security-reviewer");

    // Hysteresis prevents immediate de-escalation on the very next turn.
    const blockedByHysteresis = evaluateInFlightTransition({
      currentDecision: escalatedToTeam.nextDecision,
      signals: {
        ...augmentedStart.signals!,
        riskScore: 0.2,
        riskLevel: "low",
        hasSecuritySensitiveScope: false,
      },
      activeRoles: ["security-reviewer"],
      completedRoles: ["security-reviewer"],
      remainingChecklistItemCount: 0,
      turnsSinceLastTransition: 1,
      transitionedAt: FIXED_TIMESTAMP,
    });
    // Completed role can be released via reconfigure without prematurely collapsing mode.
    expect(blockedByHysteresis.transition?.direction).toBe("reconfigure");
    expect(blockedByHysteresis.transition?.releasedRoles).toEqual(["security-reviewer"]);
    expect(blockedByHysteresis.nextDecision.resolvedMode).toBe("team");

    // Once hysteresis cooldown is satisfied, de-escalates cleanly without restarting the task.
    const deescalated = evaluateInFlightTransition({
      currentDecision: escalatedToTeam.nextDecision,
      signals: {
        ...augmentedStart.signals!,
        riskScore: 0.2,
        riskLevel: "low",
        hasSecuritySensitiveScope: false,
      },
      activeRoles: ["security-reviewer"],
      completedRoles: ["security-reviewer"],
      remainingChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: FIXED_TIMESTAMP,
    });
    expect(deescalated.shouldTransition).toBe(true);
    expect(deescalated.transition!.direction).toBe("deescalate");
    expect(deescalated.transition!.fromMode).toBe("team");
    expect(deescalated.transition!.toMode).toBe("augmented");
    expect(deescalated.transition!.releasedRoles).toEqual(["security-reviewer"]);
    expect(deescalated.transition!.deactivatedCapabilities).toContain("team");
  });

  it("never escalates when allowDynamicEscalation is false or user forced native", () => {
    const forcedNative = evaluateAdaptiveExecution({
      prompt: "Fix bug",
      settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "native" },
      decidedAt: FIXED_TIMESTAMP,
    });
    const res = evaluateInFlightTransition({
      currentDecision: forcedNative,
      discoveredDependencyCount: 5,
      contextOccupancyRatio: 0.9,
      transitionedAt: FIXED_TIMESTAMP,
    });
    expect(res.shouldTransition).toBe(false);
    expect(res.transition).toBeNull();
  });
});

describe("adaptiveRouter: CoT sanitization and signal extraction", () => {
  it("strips thinking tags, CoT prefixes, em-dashes, and enforces 500-char limit", () => {
    const emDash = String.fromCharCode(0x2014);
    const dirty = `<thinking>secret hidden reasoning steps</thinking>Chain-of-thought: Selected team mode ${emDash} high risk.<reasoning>unclosed secret`;
    const sanitized = sanitizeRationaleSummary(dirty);
    expect(sanitized).toBe("Selected team mode - high risk.");
    expect(sanitized).not.toContain("thinking");
    expect(sanitized).not.toContain(emDash);

    const onlyCot = sanitizeRationaleSummary("<thought>all internal</thought>");
    expect(onlyCot.length).toBeGreaterThan(0);

    const longText = sanitizeRationaleSummary("a ".repeat(400));
    expect(longText.length).toBeLessThanOrEqual(500);
    expect(longText.endsWith("...")).toBe(true);
  });

  it("extracts domains, file counts, and risk signals deterministically", () => {
    const signals = extractTaskSignalProfile({
      prompt:
        "1. Audit OAuth secret handling in apps/server/src/auth.ts\n2. Update migration schema in packages/contracts/src/db.ts\n3. Add regression tests in apps/server/src/auth.test.ts",
    });
    expect(signals.estimatedFileCount).toBe(3);
    expect(signals.estimatedStepCount).toBe(3);
    expect(signals.hasSecuritySensitiveScope).toBe(true);
    expect(signals.requiresIndependentVerification).toBe(true);
    expect(signals.detectedDomains).toContain("security");
    expect(signals.detectedDomains).toContain("migration");
  });
});

describe("capabilityDiscovery: resolveValidatedProviderCapabilities", () => {
  it("merges model catalog metadata and runtime constraints without mutating static defaults", () => {
    const staticCaps = makeProviderCapabilities({
      supportsMcpTools: true,
      supportsSubagents: true,
      supportsCompaction: false,
      defaultContextWindowTokens: 128_000,
      maxConcurrentSubagents: 4,
      maxRecommendedHandoffChars: 64_000,
    });
    const staticSnapshot = structuredClone(staticCaps);

    const model: ServerProviderModel = {
      slug: "reasoning-mini",
      name: "Reasoning Mini",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "thought_level",
            label: "Reasoning",
            type: "select",
            role: "reasoning",
            options: [{ id: "high", label: "High" }],
          },
        ],
      },
    };

    const merged = resolveValidatedProviderCapabilities({
      staticCapabilities: staticCaps,
      model,
      modelMetadata: {
        contextWindowTokens: 16_000,
        supportsStructuredOutput: true,
        supportsCostTelemetry: true,
      },
      constraints: {
        observedCompactionSupport: true,
        mcpSessionActive: false,
      },
    });

    expect(staticCaps).toEqual(staticSnapshot);
    expect(() => decodeCapabilities(merged.capabilities)).not.toThrow();
    expect(merged.validatedAtRuntime).toBe(true);
    expect(merged.effectiveContextWindowTokens).toBe(16_000);
    expect(merged.capabilities.adaptiveExecution.supportsReasoningEffort).toBe(true);
    expect(merged.capabilities.adaptiveExecution.supportsStructuredOutput).toBe(true);
    expect(merged.capabilities.adaptiveExecution.supportsCompaction).toBe(true);
    expect(merged.capabilities.adaptiveExecution.supportsCostTelemetry).toBe(true);
    expect(merged.capabilities.tools.supportsMcpTools).toBe(false);
    expect(merged.capabilities.context.maxRecommendedHandoffChars).toBe(32_000);
    expect(merged.degradationReasons).toContain("mcp_session_inactive");

    const unauth = resolveValidatedProviderCapabilities({
      staticCapabilities: staticCaps,
      constraints: {
        cliAvailable: false,
        authStatus: "unauthenticated",
      },
    });
    expect(unauth.isSessionReady).toBe(false);
    expect(unauth.capabilities.sessions.supportsMultipleProviderThreadsPerSession).toBe(false);
    expect(unauth.capabilities.subagents.supportsSubagents).toBe(false);
    expect(unauth.capabilities.adaptiveExecution.maxConcurrentSubagents).toBe(0);
    expect(unauth.degradationReasons).toContain("cli_unavailable");
    expect(unauth.degradationReasons).toContain("provider_unauthenticated");
  });
});

describe("orchestrationInstructions: adaptive Mode A/B/C/D and independent reviewers", () => {
  const baseState: EcAcpInstructionState = {
    interactionMode: "default",
    hasEcMcp: true,
    hasDeviceTools: true,
    rosterResolved: false,
  };

  it("emits compact Mode A native instructions without team delegation bloat even when capabilities are populated", () => {
    const nativePrompt = ecAcpPromptWithInstructions({
      prompt: "Explain this helper.",
      state: {
        ...baseState,
        hasDeviceTools: true,
        resolvedExecutionMode: "native",
        activatedCapabilities: [],
      },
    });

    assert.include(nativePrompt, "## Egress Code execution (native)");
    assert.notInclude(nativePrompt, "ec_checklist");
    assert.notInclude(nativePrompt, "ec_scratchpad");
    assert.notInclude(nativePrompt, "ponytail");
    assert.notInclude(nativePrompt, "superpowers");
    assert.notInclude(nativePrompt, "filesystem");
    assert.include(nativePrompt, "ec_ws_search");
    assert.include(nativePrompt, "ec_ws_read");
    assert.include(nativePrompt, "ec_build_hint");
    assert.include(nativePrompt, "## Egress Code browser");
    assert.include(nativePrompt, "## Egress Code devices");
    assert.notInclude(nativePrompt, "delegate_task");
    assert.notInclude(nativePrompt, "orchestrator_capabilities");
    assert.notInclude(nativePrompt, "Orchestrator leading an agent team");
    assert.notInclude(nativePrompt, "Team delegation:");
    assert.notInclude(nativePrompt, "Teammates are pre-resolved");
    assert.notInclude(nativePrompt, "task_status");
    assert.notInclude(nativePrompt, "task_cancel");
    assert.notInclude(nativePrompt, "acp-mcp-call");
    expect(Buffer.byteLength(nativePrompt, "utf8")).toBeLessThan(4_000);

    const nativeWithCaps = ecCodeOrchestrationSections(true, undefined, {
      resolvedExecutionMode: "native",
      activatedCapabilities: ["team", "scratchpad", "checklist"],
    });
    assert.equal(nativeWithCaps.length, 1);
    const nativeWithCapsText = nativeWithCaps[0]!;
    assert.include(nativeWithCapsText, "## Egress Code execution (native)");
    assert.include(nativeWithCapsText, "ec_checklist");
    assert.include(nativeWithCapsText, "ec_scratchpad");
    assert.notInclude(nativeWithCapsText, "## Egress Code orchestration");
    assert.notInclude(nativeWithCapsText, "delegate_task");
    assert.notInclude(nativeWithCapsText, "orchestrator_capabilities");
    assert.notInclude(nativeWithCapsText, "Teammates are pre-resolved");
    assert.notMatch(nativeWithCapsText, /\u2014/);
    expect(Buffer.byteLength(nativeWithCapsText, "utf8")).toBeLessThan(4_000);
    expect(Buffer.byteLength(nativeWithCapsText, "utf8")).toBeLessThan(
      Buffer.byteLength(EC_CODE_ORCHESTRATION_INSTRUCTIONS, "utf8"),
    );

    const nativeSystem = ecOrchestrationSystemPrompt(true, true, true, {
      resolvedExecutionMode: "native",
      activatedCapabilities: [],
    });
    assert.isDefined(nativeSystem);
    assert.include(nativeSystem!, "## Egress Code execution (native)");
    assert.include(nativeSystem!, "## Egress Code devices");
    assert.notInclude(nativeSystem!, "delegate_task");
    assert.notInclude(nativeSystem!, "Teammates are pre-resolved");
  });

  it("includes only activated Scratchpad or Checklist blocks independently in Mode B augmented", () => {
    const scratchpadOnly = ecCodeOrchestrationSections(false, undefined, {
      resolvedExecutionMode: "augmented",
      activatedCapabilities: ["scratchpad"],
    }).join("\n\n");
    assert.include(scratchpadOnly, "ec_scratchpad");
    assert.notInclude(scratchpadOnly, "ec_checklist");
    assert.notInclude(scratchpadOnly, "delegate_task");

    const checklistOnly = ecCodeOrchestrationSections(false, undefined, {
      resolvedExecutionMode: "augmented",
      activatedCapabilities: ["checklist"],
    }).join("\n\n");
    assert.include(checklistOnly, "ec_checklist");
    assert.notInclude(checklistOnly, "ec_scratchpad");
    assert.notInclude(checklistOnly, "delegate_task");
  });

  it("includes dynamic specialist roles in Mode C and independent reviewer evaluation mandate", () => {
    const teamSections = ecCodeOrchestrationSections(true, undefined, {
      resolvedExecutionMode: "team",
      activatedCapabilities: ["team", "scratchpad", "checklist", "review"],
      recommendedRoles: ["implementer", "security-reviewer"],
    });
    for (const section of teamSections) {
      expect(Buffer.byteLength(section, "utf8")).toBeLessThan(4_000);
    }
    const teamText = teamSections.join("\n\n");
    assert.include(teamText, "`implementer`");
    assert.include(teamText, "`security-reviewer`");
    assert.include(teamText, "ec_scratchpad");
    assert.include(teamText, "ec_checklist");

    const reviewerPrompt = ecAcpPromptWithInstructions({
      prompt: "Review auth changes.",
      state: {
        ...baseState,
        delegatedRole: "security-reviewer",
        resolvedExecutionMode: "team",
        activatedCapabilities: ["team", "review"],
      },
    });
    assert.include(reviewerPrompt, "Independent reviewer mandate");
    assert.include(reviewerPrompt, "acceptance criteria");
    assert.include(reviewerPrompt, "do not accept peer hypotheses");
    assert.notInclude(reviewerPrompt, "## Egress Code browser");

    const escalatedMidThread = ecAcpPromptWithInstructions({
      prompt: "Continue with security audit.",
      state: {
        ...baseState,
        resolvedExecutionMode: "team",
        activatedCapabilities: ["team", "scratchpad", "review"],
        recommendedRoles: ["security-reviewer"],
      },
      previousState: {
        ...baseState,
        resolvedExecutionMode: "hybrid",
        activatedCapabilities: ["scratchpad"],
      },
    });
    assert.include(escalatedMidThread, "## Egress Code orchestration");
    assert.include(escalatedMidThread, "`security-reviewer`");

    for (const role of ["designer", "design"] as const) {
      const designerPrompt = ecAcpPromptWithInstructions({
        prompt: "Review layout alignment.",
        state: {
          ...baseState,
          delegatedRole: role,
          resolvedExecutionMode: "team",
          activatedCapabilities: ["team", "scratchpad"],
        },
      });
      assert.notInclude(designerPrompt, "`create_threads`");
      assert.notInclude(designerPrompt, "ec_environment_links");
    }
  });

  it("enforces supervised block in team/manual modes, keeps hybrid on reconfigure, unblocks augmented de-escalation, and gates provider_subagent_cap on non-MCP", () => {
    const staticCaps = makeProviderCapabilities({
      approvalsCanOriginateFromSubagents: false,
      maxConcurrentSubagents: 2,
      supportsMcpTools: true,
    });
    const supervisedCaps = resolveValidatedProviderCapabilities({
      staticCapabilities: staticCaps,
      constraints: { runtimeMode: "approval-required" },
    });
    expect(supervisedCaps.capabilities.subagents.supportsSubagents).toBe(false);
    expect(supervisedCaps.capabilities.adaptiveExecution.maxConcurrentSubagents).toBe(0);

    const teamBlocked = evaluateAdaptiveExecution({
      prompt: "Update a.ts and b.ts",
      settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "team" },
      runtimeMode: "approval-required",
      providerCapabilities: staticCaps,
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(teamBlocked.resolvedMode).toBe("augmented");
    expect(teamBlocked.reasonCodes).toContain("supervised_mode_blocks_team_fallback");

    const manualBlocked = evaluateAdaptiveExecution({
      prompt: "Update a.ts and b.ts",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "manual",
        capabilities: {
          scratchpadPolicy: "enabled",
          checklistPolicy: "auto",
          teamPolicy: "enabled",
        },
      },
      runtimeMode: "approval-required",
      providerCapabilities: staticCaps,
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(manualBlocked.resolvedMode).toBe("augmented");
    expect(manualBlocked.reasonCodes).toContain("supervised_mode_blocks_team_fallback");

    const mcpTeamDecision = evaluateAdaptiveExecution({
      prompt:
        "Implement OAuth token authentication and cross-surface parity across apps/server/src/auth.ts, apps/web/src/auth.tsx, and apps/mobile/src/auth.tsx in parallel.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        orchestrationPolicy: {
          ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy,
          maxParallelAgents: 6,
        },
      },
      signalHints: { workspaceRootCount: 2, parallelizableWorkstreams: 3 },
      providerCapabilities: makeProviderCapabilities({
        supportsMcpTools: true,
        maxConcurrentSubagents: 2,
      }),
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(mcpTeamDecision.maxParallelAgents).toBe(6);

    const nativeSubagentTeamDecision = evaluateAdaptiveExecution({
      prompt:
        "Implement OAuth token authentication and cross-surface parity across apps/server/src/auth.ts, apps/web/src/auth.tsx, and apps/mobile/src/auth.tsx in parallel.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        orchestrationPolicy: {
          ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy,
          maxParallelAgents: 6,
        },
      },
      signalHints: { workspaceRootCount: 2, parallelizableWorkstreams: 3 },
      providerCapabilities: makeProviderCapabilities({
        supportsMcpTools: false,
        supportsSubagents: true,
        maxConcurrentSubagents: 2,
      }),
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(nativeSubagentTeamDecision.maxParallelAgents).toBe(2);
    expect(nativeSubagentTeamDecision.reasonCodes).toContain("provider_subagent_cap");

    const smallBudget = resolveAdaptiveContextByteBudget({
      usageSaver: {
        mode: "custom",
        preserveVerificationQuality: true,
        customBudget: { maxInputTokens: 10_000, maxTotalTokens: 1_000 },
      },
      resolvedMode: "augmented",
      activatedCapabilities: ["scratchpad"],
    });
    expect(smallBudget).toBe(600);

    const hybridStart = evaluateAdaptiveExecution({
      prompt: "Investigate intermittent queue delays and compare options.",
      signals: {
        complexityScore: 0.35,
        riskScore: 0.3,
        uncertaintyScore: 0.65,
        estimatedFileCount: 2,
        estimatedStepCount: 2,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 60,
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(hybridStart.resolvedMode).toBe("hybrid");
    const hybridReconfigured = evaluateInFlightTransition({
      currentDecision: hybridStart,
      discoveredDependencyCount: 3,
      transitionedAt: FIXED_TIMESTAMP,
    });
    expect(hybridReconfigured.shouldTransition).toBe(true);
    expect(hybridReconfigured.transition?.direction).toBe("reconfigure");
    expect(hybridReconfigured.transition?.toMode).toBe("hybrid");
    expect(hybridReconfigured.nextDecision.resolvedMode).toBe("hybrid");

    const augStart = evaluateAdaptiveExecution({
      prompt: "Apply a few structured edits.",
      signals: {
        complexityScore: 0.45,
        riskScore: 0.1,
        uncertaintyScore: 0.2,
        estimatedFileCount: 3,
        estimatedStepCount: 3,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 1,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: false,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 30,
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(augStart.resolvedMode).toBe("augmented");
    const augDeescalate = evaluateInFlightTransition({
      currentDecision: augStart,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: FIXED_TIMESTAMP,
    });
    expect(augDeescalate.shouldTransition).toBe(true);
    expect(augDeescalate.transition?.direction).toBe("deescalate");
    expect(augDeescalate.transition?.toMode).toBe("native");
  });

  it("regenerates constrained solo decision metadata and releases other automatic capabilities when one capability is disabled or pinned", () => {
    const baseDecision = evaluateAdaptiveExecution({
      prompt: "Audit OAuth security across apps/server/src/auth.ts and apps/web/src/auth.tsx.",
      settings: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "auto",
        capabilities: {
          scratchpadPolicy: "enabled",
          checklistPolicy: "enabled",
          teamPolicy: "enabled",
        },
      },
      decidedAt: FIXED_TIMESTAMP,
    });
    const lowSignals = extractTaskSignalProfile({ prompt: "What is 2 + 2?" });
    const laterIso = "2026-04-02T12:00:00.000Z";

    const disabledBoth = constrainSoloExecutionDecision(
      {
        ...baseDecision,
        releasedRoles: ["reviewer"],
      },
      resolveSoloExecutionSettings({
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "auto",
        capabilities: {
          scratchpadPolicy: "disabled",
          checklistPolicy: "disabled",
          teamPolicy: "enabled",
        },
      }),
      {
        signals: lowSignals,
        usageSaverMode: "efficiency-first",
        decidedAt: laterIso,
      },
    );
    expect(disabledBoth.resolvedMode).toBe("augmented");
    expect(disabledBoth.activatedCapabilities).toEqual(["review"]);
    expect(disabledBoth.recommendedRoles).toBeUndefined();
    expect(disabledBoth.releasedRoles).toBeUndefined();
    expect(disabledBoth.reasonCodes).not.toContain("capability_scratchpad_enabled");
    expect(disabledBoth.reasonCodes).not.toContain("capability_checklist_enabled");
    expect(disabledBoth.reasonCodes).not.toContain("capability_team_enabled");
    expect(disabledBoth.rationaleSummary).toContain("capabilities [review]");
    expect(disabledBoth.rationaleSummary).toContain("efficiency-first");
    expect(disabledBoth.usageSaverMode).toBe("efficiency-first");
    expect(disabledBoth.signals).toEqual(lowSignals);
    expect(disabledBoth.decidedAt).toBe(laterIso);

    const disabledNoCaps = constrainSoloExecutionDecision(
      {
        ...baseDecision,
        activatedCapabilities: ["scratchpad", "checklist"],
        reasonCodes: ["capability_scratchpad_enabled", "capability_checklist_enabled"],
        releasedRoles: ["reviewer"],
      },
      resolveSoloExecutionSettings({
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
        executionMode: "auto",
        capabilities: {
          scratchpadPolicy: "disabled",
          checklistPolicy: "disabled",
          teamPolicy: "disabled",
        },
      }),
      {
        signals: lowSignals,
        usageSaverMode: "balanced",
        decidedAt: laterIso,
      },
    );
    expect(disabledNoCaps.resolvedMode).toBe("native");
    expect(disabledNoCaps.activatedCapabilities).toEqual([]);
    expect(disabledNoCaps.recommendedRoles).toBeUndefined();
    expect(disabledNoCaps.releasedRoles).toBeUndefined();
    expect(disabledNoCaps.reasonCodes).toEqual(["localized_low_overhead_task"]);
    expect(disabledNoCaps.rationaleSummary).toContain("Resolved native execution");
    expect(disabledNoCaps.rationaleSummary).toContain("capabilities [none]");

    // Disabling scratchpad must not block releasing automatic checklist/review after 2 calm turns.
    const scratchpadDisabledSettings = resolveSoloExecutionSettings({
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "auto",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "auto",
        teamPolicy: "disabled",
      },
    });
    const priorWithChecklistAndReview = constrainSoloExecutionDecision(
      {
        ...baseDecision,
        resolvedMode: "augmented",
        activatedCapabilities: ["checklist", "review"],
      },
      scratchpadDisabledSettings,
    );
    const blockedByRiskMargin = evaluateInFlightTransition({
      currentDecision: priorWithChecklistAndReview,
      settings: scratchpadDisabledSettings,
      signals: { ...lowSignals, riskScore: 0.6, riskLevel: "medium" },
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
    });
    expect(blockedByRiskMargin.shouldTransition).toBe(false);

    const releasedWithScratchpadDisabled = evaluateInFlightTransition({
      currentDecision: priorWithChecklistAndReview,
      settings: scratchpadDisabledSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
    });
    expect(releasedWithScratchpadDisabled.shouldTransition).toBe(true);
    expect(releasedWithScratchpadDisabled.transition?.direction).toBe("deescalate");
    expect(releasedWithScratchpadDisabled.nextDecision.resolvedMode).toBe("native");
    expect(releasedWithScratchpadDisabled.nextDecision.activatedCapabilities).toEqual([]);

    // Pinning scratchpad enabled must keep scratchpad while releasing automatic checklist/review.
    const scratchpadPinnedSettings = resolveSoloExecutionSettings({
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "auto",
      capabilities: {
        scratchpadPolicy: "enabled",
        checklistPolicy: "auto",
        teamPolicy: "disabled",
      },
    });
    const priorWithPinnedScratchpad = constrainSoloExecutionDecision(
      {
        ...baseDecision,
        resolvedMode: "augmented",
        activatedCapabilities: ["scratchpad", "checklist", "review"],
      },
      scratchpadPinnedSettings,
    );
    const releasedNonPinned = evaluateInFlightTransition({
      currentDecision: priorWithPinnedScratchpad,
      settings: scratchpadPinnedSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
    });
    expect(releasedNonPinned.shouldTransition).toBe(true);
    expect(releasedNonPinned.transition?.direction).toBe("reconfigure");
    expect(releasedNonPinned.nextDecision.resolvedMode).toBe("augmented");
    expect(releasedNonPinned.nextDecision.activatedCapabilities).toEqual(["scratchpad"]);
    expect(releasedNonPinned.transition?.deactivatedCapabilities).toEqual(["checklist", "review"]);
  });

  it("releases automatic capabilities down to the solo baseline in explicit Augmented mode while preserving non-solo behavior", () => {
    const lowSignals = extractTaskSignalProfile({ prompt: "What is 2 + 2?" });
    const laterIso = "2026-04-02T12:00:00.000Z";
    const augmentedAutoSettings = resolveSoloExecutionSettings({
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "augmented",
      capabilities: {
        scratchpadPolicy: "auto",
        checklistPolicy: "auto",
        teamPolicy: "disabled",
      },
    });
    expect(resolveSoloBaselineCapabilities(augmentedAutoSettings)).toEqual(["scratchpad"]);
    expect(
      resolveSoloBaselineCapabilities(
        resolveSoloExecutionSettings({
          ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
          executionMode: "augmented",
          capabilities: {
            scratchpadPolicy: "auto",
            checklistPolicy: "enabled",
            teamPolicy: "disabled",
          },
        }),
      ),
    ).toEqual(["checklist"]);
    expect(
      resolveSoloBaselineCapabilities(
        resolveSoloExecutionSettings({
          ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
          executionMode: "augmented",
          capabilities: {
            scratchpadPolicy: "enabled",
            checklistPolicy: "enabled",
            teamPolicy: "disabled",
          },
        }),
      ),
    ).toEqual(["scratchpad", "checklist"]);
    expect(
      resolveSoloBaselineCapabilities(
        resolveSoloExecutionSettings({
          ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
          executionMode: "native",
          capabilities: {
            scratchpadPolicy: "enabled",
            checklistPolicy: "enabled",
            teamPolicy: "disabled",
          },
        }),
      ),
    ).toEqual([]);

    const securityDecision = constrainSoloExecutionDecision(
      evaluateAdaptiveExecution({
        prompt:
          "Perform a security audit of OAuth authentication across apps/server/src/auth.ts and apps/web/src/auth.tsx.",
        settings: augmentedAutoSettings,
        decidedAt: FIXED_TIMESTAMP,
      }),
      augmentedAutoSettings,
    );
    expect(securityDecision.requestedMode).toBe("augmented");
    expect(securityDecision.resolvedMode).toBe("augmented");
    expect(securityDecision.activatedCapabilities).toEqual(["scratchpad", "checklist", "review"]);

    // Non-solo call (no soloBaselineCapabilities) still retains all capabilities in explicit Augmented mode.
    const nonSoloRetained = evaluateInFlightTransition({
      currentDecision: securityDecision,
      settings: augmentedAutoSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
    });
    expect(nonSoloRetained.shouldTransition).toBe(false);

    // Solo explicit Augmented mode retains on calm turn 1 and releases extras on calm turn 2.
    const calm1 = evaluateInFlightTransition({
      currentDecision: securityDecision,
      settings: augmentedAutoSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 1,
      transitionedAt: laterIso,
      soloBaselineCapabilities: resolveSoloBaselineCapabilities(augmentedAutoSettings),
    });
    expect(calm1.shouldTransition).toBe(false);

    const calm2 = evaluateInFlightTransition({
      currentDecision: securityDecision,
      settings: augmentedAutoSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
      soloBaselineCapabilities: resolveSoloBaselineCapabilities(augmentedAutoSettings),
    });
    expect(calm2.shouldTransition).toBe(true);
    expect(calm2.transition?.direction).toBe("reconfigure");
    expect(calm2.transition?.toMode).toBe("augmented");
    expect(calm2.transition?.deactivatedCapabilities).toEqual(["checklist", "review"]);
    expect(calm2.transition?.reasonCodes).toContain("overhead_no_longer_justified");
    expect(calm2.nextDecision.requestedMode).toBe("augmented");
    expect(calm2.nextDecision.resolvedMode).toBe("augmented");
    expect(calm2.nextDecision.activatedCapabilities).toEqual(["scratchpad"]);

    // Already at baseline emits no redundant transition.
    const alreadyAtBaseline = evaluateInFlightTransition({
      currentDecision: calm2.nextDecision,
      settings: augmentedAutoSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
      soloBaselineCapabilities: resolveSoloBaselineCapabilities(augmentedAutoSettings),
    });
    expect(alreadyAtBaseline.shouldTransition).toBe(false);

    // Context pressure or risk margin blocks release.
    const blockedByPressure = evaluateInFlightTransition({
      currentDecision: securityDecision,
      settings: augmentedAutoSettings,
      signals: lowSignals,
      contextOccupancyRatio: 0.8,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
      soloBaselineCapabilities: resolveSoloBaselineCapabilities(augmentedAutoSettings),
    });
    expect(blockedByPressure.shouldTransition).toBe(false);

    // Explicit Augmented with scratchpad disabled and checklist auto releases down to checklist baseline.
    const checklistFallbackSettings = resolveSoloExecutionSettings({
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "augmented",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "auto",
        teamPolicy: "disabled",
      },
    });
    expect(resolveSoloBaselineCapabilities(checklistFallbackSettings)).toEqual(["checklist"]);
    const checklistPrior = constrainSoloExecutionDecision(
      securityDecision,
      checklistFallbackSettings,
    );
    const checklistReleased = evaluateInFlightTransition({
      currentDecision: checklistPrior,
      settings: checklistFallbackSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
      soloBaselineCapabilities: resolveSoloBaselineCapabilities(checklistFallbackSettings),
    });
    expect(checklistReleased.shouldTransition).toBe(true);
    expect(checklistReleased.transition?.direction).toBe("reconfigure");
    expect(checklistReleased.nextDecision.resolvedMode).toBe("augmented");
    expect(checklistReleased.nextDecision.activatedCapabilities).toEqual(["checklist"]);
    expect(checklistReleased.transition?.deactivatedCapabilities).toEqual(["review"]);

    // Explicit Augmented with both tracking policies disabled releases review to native while preserving requestedMode.
    const bothDisabledSettings = resolveSoloExecutionSettings({
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "augmented",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "disabled",
        teamPolicy: "disabled",
      },
    });
    expect(resolveSoloBaselineCapabilities(bothDisabledSettings)).toEqual([]);
    const reviewOnlyPrior = constrainSoloExecutionDecision(securityDecision, bothDisabledSettings);
    const reviewReleased = evaluateInFlightTransition({
      currentDecision: reviewOnlyPrior,
      settings: bothDisabledSettings,
      signals: lowSignals,
      activeChecklistItemCount: 0,
      turnsSinceLastTransition: 2,
      transitionedAt: laterIso,
      soloBaselineCapabilities: resolveSoloBaselineCapabilities(bothDisabledSettings),
    });
    expect(reviewReleased.shouldTransition).toBe(true);
    expect(reviewReleased.transition?.direction).toBe("deescalate");
    expect(reviewReleased.nextDecision.requestedMode).toBe("augmented");
    expect(reviewReleased.nextDecision.resolvedMode).toBe("native");
    expect(reviewReleased.nextDecision.activatedCapabilities).toEqual([]);
    expect(reviewReleased.transition?.deactivatedCapabilities).toEqual(["review"]);
  });

  it("does not de-escalate an explicit requestedMode team decision on calm follow-up turns", () => {
    const teamSettings: AdaptiveExecutionSettings = {
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "team",
      capabilities: {
        scratchpadPolicy: "auto",
        checklistPolicy: "enabled",
        teamPolicy: "disabled",
      },
    };
    const teamDecision = evaluateAdaptiveExecution({
      prompt: "Check the helper function.",
      settings: teamSettings,
      providerCapabilities: makeProviderCapabilities({ supportsSubagents: true }),
      decidedAt: FIXED_TIMESTAMP,
    });
    expect(teamDecision.requestedMode).toBe("team");
    expect(teamDecision.resolvedMode).toBe("team");

    const calmFollowUp = evaluateInFlightTransition({
      currentDecision: {
        ...teamDecision,
        recommendedRoles: [],
      },
      settings: teamSettings,
      providerCapabilities: makeProviderCapabilities({ supportsSubagents: true }),
      signals: extractTaskSignalProfile({ prompt: "What is 2 + 2?" }),
      activeRoles: [],
      activeChecklistItemCount: 0,
      remainingChecklistItemCount: 0,
      turnsSinceLastTransition: 3,
      transitionedAt: "2026-04-01T12:05:00.000Z",
    });
    expect(calmFollowUp.shouldTransition).toBe(false);
    expect(calmFollowUp.nextDecision.resolvedMode).toBe("team");
    expect(calmFollowUp.nextDecision.activatedCapabilities).toContain("team");
  });

  it("canAuthorizeNamedTeam honors Native opt-out, delegation capabilities, and supervised approval restrictions", () => {
    const fullCaps = makeProviderCapabilities({ supportsSubagents: true });
    const noDelegationCaps = makeProviderCapabilities({
      supportsSubagents: false,
      supportsMcpTools: false,
    });
    const supervisedBlockedCaps: OrchestrationV2ProviderCapabilities = {
      ...fullCaps,
      approvals: { ...fullCaps.approvals, approvalsCanOriginateFromSubagents: false },
    };

    expect(
      canAuthorizeNamedTeam({
        settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "auto" },
        providerCapabilities: fullCaps,
        runtimeMode: "full-access",
      }),
    ).toBe(true);
    expect(
      canAuthorizeNamedTeam({
        settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "native" },
        providerCapabilities: fullCaps,
        runtimeMode: "full-access",
      }),
    ).toBe(false);
    expect(
      canAuthorizeNamedTeam({
        settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "auto" },
        providerCapabilities: noDelegationCaps,
        runtimeMode: "full-access",
      }),
    ).toBe(false);
    expect(
      canAuthorizeNamedTeam({
        settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "auto" },
        providerCapabilities: supervisedBlockedCaps,
        runtimeMode: "approval-required",
      }),
    ).toBe(false);
    expect(
      canAuthorizeNamedTeam({
        settings: { ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS, executionMode: "auto" },
        providerCapabilities: supervisedBlockedCaps,
        runtimeMode: "full-access",
        maxRuntimeMode: "approval-required",
      }),
    ).toBe(false);
  });

  it("constrains retained Team decisions under current tracking, escalation, Plan, and runtime policies", () => {
    const fullCaps = makeProviderCapabilities({ supportsSubagents: true });
    const supervisedBlockedCaps: OrchestrationV2ProviderCapabilities = {
      ...fullCaps,
      approvals: { ...fullCaps.approvals, approvalsCanOriginateFromSubagents: false },
    };
    const teamBaseSettings = {
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
      executionMode: "team" as const,
      capabilities: {
        scratchpadPolicy: "enabled" as const,
        checklistPolicy: "enabled" as const,
        teamPolicy: "auto" as const,
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy,
        allowDynamicEscalation: true,
        maxParallelAgents: 4,
      },
    };
    const initialTeam = evaluateAdaptiveExecution({
      prompt:
        "Coordinate auth, billing, and CLI changes across apps/server/src/a.ts, apps/web/src/b.ts, apps/mobile/src/c.ts, and packages/contracts/src/d.ts with security review.",
      settings: teamBaseSettings,
      providerCapabilities: fullCaps,
      runtimeMode: "full-access",
      decidedAt: "2026-04-01T12:00:00.000Z",
    });
    expect(initialTeam.resolvedMode).toBe("team");
    expect(initialTeam.activatedCapabilities).toContain("scratchpad");
    expect(initialTeam.activatedCapabilities).toContain("checklist");
    expect(initialTeam.activatedCapabilities).toContain("reservations");
    expect(initialTeam.recommendedRoles).toContain("implementer");

    // Disable checklist while dynamic escalation is disabled: checklist is stripped and rationale rebuilt.
    const checklistDisabled = evaluateInFlightTransition({
      currentDecision: initialTeam,
      settings: {
        ...teamBaseSettings,
        capabilities: {
          ...teamBaseSettings.capabilities,
          checklistPolicy: "disabled",
        },
        orchestrationPolicy: {
          ...teamBaseSettings.orchestrationPolicy,
          allowDynamicEscalation: false,
        },
      },
      providerCapabilities: fullCaps,
      runtimeMode: "full-access",
      transitionedAt: "2026-04-01T12:01:00.000Z",
    });
    expect(checklistDisabled.nextDecision.resolvedMode).toBe("team");
    expect(checklistDisabled.nextDecision.activatedCapabilities).not.toContain("checklist");
    expect(checklistDisabled.nextDecision.activatedCapabilities).toContain("scratchpad");
    expect(checklistDisabled.nextDecision.activatedCapabilities).toContain("team");
    expect(checklistDisabled.nextDecision.rationaleSummary).not.toContain("checklist");

    // Disable both tracking capabilities: neither scratchpad nor checklist remains, review stays.
    const bothDisabled = evaluateInFlightTransition({
      currentDecision: checklistDisabled.nextDecision,
      settings: {
        ...teamBaseSettings,
        capabilities: {
          ...teamBaseSettings.capabilities,
          scratchpadPolicy: "disabled",
          checklistPolicy: "disabled",
        },
        orchestrationPolicy: {
          ...teamBaseSettings.orchestrationPolicy,
          allowDynamicEscalation: false,
        },
      },
      providerCapabilities: fullCaps,
      runtimeMode: "full-access",
      transitionedAt: "2026-04-01T12:02:00.000Z",
    });
    expect(bothDisabled.nextDecision.activatedCapabilities).not.toContain("scratchpad");
    expect(bothDisabled.nextDecision.activatedCapabilities).not.toContain("checklist");
    expect(bothDisabled.nextDecision.activatedCapabilities).toContain("team");
    expect(bothDisabled.nextDecision.activatedCapabilities).toContain("review");

    // Re-enable checklist individually even with dynamic escalation disabled.
    const checklistReenabled = evaluateInFlightTransition({
      currentDecision: bothDisabled.nextDecision,
      settings: {
        ...teamBaseSettings,
        capabilities: {
          ...teamBaseSettings.capabilities,
          scratchpadPolicy: "disabled",
          checklistPolicy: "enabled",
        },
        orchestrationPolicy: {
          ...teamBaseSettings.orchestrationPolicy,
          allowDynamicEscalation: false,
        },
      },
      providerCapabilities: fullCaps,
      runtimeMode: "full-access",
      transitionedAt: "2026-04-01T12:03:00.000Z",
    });
    expect(checklistReenabled.nextDecision.activatedCapabilities).toContain("checklist");
    expect(checklistReenabled.nextDecision.activatedCapabilities).not.toContain("scratchpad");
    expect(checklistReenabled.nextDecision.rationaleSummary).toContain("checklist");

    // Plan mode strips reservations and implementer role and clamps parallelism.
    const planConstrained = evaluateInFlightTransition({
      currentDecision: initialTeam,
      settings: {
        ...teamBaseSettings,
        orchestrationPolicy: {
          ...teamBaseSettings.orchestrationPolicy,
          allowDynamicEscalation: false,
          maxParallelAgents: 6,
        },
      },
      providerCapabilities: fullCaps,
      runtimeMode: "full-access",
      interactionMode: "plan",
      transitionedAt: "2026-04-01T12:04:00.000Z",
    });
    expect(planConstrained.nextDecision.activatedCapabilities).not.toContain("reservations");
    expect(planConstrained.nextDecision.recommendedRoles ?? []).not.toContain("implementer");
    expect(planConstrained.nextDecision.maxParallelAgents).toBeLessThanOrEqual(3);

    // Supervised runtime downgrade blocks Team even when dynamic escalation is disabled.
    const supervisedDowngraded = evaluateInFlightTransition({
      currentDecision: initialTeam,
      settings: {
        ...teamBaseSettings,
        orchestrationPolicy: {
          ...teamBaseSettings.orchestrationPolicy,
          allowDynamicEscalation: false,
        },
      },
      providerCapabilities: supervisedBlockedCaps,
      runtimeMode: "approval-required",
      transitionedAt: "2026-04-01T12:05:00.000Z",
    });
    expect(supervisedDowngraded.shouldTransition).toBe(true);
    expect(supervisedDowngraded.nextDecision.resolvedMode).toBe("augmented");
    expect(supervisedDowngraded.nextDecision.activatedCapabilities).not.toContain("team");
  });
});

describe("usage.ts: UsageProviderKind parity", () => {
  it("covers kiro, fx, acpRegistry, and every UsageProviderKind literal", () => {
    for (const kind of UsageProviderKind.literals) {
      expect(USAGE_PROVIDER_KINDS).toContain(kind);
      expect(isUsageProviderKind(kind)).toBe(true);
    }
    expect(isUsageProviderKind("kiro")).toBe(true);
    expect(isUsageProviderKind("fx")).toBe(true);
    expect(isUsageProviderKind("acpRegistry")).toBe(true);
    expect(isUsageProviderKind("unknown-provider")).toBe(false);

    expect(usageProviderKindForDriver("kiro")).toBe("kiro");
    expect(usageProviderKindForDriver("fx")).toBe("fx");
    expect(usageProviderKindForDriver("acpRegistry")).toBe("acpRegistry");
    expect(usageProviderKindForDriver("claudeAgent")).toBe("claude");
    expect(Object.values(PROVIDER_DRIVER_TO_USAGE_PROVIDER)).toEqual(
      expect.arrayContaining([...UsageProviderKind.literals]),
    );
  });
});

describe("isSlashCommandPrompt shared command grammar", () => {
  it("classifies single-segment commands separately from multi-segment absolute paths and plain text", () => {
    expect(isSlashCommandPrompt("/compact")).toBe(true);
    expect(isSlashCommandPrompt("  /goal finish tests")).toBe(true);
    expect(isSlashCommandPrompt("/logout")).toBe(true);
    expect(isSlashCommandPrompt("/name")).toBe(true);
    expect(isSlashCommandPrompt("/home/user/project/file.ts needs review")).toBe(false);
    expect(isSlashCommandPrompt("  /var/log/app.log check errors")).toBe(false);
    expect(isSlashCommandPrompt('Quote "/compact" in plain text')).toBe(false);
    expect(isSlashCommandPrompt("Refactor /api/routes")).toBe(false);
  });
});
