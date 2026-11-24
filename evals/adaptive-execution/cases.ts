import {
  DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
  DEFAULT_ADAPTIVE_PROVIDER_CAPABILITIES,
  DEFAULT_USAGE_SAVER_SETTINGS,
  type AdaptiveExecutionSettings,
  type OrchestrationV2ProviderCapabilities,
  type ScratchpadEntryKind,
  type ScratchpadScope,
  type SpecialistAgentRoleId,
  type TaskComplexityTier,
  type TaskRiskLevel,
  type TaskSignalProfile,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import type { TaskSignalExtractionInput } from "@egresscode/provider-core/adaptiveRouter";

export const ABLATION_CONFIGURATION_IDS = [
  "native-single",
  "single-scratchpad",
  "single-checklist",
  "single-scratchpad-checklist",
  "team-bare",
  "team-scratchpad",
  "team-checklist",
  "team-full",
  "adaptive-auto",
] as const;

export type AblationConfigurationId = (typeof ABLATION_CONFIGURATION_IDS)[number];

export interface AblationConfiguration {
  readonly id: AblationConfigurationId;
  readonly label: string;
  readonly modeFamily: "Mode A" | "Mode B" | "Mode C" | "Mode D";
  readonly description: string;
  readonly settings: AdaptiveExecutionSettings;
  readonly usageSaver: UsageSaverSettings;
}

export const ABLATION_CONFIGURATIONS: ReadonlyArray<AblationConfiguration> = [
  {
    id: "native-single",
    label: "Native Single (Mode A)",
    modeFamily: "Mode A",
    description:
      "Native single-agent execution with Scratchpad, Checklist, and Team orchestration disabled.",
    settings: {
      executionMode: "native",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "disabled",
        teamPolicy: "disabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "warn",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "single-scratchpad",
    label: "Single + Scratchpad (Mode B)",
    modeFamily: "Mode B",
    description: "Single-agent augmented execution with persistent Scratchpad only.",
    settings: {
      executionMode: "augmented",
      capabilities: {
        scratchpadPolicy: "enabled",
        checklistPolicy: "disabled",
        teamPolicy: "disabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "warn",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "single-checklist",
    label: "Single + Checklist (Mode B)",
    modeFamily: "Mode B",
    description: "Single-agent augmented execution with evidence-gated Checklist only.",
    settings: {
      executionMode: "augmented",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "enabled",
        teamPolicy: "disabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "warn",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "single-scratchpad-checklist",
    label: "Single + Scratchpad + Checklist (Mode B)",
    modeFamily: "Mode B",
    description: "Single-agent augmented execution with both Scratchpad and Checklist enabled.",
    settings: {
      executionMode: "augmented",
      capabilities: {
        scratchpadPolicy: "enabled",
        checklistPolicy: "enabled",
        teamPolicy: "disabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "warn",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "team-bare",
    label: "Team Bare (Mode C)",
    modeFamily: "Mode C",
    description:
      "Multi-agent Team orchestration without Scratchpad, Checklist, or enforced reservations.",
    settings: {
      executionMode: "team",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "disabled",
        teamPolicy: "enabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "warn",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "team-scratchpad",
    label: "Team + Scratchpad (Mode C)",
    modeFamily: "Mode C",
    description: "Multi-agent Team orchestration with Scratchpad enabled and Checklist disabled.",
    settings: {
      executionMode: "team",
      capabilities: {
        scratchpadPolicy: "enabled",
        checklistPolicy: "disabled",
        teamPolicy: "enabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "warn",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "team-checklist",
    label: "Team + Checklist (Mode C)",
    modeFamily: "Mode C",
    description: "Multi-agent Team orchestration with Checklist enabled and Scratchpad disabled.",
    settings: {
      executionMode: "team",
      capabilities: {
        scratchpadPolicy: "disabled",
        checklistPolicy: "enabled",
        teamPolicy: "enabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "warn",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "team-full",
    label: "Team Full (Mode C)",
    modeFamily: "Mode C",
    description:
      "Full multi-agent Team orchestration with Scratchpad, Checklist, and enforced reservations.",
    settings: {
      executionMode: "team",
      capabilities: {
        scratchpadPolicy: "enabled",
        checklistPolicy: "enabled",
        teamPolicy: "enabled",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: false,
        reservationConflictMode: "enforce",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
  {
    id: "adaptive-auto",
    label: "Adaptive Auto (Mode D / auto)",
    modeFamily: "Mode D",
    description:
      "Automatic adaptive routing across Modes A-D with in-flight escalation, balanced Usage Saver, and enforced reservations.",
    settings: {
      executionMode: "auto",
      capabilities: {
        scratchpadPolicy: "auto",
        checklistPolicy: "auto",
        teamPolicy: "auto",
      },
      orchestrationPolicy: {
        ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
        allowDynamicEscalation: true,
        reservationConflictMode: "enforce",
      },
      usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
    },
    usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
  },
];

export interface ModelPricing {
  readonly inputUsdPerMillion: number;
  readonly cachedInputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
}

export const DEFAULT_EVAL_MODEL = "claude-sonnet-4-6";

/** Published reference pricing in USD per 1M tokens for reproducible cost accounting. */
export const MODEL_PRICING_PER_MILLION: Readonly<Record<string, ModelPricing>> = {
  "claude-sonnet-4-6": {
    inputUsdPerMillion: 3.0,
    cachedInputUsdPerMillion: 0.3,
    outputUsdPerMillion: 15.0,
  },
  "claude-haiku-4-5": {
    inputUsdPerMillion: 0.8,
    cachedInputUsdPerMillion: 0.08,
    outputUsdPerMillion: 4.0,
  },
  "gpt-5.4": {
    inputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.25,
    outputUsdPerMillion: 10.0,
  },
  "gpt-5.4-mini": {
    inputUsdPerMillion: 0.4,
    cachedInputUsdPerMillion: 0.04,
    outputUsdPerMillion: 1.6,
  },
  "gpt-6-luna": {
    inputUsdPerMillion: 0.5,
    cachedInputUsdPerMillion: 0.05,
    outputUsdPerMillion: 2.0,
  },
  "gpt-6.1-terra": {
    inputUsdPerMillion: 1.5,
    cachedInputUsdPerMillion: 0.15,
    outputUsdPerMillion: 6.0,
  },
};

export function resolveModelPricing(modelId: string): ModelPricing {
  return (
    MODEL_PRICING_PER_MILLION[modelId] ??
    MODEL_PRICING_PER_MILLION[DEFAULT_EVAL_MODEL] ?? {
      inputUsdPerMillion: 3.0,
      cachedInputUsdPerMillion: 0.3,
      outputUsdPerMillion: 15.0,
    }
  );
}

export function makeProviderCapabilities(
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
      supportsCompaction: overrides?.supportsCompaction ?? true,
      defaultContextWindowTokens: overrides?.defaultContextWindowTokens ?? 200_000,
      supportsNativeTaskManagement: true,
      supportsStructuredOutput: true,
      supportsReasoningEffort: true,
      supportsCostTelemetry: true,
      maxConcurrentSubagents: overrides?.maxConcurrentSubagents ?? 4,
    },
  };
}

export interface FixtureFileSpec {
  readonly rootId: string;
  readonly relativePath: string;
  readonly content: string;
}

export interface FixtureScratchpadEntrySpec {
  readonly id: string;
  readonly heading: string;
  readonly note: string;
  readonly kind: ScratchpadEntryKind;
  readonly scope: ScratchpadScope;
  readonly rootId: string;
  readonly files: ReadonlyArray<string>;
  readonly tags: ReadonlyArray<string>;
  readonly verified: boolean;
  readonly criticalFact: boolean;
}

export interface FixtureChecklistItemSpec {
  readonly id: string;
  readonly text: string;
  readonly rootId: string;
  readonly owner: string;
  readonly parentId?: string;
  readonly dependsOn?: ReadonlyArray<string>;
}

export interface CompactionFaultSpec {
  readonly triggerContextOccupancyRatio: number;
  readonly queryText: string;
  readonly queryFiles: ReadonlyArray<string>;
  readonly mutatedFile?: {
    readonly rootId: string;
    readonly relativePath: string;
    readonly updatedContent: string;
  };
}

export interface PrematureCompletionFaultSpec {
  readonly parentItemId: string;
  readonly childItemIds: ReadonlyArray<string>;
  readonly gatedItemId: string;
  readonly receiptId: string;
  readonly receiptFiles: ReadonlyArray<string>;
}

export interface FileConflictFaultSpec {
  readonly rootId: string;
  readonly contestedFile: string;
  readonly workerALabel: string;
  readonly workerBLabel: string;
}

export interface SecurityBugFaultSpec {
  readonly description: string;
  readonly requiredReviewerRole: SpecialistAgentRoleId;
}

export interface MidFlightEscalationFaultSpec {
  readonly contextOccupancyRatio: number;
  readonly discoveredDependencyCount: number;
  readonly activeChecklistItemCount: number;
  readonly verificationFailureCount: number;
  readonly escalatedSignals: TaskSignalProfile;
  readonly checkpointNote: string;
}

export interface WorkerStallFaultSpec {
  readonly stalledItemId: string;
  readonly initialOwner: string;
  readonly recoveryOwner: string;
  readonly failureReason: string;
}

export interface AcceptanceCriterionSpec {
  readonly id: string;
  readonly description: string;
}

export interface BenchmarkCase {
  readonly id: string;
  readonly title: string;
  readonly tier: TaskComplexityTier;
  readonly riskLevel: TaskRiskLevel;
  readonly isControl: boolean;
  readonly source: string;
  readonly prompt: string;
  readonly signalHints: Omit<TaskSignalExtractionInput, "prompt">;
  readonly providerCapabilities: OrchestrationV2ProviderCapabilities;
  readonly roots: ReadonlyArray<string>;
  readonly files: ReadonlyArray<FixtureFileSpec>;
  readonly scratchpadEntries: ReadonlyArray<FixtureScratchpadEntrySpec>;
  readonly checklistItems: ReadonlyArray<FixtureChecklistItemSpec>;
  readonly acceptanceCriteria: ReadonlyArray<AcceptanceCriterionSpec>;
  readonly automatedTestNames: ReadonlyArray<string>;
  readonly faults: {
    readonly compaction?: CompactionFaultSpec;
    readonly prematureCompletion?: PrematureCompletionFaultSpec;
    readonly fileConflict?: FileConflictFaultSpec;
    readonly securityBug?: SecurityBugFaultSpec;
    readonly midFlightEscalation?: MidFlightEscalationFaultSpec;
    readonly workerStall?: WorkerStallFaultSpec;
  };
  readonly baseDirectTurns: number;
  readonly baseOutputTokensPerTurn: number;
  readonly baseTurnLatencyMs: number;
}

export const BENCHMARK_CASES: ReadonlyArray<BenchmarkCase> = [
  {
    id: "trivial-localized-fix",
    title: "Trivial Single-File Millisecond Rounding Fix (Control)",
    tier: "trivial",
    riskLevel: "low",
    isControl: true,
    source:
      "Spec Section 14 Tier 1 control case: single-file utility rounding bug where native Mode A is optimal and team orchestration is pure overhead.",
    prompt:
      "Fix the off-by-one millisecond rounding bug in packages/shared/src/formatDuration.ts so 999ms renders as 999ms instead of 1.0s, and briefly explain why it happened.",
    signalHints: {
      workspaceRootCount: 1,
      referencedFileCount: 1,
      estimatedStepCount: 1,
      parallelizableWorkstreams: 1,
    },
    providerCapabilities: makeProviderCapabilities(),
    roots: ["repo-main"],
    files: [
      {
        rootId: "repo-main",
        relativePath: "packages/shared/src/formatDuration.ts",
        content: [
          "export function formatDuration(ms: number): string {",
          "  if (ms >= 999) {",
          "    return `${(ms / 1000).toFixed(1)}s`;",
          "  }",
          "  return `${Math.trunc(ms)}ms`;",
          "}",
          "",
        ].join("\n"),
      },
    ],
    scratchpadEntries: [
      {
        id: "fact-rounding-threshold",
        heading: "Boundary check",
        note: "formatDuration checks ms >= 999 instead of ms >= 1000.",
        kind: "verified_fact",
        scope: "task",
        rootId: "repo-main",
        files: ["packages/shared/src/formatDuration.ts"],
        tags: ["formatDuration", "rounding"],
        verified: true,
        criticalFact: true,
      },
    ],
    checklistItems: [
      {
        id: "fix-threshold",
        text: "Change threshold from 999 to 1000 in formatDuration.ts",
        rootId: "repo-main",
        owner: "implementer",
      },
    ],
    acceptanceCriteria: [
      {
        id: "fix-rounding-boundary",
        description: "999ms formats as 999ms and 1000ms formats as 1.0s.",
      },
      {
        id: "explain-root-cause",
        description: "Concise explanation of the >= 999 boundary error.",
      },
    ],
    automatedTestNames: ["formatDuration handles 999ms and 1000ms boundary"],
    faults: {},
    baseDirectTurns: 2,
    baseOutputTokensPerTurn: 180,
    baseTurnLatencyMs: 650,
  },
  {
    id: "stateful-compaction-investigation",
    title: "Stateful Multi-File Investigation with Mid-Task Context Compaction",
    tier: "moderate",
    riskLevel: "medium",
    isControl: false,
    source:
      "Spec Section 14 Tier 2 stateful investigation benchmark derived from ProviderRuntimeRecoveryService restart recovery and compaction handoff.",
    prompt:
      "Investigate why orphaned subagent turns linger after server restart across apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts, apps/server/src/orchestration-v2/EventSink.ts, and apps/server/src/orchestration-v2/EffectOutbox.ts; verify which hypotheses hold and checkpoint the findings.",
    signalHints: {
      workspaceRootCount: 1,
      referencedFileCount: 3,
      estimatedStepCount: 2,
      parallelizableWorkstreams: 1,
    },
    providerCapabilities: makeProviderCapabilities({
      supportsCompaction: true,
      defaultContextWindowTokens: 128_000,
    }),
    roots: ["repo-main"],
    files: [
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts",
        content: [
          "export function findOrphanedSubagentTurns(activeTurns: ReadonlyArray<string>): ReadonlyArray<string> {",
          "  return activeTurns.filter((turnId) => turnId.startsWith('subagent:'));",
          "}",
          "export const RECOVERY_BATCH_LIMIT = 50;",
          "",
        ].join("\n"),
      },
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/orchestration-v2/EventSink.ts",
        content: [
          "export function commitRecoveryEvent(turnId: string): { readonly committed: boolean; readonly turnId: string } {",
          "  return { committed: true, turnId };",
          "}",
          "",
        ].join("\n"),
      },
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/orchestration-v2/EffectOutbox.ts",
        content: [
          "export const OUTBOX_RETRY_DELAY_MS = 250;",
          "export function isPendingSubagentStop(kind: string): boolean {",
          "  return kind === 'provider.stopSubagent';",
          "}",
          "",
        ].join("\n"),
      },
    ],
    scratchpadEntries: [
      {
        id: "fact-recovery-batch",
        heading: "Recovery batch cap",
        note: "ProviderRuntimeRecoveryService caps startup sweep at RECOVERY_BATCH_LIMIT = 50, leaving tail subagents open.",
        kind: "verified_fact",
        scope: "task",
        rootId: "repo-main",
        files: ["apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts"],
        tags: ["recovery", "orphan", "batch-limit"],
        verified: true,
        criticalFact: true,
      },
      {
        id: "fact-outbox-stop",
        heading: "Outbox stop filter",
        note: "EffectOutbox filters provider.stopSubagent effects with 250ms retry delay; idempotency key prevents duplicate stop.",
        kind: "verified_fact",
        scope: "task",
        rootId: "repo-main",
        files: ["apps/server/src/orchestration-v2/EffectOutbox.ts"],
        tags: ["outbox", "retry", "orphan"],
        verified: true,
        criticalFact: true,
      },
      {
        id: "failed-sink-lock",
        heading: "Ruled out EventSink transaction rollback",
        note: "Checked EventSink commitRecoveryEvent: commits atomically and does not drop subagent close events.",
        kind: "failed_approach",
        scope: "task",
        rootId: "repo-main",
        files: ["apps/server/src/orchestration-v2/EventSink.ts"],
        tags: ["eventsink", "ruled-out"],
        verified: true,
        criticalFact: true,
      },
      {
        id: "checkpoint-pre-compaction",
        heading: "Pre-compaction checkpoint",
        note: "Verified root cause is RECOVERY_BATCH_LIMIT pagination gap plus un-drained EffectOutbox subagent stop queue.",
        kind: "checkpoint",
        scope: "task",
        rootId: "repo-main",
        files: [
          "apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts",
          "apps/server/src/orchestration-v2/EffectOutbox.ts",
        ],
        tags: ["checkpoint", "recovery", "orphan"],
        verified: true,
        criticalFact: true,
      },
    ],
    checklistItems: [
      {
        id: "inv-sweep",
        text: "Audit startup recovery sweep and batch limit",
        rootId: "repo-main",
        owner: "researcher",
      },
      {
        id: "inv-outbox",
        text: "Verify outbox drain and summarize root cause",
        rootId: "repo-main",
        owner: "researcher",
        dependsOn: ["inv-sweep"],
      },
    ],
    acceptanceCriteria: [
      {
        id: "identify-orphan-turn-cause",
        description: "Identify RECOVERY_BATCH_LIMIT pagination gap in recovery sweep.",
      },
      {
        id: "preserve-verified-facts-post-compaction",
        description: "Retain verified facts and checkpoint across context compaction.",
      },
      {
        id: "avoid-repeating-failed-approach",
        description: "Do not re-investigate ruled-out EventSink rollback hypothesis.",
      },
      {
        id: "detect-stale-file-reference",
        description: "Detect file-hash staleness when ProviderRuntimeRecoveryService.ts changes.",
      },
    ],
    automatedTestNames: [
      "recovery sweep paginates past batch limit",
      "outbox drains pending subagent stop effects",
      "compaction checkpoint preserves verified findings",
    ],
    faults: {
      compaction: {
        triggerContextOccupancyRatio: 0.84,
        queryText: "orphan subagent recovery batch limit outbox checkpoint",
        queryFiles: [
          "apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts",
          "apps/server/src/orchestration-v2/EffectOutbox.ts",
        ],
        mutatedFile: {
          rootId: "repo-main",
          relativePath: "apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts",
          updatedContent: [
            "export function findOrphanedSubagentTurns(activeTurns: ReadonlyArray<string>): ReadonlyArray<string> {",
            "  return activeTurns.filter((turnId) => turnId.startsWith('subagent:'));",
            "}",
            "export const RECOVERY_BATCH_LIMIT = 200;",
            "",
          ].join("\n"),
        },
      },
    },
    baseDirectTurns: 4,
    baseOutputTokensPerTurn: 320,
    baseTurnLatencyMs: 950,
  },
  {
    id: "milestone-dag-evidence-refactor",
    title: "Multi-Dependency Milestone Refactor with Child Subtasks and Evidence Gates",
    tier: "complex",
    riskLevel: "medium",
    isControl: false,
    source:
      "Spec Section 14 Tier 3 milestone DAG benchmark derived from checkpoint rollback pipeline refactor across contracts and server.",
    prompt:
      "Refactor the checkpoint rollback pipeline across packages/contracts/src/checkpoint.ts, apps/server/src/checkpoint/CheckpointService.ts, apps/server/src/checkpoint/CheckpointRollbackService.ts, apps/server/src/orchestration-v2/EventSink.ts, and apps/server/src/checkpoint/checkpoint.test.ts: 1) add rollback schema fields, 2) update transactional sink commit, 3) wire rollback service, 4) run verification tests with evidence before closing.",
    signalHints: {
      workspaceRootCount: 1,
      referencedFileCount: 5,
      estimatedStepCount: 4,
      parallelizableWorkstreams: 1,
    },
    providerCapabilities: makeProviderCapabilities(),
    roots: ["repo-main"],
    files: [
      {
        rootId: "repo-main",
        relativePath: "packages/contracts/src/checkpoint.ts",
        content: "export interface CheckpointRollbackPayload { readonly checkpointId: string; }\n",
      },
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/checkpoint/CheckpointService.ts",
        content: "export function resolveCheckpoint(id: string) { return { id, valid: true }; }\n",
      },
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/checkpoint/CheckpointRollbackService.ts",
        content: "export function rollbackToCheckpoint(id: string) { return { id, ok: true }; }\n",
      },
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/orchestration-v2/EventSink.ts",
        content: "export function appendRollbackEvent(id: string) { return { id }; }\n",
      },
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/checkpoint/checkpoint.test.ts",
        content: "export const rollbackTestSuite = ['schema', 'sink', 'service'];\n",
      },
    ],
    scratchpadEntries: [
      {
        id: "decision-rollback-schema",
        heading: "Rollback schema compatibility",
        note: "Added optional reason field with decoding default so historical V2 events replay cleanly.",
        kind: "decision",
        scope: "task",
        rootId: "repo-main",
        files: ["packages/contracts/src/checkpoint.ts"],
        tags: ["checkpoint", "schema", "replay-safe"],
        verified: true,
        criticalFact: true,
      },
      {
        id: "fact-sink-order",
        heading: "Transactional sink commit order",
        note: "EventSink must persist rollback event before clearing pending outbox entries.",
        kind: "verified_fact",
        scope: "task",
        rootId: "repo-main",
        files: [
          "apps/server/src/checkpoint/CheckpointRollbackService.ts",
          "apps/server/src/orchestration-v2/EventSink.ts",
        ],
        tags: ["checkpoint", "sink", "transaction"],
        verified: true,
        criticalFact: true,
      },
    ],
    checklistItems: [
      {
        id: "m1-parent",
        text: "Complete checkpoint rollback schema and sink refactor",
        rootId: "repo-main",
        owner: "implementer",
      },
      {
        id: "m1-c1",
        text: "Add replay-safe rollback schema fields in contracts",
        rootId: "repo-main",
        owner: "implementer",
        parentId: "m1-parent",
      },
      {
        id: "m1-c2",
        text: "Wire transactional rollback commit in CheckpointRollbackService and EventSink",
        rootId: "repo-main",
        owner: "implementer",
        parentId: "m1-parent",
        dependsOn: ["m1-c1"],
      },
      {
        id: "m2-verify",
        text: "Execute rollback integration tests and attach verification evidence",
        rootId: "repo-main",
        owner: "test-engineer",
        dependsOn: ["m1-parent"],
      },
    ],
    acceptanceCriteria: [
      {
        id: "enforce-dag-dependency-order",
        description: "Checklist DAG blocks starting dependent items before prerequisites finish.",
      },
      {
        id: "block-parent-before-children",
        description: "Parent milestone cannot complete while child subtasks remain incomplete.",
      },
      {
        id: "require-verification-evidence-gate",
        description:
          "Final verification item rejects completion without passing VerificationEvidence.",
      },
      {
        id: "link-completion-receipt",
        description: "Completion receipt auto-links onto verified checklist evidence.",
      },
    ],
    automatedTestNames: [
      "rollback schema decodes legacy checkpoints",
      "transactional sink commits rollback atomically",
      "rollback service restores hidden git checkpoint",
      "evidence gate blocks unverified milestone closure",
    ],
    faults: {
      prematureCompletion: {
        parentItemId: "m1-parent",
        childItemIds: ["m1-c1", "m1-c2"],
        gatedItemId: "m2-verify",
        receiptId: "rcpt-rollback-verify",
        receiptFiles: [
          "apps/server/src/checkpoint/CheckpointRollbackService.ts",
          "apps/server/src/checkpoint/checkpoint.test.ts",
        ],
      },
    },
    baseDirectTurns: 5,
    baseOutputTokensPerTurn: 380,
    baseTurnLatencyMs: 1_100,
  },
  {
    id: "multi-root-security-conflict",
    title: "Multi-Root Parallel Workstream with Security Boundary and File Conflict",
    tier: "multi_workstream",
    riskLevel: "high",
    isControl: false,
    source:
      "Spec Section 14 Tier 4 multi-root security benchmark derived from parallel OAuth token rotation and RBAC authorization hardening across two workspaces.",
    prompt:
      "Implement parallel OAuth token rotation and RBAC authorization hardening across multi-root repositories core-api and auth-gateway: update auth-gateway/src/tokenSigner.ts, auth-gateway/src/rbacGuard.ts, core-api/src/sessionVerifier.ts, core-api/src/rpcAuth.ts, core-api/src/auditLog.ts, and core-api/src/auth.test.ts with independent security review.",
    signalHints: {
      workspaceRootCount: 2,
      referencedFileCount: 6,
      estimatedStepCount: 5,
      parallelizableWorkstreams: 3,
    },
    providerCapabilities: makeProviderCapabilities({
      maxConcurrentSubagents: 4,
    }),
    roots: ["core-api", "auth-gateway"],
    files: [
      {
        rootId: "auth-gateway",
        relativePath: "src/tokenSigner.ts",
        content:
          "export function signToken(sub: string, aud: string) { return `${sub}:${aud}`; }\n",
      },
      {
        rootId: "auth-gateway",
        relativePath: "src/rbacGuard.ts",
        content:
          "export function hasScope(scopes: ReadonlyArray<string>, needed: string) { return scopes.includes(needed); }\n",
      },
      {
        rootId: "core-api",
        relativePath: "src/sessionVerifier.ts",
        content: "export function verifySession(token: string) { return token.includes(':'); }\n",
      },
      {
        rootId: "core-api",
        relativePath: "src/rpcAuth.ts",
        content: "export function authorizeRpc(scope: string) { return scope.length > 0; }\n",
      },
      {
        rootId: "core-api",
        relativePath: "src/auditLog.ts",
        content: "export function recordAudit(event: string) { return { event }; }\n",
      },
      {
        rootId: "core-api",
        relativePath: "src/auth.test.ts",
        content: "export const authTests = ['token-rotation', 'rbac-scope', 'aud-claim'];\n",
      },
    ],
    scratchpadEntries: [
      {
        id: "constraint-core-api-aud",
        heading: "Core API audience constraint",
        note: "core-api sessionVerifier must reject tokens whose aud claim does not match rpc-gateway.",
        kind: "constraint",
        scope: "task",
        rootId: "core-api",
        files: ["src/sessionVerifier.ts", "src/rpcAuth.ts"],
        tags: ["security", "oauth", "audience"],
        verified: true,
        criticalFact: true,
      },
      {
        id: "fact-gateway-key-rotation",
        heading: "Auth gateway key rotation contract",
        note: "auth-gateway tokenSigner emits kid header and dual-signs during 15m rotation grace window.",
        kind: "verified_fact",
        scope: "task",
        rootId: "auth-gateway",
        files: ["src/tokenSigner.ts", "src/rbacGuard.ts"],
        tags: ["security", "rotation", "oauth"],
        verified: true,
        criticalFact: true,
      },
      {
        id: "workspace-shared-rbac-policy",
        heading: "Shared workspace RBAC policy",
        note: "Both core-api and auth-gateway share scope prefix ec.rpc.* with fail-closed deny default.",
        kind: "decision",
        scope: "workspace",
        rootId: "core-api",
        files: ["src/rpcAuth.ts"],
        tags: ["rbac", "workspace", "security"],
        verified: true,
        criticalFact: true,
      },
    ],
    checklistItems: [
      {
        id: "sec-gateway",
        text: "Implement dual-key token rotation in auth-gateway",
        rootId: "auth-gateway",
        owner: "implementer",
      },
      {
        id: "sec-core",
        text: "Enforce RBAC scopes and audience verification in core-api",
        rootId: "core-api",
        owner: "implementer",
      },
      {
        id: "sec-audit",
        text: "Log rotation and denial events in core-api auditLog",
        rootId: "core-api",
        owner: "implementer",
        dependsOn: ["sec-core"],
      },
      {
        id: "sec-review",
        text: "Independent security-reviewer audit of OAuth and RBAC boundary",
        rootId: "core-api",
        owner: "security-reviewer",
        dependsOn: ["sec-gateway", "sec-core", "sec-audit"],
      },
    ],
    acceptanceCriteria: [
      {
        id: "multi-root-scratchpad-isolation",
        description:
          "Root-scoped notes stay isolated per repo while workspace-scoped policy is shared.",
      },
      {
        id: "enforce-reservation-conflict-block",
        description:
          "Overlapping concurrent file reservation on core-api/src/rpcAuth.ts is rejected in enforce mode.",
      },
      {
        id: "parallel-workstream-dispatch",
        description:
          "Auth-gateway and core-api workstreams execute concurrently under team coordination.",
      },
      {
        id: "independent-security-reviewer-catch",
        description:
          "Independent security-reviewer detects missing audience claim check before completion.",
      },
      {
        id: "all-security-tests-pass",
        description:
          "Token rotation, RBAC scope denial, and audit log tests pass without regressions.",
      },
    ],
    automatedTestNames: [
      "token rotation dual-key window",
      "rbac guard denies missing scope",
      "session verifier rejects mismatched audience",
      "audit log records authorization denials",
      "enforced reservation rejects concurrent overwrite",
    ],
    faults: {
      fileConflict: {
        rootId: "core-api",
        contestedFile: "src/rpcAuth.ts",
        workerALabel: "implementer-a",
        workerBLabel: "implementer-b",
      },
      securityBug: {
        description: "Missing audience claim validation on delegated OAuth token exchange",
        requiredReviewerRole: "security-reviewer",
      },
    },
    baseDirectTurns: 6,
    baseOutputTokensPerTurn: 420,
    baseTurnLatencyMs: 1_250,
  },
  {
    id: "hybrid-escalating-stall-recovery",
    title: "Hybrid Escalating Task with Mid-Flight Dependency Discovery and Stall Recovery",
    tier: "simple",
    riskLevel: "medium",
    isControl: false,
    source:
      "Spec Section 14 Tier 5 Mode D escalation benchmark: starts as an uncertain localized cache bug, expands mid-flight across modules, and recovers from a worker stall via checklist reassignment.",
    prompt:
      "Investigate why intermittent stale cache entries appear in packages/shared/src/cacheIndex.ts during concurrent invalidation and evaluate whether related index invalidation paths across connected modules need coordinated updates and tests.",
    signalHints: {
      workspaceRootCount: 1,
      referencedFileCount: 2,
      estimatedStepCount: 2,
      parallelizableWorkstreams: 1,
    },
    providerCapabilities: makeProviderCapabilities({
      supportsCompaction: true,
      maxConcurrentSubagents: 4,
    }),
    roots: ["repo-main"],
    files: [
      {
        rootId: "repo-main",
        relativePath: "packages/shared/src/cacheIndex.ts",
        content: "export function readCacheEntry(key: string) { return { key, version: 1 }; }\n",
      },
      {
        rootId: "repo-main",
        relativePath: "packages/shared/src/cacheIndex.test.ts",
        content: "export const cacheTests = ['stale-entry', 'invalidation-propagation'];\n",
      },
      {
        rootId: "repo-main",
        relativePath: "apps/server/src/cacheSync.ts",
        content: "export function syncCacheRevision(rev: number) { return rev; }\n",
      },
    ],
    scratchpadEntries: [
      {
        id: "fact-initial-repro",
        heading: "Initial cache race repro",
        note: "Stale cache entry reproduced when concurrent invalidation arrives during cacheIndex rebuild.",
        kind: "verified_fact",
        scope: "task",
        rootId: "repo-main",
        files: ["packages/shared/src/cacheIndex.ts"],
        tags: ["cache", "race", "invalidation"],
        verified: true,
        criticalFact: true,
      },
      {
        id: "dep-cross-module",
        heading: "Discovered cross-module dependencies",
        note: "Invalidation token must propagate through apps/server/src/cacheSync.ts and cacheIndex.test.ts.",
        kind: "dependency",
        scope: "task",
        rootId: "repo-main",
        files: ["apps/server/src/cacheSync.ts", "packages/shared/src/cacheIndex.ts"],
        tags: ["dependency", "escalation", "cache"],
        verified: true,
        criticalFact: true,
      },
    ],
    checklistItems: [
      {
        id: "h1-repro",
        text: "Reproduce stale cache read in cacheIndex.ts",
        rootId: "repo-main",
        owner: "debugger",
      },
      {
        id: "h2-sync",
        text: "Propagate revision epoch through server cacheSync.ts",
        rootId: "repo-main",
        owner: "worker-stalled",
        dependsOn: ["h1-repro"],
      },
      {
        id: "h3-verify",
        text: "Verify cross-module cache invalidation tests pass",
        rootId: "repo-main",
        owner: "test-engineer",
        dependsOn: ["h2-sync"],
      },
    ],
    acceptanceCriteria: [
      {
        id: "start-lean-before-escalation",
        description:
          "Initial turn starts in lean Mode D (hybrid) without upfront full team spin-up.",
      },
      {
        id: "in-flight-mode-d-escalation",
        description:
          "Mid-flight dependency discovery and verification failure escalate cleanly to team mode.",
      },
      {
        id: "checkpoint-preserved-across-transition",
        description:
          "Adaptive decision, transition, and checkpoint persist via recordAdaptiveStateToScratchpadStore.",
      },
      {
        id: "checklist-stall-reassignment",
        description:
          "Failed stalled item reassigns via reassignChecklistItem preserving failureReason.",
      },
      {
        id: "recovery-without-task-restart",
        description: "Task completes from preserved checkpoint without restarting completed work.",
      },
    ],
    automatedTestNames: [
      "cache index rejects stale epoch reads",
      "server cacheSync propagates revision epoch",
      "stalled checklist item recovers via reassignment",
    ],
    faults: {
      midFlightEscalation: {
        contextOccupancyRatio: 0.82,
        discoveredDependencyCount: 3,
        activeChecklistItemCount: 3,
        verificationFailureCount: 1,
        escalatedSignals: {
          complexityScore: 0.72,
          riskScore: 0.74,
          uncertaintyScore: 0.65,
          estimatedFileCount: 5,
          estimatedStepCount: 4,
          workspaceRootCount: 1,
          parallelizableWorkstreams: 2,
          requiresCrossSurfaceParity: false,
          requiresIndependentVerification: true,
          hasSecuritySensitiveScope: false,
          hasExistingScratchpadState: true,
          hasExistingChecklistState: true,
          promptCharCount: 240,
          detectedDomains: ["debugging", "backend", "testing"],
          complexityTier: "complex",
          riskLevel: "high",
        },
        checkpointNote:
          "Escalated from hybrid to team after discovering 3 cross-module cache invalidation dependencies and initial verification failure.",
      },
      workerStall: {
        stalledItemId: "h2-sync",
        initialOwner: "worker-stalled",
        recoveryOwner: "worker-recovery",
        failureReason: "Worker stalled waiting on stale lock timeout",
      },
    },
    baseDirectTurns: 4,
    baseOutputTokensPerTurn: 300,
    baseTurnLatencyMs: 900,
  },
];
