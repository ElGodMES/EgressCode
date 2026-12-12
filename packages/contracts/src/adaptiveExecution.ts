import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { Sha256Digest } from "./review.ts";

const UnitInterval = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);

const NonNegativeNumber = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));

export const EXECUTION_MODES = ["auto", "native", "augmented", "team", "hybrid", "manual"] as const;
export const ExecutionMode = Schema.Literals(EXECUTION_MODES);
export type ExecutionMode = typeof ExecutionMode.Type;

const RESOLVED_EXECUTION_MODES = ["native", "augmented", "team", "hybrid"] as const;
export const ResolvedExecutionMode = Schema.Literals(RESOLVED_EXECUTION_MODES);
export type ResolvedExecutionMode = typeof ResolvedExecutionMode.Type;

export const CapabilityTogglePolicy = Schema.Literals(["auto", "enabled", "disabled"]);
export type CapabilityTogglePolicy = typeof CapabilityTogglePolicy.Type;

export const CapabilityActivationPolicy = Schema.Struct({
  scratchpadPolicy: CapabilityTogglePolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
  checklistPolicy: CapabilityTogglePolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
  teamPolicy: CapabilityTogglePolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
});
export type CapabilityActivationPolicy = typeof CapabilityActivationPolicy.Type;

export const DEFAULT_CAPABILITY_ACTIVATION_POLICY: CapabilityActivationPolicy = {
  scratchpadPolicy: "auto",
  checklistPolicy: "auto",
  teamPolicy: "auto",
};

export const ReservationConflictMode = Schema.Literals(["warn", "enforce"]);
export type ReservationConflictMode = typeof ReservationConflictMode.Type;

export const MAX_ADAPTIVE_REVIEW_ROUNDS = 100;
const DEFAULT_ADAPTIVE_REVIEW_ROUNDS = 100;
const MaxAdaptiveParallelAgents = PositiveInt.check(Schema.isLessThanOrEqualTo(16));
const MaxAdaptiveReviewRounds = NonNegativeInt.check(
  Schema.isLessThanOrEqualTo(MAX_ADAPTIVE_REVIEW_ROUNDS),
);

export const AdaptiveOrchestrationPolicy = Schema.Struct({
  maxParallelAgents: MaxAdaptiveParallelAgents.pipe(Schema.withDecodingDefault(Effect.succeed(4))),
  maxReviewRounds: MaxAdaptiveReviewRounds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ADAPTIVE_REVIEW_ROUNDS)),
  ),
  escalationRiskThreshold: UnitInterval.pipe(Schema.withDecodingDefault(Effect.succeed(0.7))),
  allowDynamicEscalation: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  reservationConflictMode: ReservationConflictMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("warn" as const)),
  ),
});
export type AdaptiveOrchestrationPolicy = typeof AdaptiveOrchestrationPolicy.Type;

export const DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY: AdaptiveOrchestrationPolicy = {
  maxParallelAgents: 4,
  maxReviewRounds: DEFAULT_ADAPTIVE_REVIEW_ROUNDS,
  escalationRiskThreshold: 0.7,
  allowDynamicEscalation: true,
  reservationConflictMode: "warn",
};

export const USAGE_SAVER_MODES = [
  "efficiency-first",
  "balanced",
  "quality-first",
  "maximum-verification",
  "custom",
] as const;
export const UsageSaverMode = Schema.Literals(USAGE_SAVER_MODES);
export type UsageSaverMode = typeof UsageSaverMode.Type;

const MaxParallelSubagents = PositiveInt.check(Schema.isLessThanOrEqualTo(16));

export const UsageSaverCustomBudget = Schema.Struct({
  maxInputTokens: Schema.optional(PositiveInt),
  maxOutputTokens: Schema.optional(PositiveInt),
  maxTotalTokens: Schema.optional(PositiveInt),
  maxDurationMs: Schema.optional(PositiveInt),
  maxMcpCalls: Schema.optional(PositiveInt),
  maxCostUsd: Schema.optional(NonNegativeNumber),
  maxParallelSubagents: Schema.optional(MaxParallelSubagents),
});
export type UsageSaverCustomBudget = typeof UsageSaverCustomBudget.Type;

// Null removes a cap, while omission leaves it untouched for existing clients.
export const UsageSaverCustomBudgetPatch = Schema.Struct({
  maxInputTokens: Schema.optional(Schema.NullOr(PositiveInt)),
  maxOutputTokens: Schema.optional(Schema.NullOr(PositiveInt)),
  maxTotalTokens: Schema.optional(Schema.NullOr(PositiveInt)),
  maxDurationMs: Schema.optional(Schema.NullOr(PositiveInt)),
  maxMcpCalls: Schema.optional(Schema.NullOr(PositiveInt)),
  maxCostUsd: Schema.optional(Schema.NullOr(NonNegativeNumber)),
  maxParallelSubagents: Schema.optional(Schema.NullOr(MaxParallelSubagents)),
});
export type UsageSaverCustomBudgetPatch = typeof UsageSaverCustomBudgetPatch.Type;

export const UsageSaverSettings = Schema.Struct({
  mode: UsageSaverMode.pipe(Schema.withDecodingDefault(Effect.succeed("balanced" as const))),
  customBudget: Schema.optional(UsageSaverCustomBudget),
  preserveVerificationQuality: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
});
export type UsageSaverSettings = typeof UsageSaverSettings.Type;

export const UsageSaverSettingsPatch = Schema.Struct({
  mode: Schema.optionalKey(UsageSaverMode),
  customBudget: Schema.optional(Schema.NullOr(UsageSaverCustomBudgetPatch)),
  preserveVerificationQuality: Schema.optionalKey(Schema.Boolean),
});
export type UsageSaverSettingsPatch = typeof UsageSaverSettingsPatch.Type;

export const DEFAULT_USAGE_SAVER_SETTINGS: UsageSaverSettings = {
  mode: "balanced",
  preserveVerificationQuality: true,
};

export const AdaptiveExecutionSettings = Schema.Struct({
  executionMode: ExecutionMode.pipe(Schema.withDecodingDefault(Effect.succeed("auto" as const))),
  capabilities: CapabilityActivationPolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CAPABILITY_ACTIVATION_POLICY)),
  ),
  orchestrationPolicy: AdaptiveOrchestrationPolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY)),
  ),
  usageSaver: UsageSaverSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_USAGE_SAVER_SETTINGS)),
  ),
});
export type AdaptiveExecutionSettings = typeof AdaptiveExecutionSettings.Type;

const CapabilityActivationPolicyPatch = Schema.Struct({
  scratchpadPolicy: Schema.optionalKey(CapabilityTogglePolicy),
  checklistPolicy: Schema.optionalKey(CapabilityTogglePolicy),
  teamPolicy: Schema.optionalKey(CapabilityTogglePolicy),
});

const AdaptiveOrchestrationPolicyPatch = Schema.Struct({
  maxParallelAgents: Schema.optionalKey(MaxAdaptiveParallelAgents),
  maxReviewRounds: Schema.optionalKey(MaxAdaptiveReviewRounds),
  escalationRiskThreshold: Schema.optionalKey(UnitInterval),
  allowDynamicEscalation: Schema.optionalKey(Schema.Boolean),
  reservationConflictMode: Schema.optionalKey(ReservationConflictMode),
});

export const AdaptiveExecutionSettingsPatch = Schema.Struct({
  executionMode: Schema.optionalKey(ExecutionMode),
  capabilities: Schema.optionalKey(CapabilityActivationPolicyPatch),
  orchestrationPolicy: Schema.optionalKey(AdaptiveOrchestrationPolicyPatch),
  usageSaver: Schema.optionalKey(UsageSaverSettingsPatch),
});
export type AdaptiveExecutionSettingsPatch = typeof AdaptiveExecutionSettingsPatch.Type;

export const DEFAULT_ADAPTIVE_EXECUTION_SETTINGS: AdaptiveExecutionSettings = {
  executionMode: "auto",
  capabilities: DEFAULT_CAPABILITY_ACTIVATION_POLICY,
  orchestrationPolicy: DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
  usageSaver: DEFAULT_USAGE_SAVER_SETTINGS,
};

export const SPECIALIST_AGENT_ROLE_IDS = [
  "architect",
  "researcher",
  "implementer",
  "debugger",
  "reviewer",
  "security-reviewer",
  "test-engineer",
  "performance-specialist",
  "integration-specialist",
] as const;
export const SpecialistAgentRoleId = Schema.Literals(SPECIALIST_AGENT_ROLE_IDS);
export type SpecialistAgentRoleId = typeof SpecialistAgentRoleId.Type;

export const AdaptiveCapability = Schema.Literals([
  "scratchpad",
  "checklist",
  "team",
  "reservations",
  "review",
  "compaction",
]);
export type AdaptiveCapability = typeof AdaptiveCapability.Type;

export const TaskComplexityTier = Schema.Literals([
  "trivial",
  "simple",
  "moderate",
  "complex",
  "multi_workstream",
]);
export type TaskComplexityTier = typeof TaskComplexityTier.Type;

export const TaskRiskLevel = Schema.Literals(["low", "medium", "high", "critical"]);
export type TaskRiskLevel = typeof TaskRiskLevel.Type;

export const TaskSignalProfile = Schema.Struct({
  complexityScore: UnitInterval,
  riskScore: UnitInterval,
  uncertaintyScore: UnitInterval,
  estimatedFileCount: NonNegativeInt,
  estimatedStepCount: NonNegativeInt,
  workspaceRootCount: NonNegativeInt,
  parallelizableWorkstreams: NonNegativeInt,
  requiresCrossSurfaceParity: Schema.Boolean,
  requiresIndependentVerification: Schema.Boolean,
  hasSecuritySensitiveScope: Schema.Boolean,
  hasExistingScratchpadState: Schema.Boolean,
  hasExistingChecklistState: Schema.Boolean,
  promptCharCount: NonNegativeInt,
  detectedDomains: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  complexityTier: Schema.optional(TaskComplexityTier),
  riskLevel: Schema.optional(TaskRiskLevel),
});
export type TaskSignalProfile = typeof TaskSignalProfile.Type;

/** CoT-safe adaptive routing decision recorded for UI observability and telemetry. */
export const AdaptiveExecutionDecision = Schema.Struct({
  requestedMode: ExecutionMode,
  resolvedMode: ResolvedExecutionMode,
  rationaleSummary: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  reasonCodes: Schema.Array(TrimmedNonEmptyString),
  activatedCapabilities: Schema.Array(AdaptiveCapability),
  recommendedRoles: Schema.optional(Schema.Array(SpecialistAgentRoleId)),
  releasedRoles: Schema.optional(Schema.Array(SpecialistAgentRoleId)),
  maxParallelAgents: PositiveInt,
  usageSaverMode: UsageSaverMode,
  signals: Schema.optional(TaskSignalProfile),
  decidedAt: IsoDateTime,
});
export type AdaptiveExecutionDecision = typeof AdaptiveExecutionDecision.Type;

export const ExecutionModeTransitionDirection = Schema.Literals([
  "escalate",
  "deescalate",
  "reconfigure",
]);
export type ExecutionModeTransitionDirection = typeof ExecutionModeTransitionDirection.Type;

/** CoT-safe mode transition emitted during in-flight Mode D escalation or de-escalation. */
export const ExecutionModeTransition = Schema.Struct({
  fromMode: ResolvedExecutionMode,
  toMode: ResolvedExecutionMode,
  direction: ExecutionModeTransitionDirection,
  rationaleSummary: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  reasonCodes: Schema.Array(TrimmedNonEmptyString),
  activatedCapabilities: Schema.Array(AdaptiveCapability),
  deactivatedCapabilities: Schema.optional(Schema.Array(AdaptiveCapability)),
  releasedRoles: Schema.Array(SpecialistAgentRoleId),
  transitionedAt: IsoDateTime,
  turnId: Schema.optional(TrimmedNonEmptyString),
});
export type ExecutionModeTransition = typeof ExecutionModeTransition.Type;

export const SCRATCHPAD_ENTRY_KINDS = [
  "verified_fact",
  "hypothesis",
  "decision",
  "constraint",
  "file_ref",
  "unresolved_problem",
  "dependency",
  "failed_approach",
  "checkpoint",
  "handoff",
  "note",
] as const;
export const ScratchpadEntryKind = Schema.Literals(SCRATCHPAD_ENTRY_KINDS);
export type ScratchpadEntryKind = typeof ScratchpadEntryKind.Type;

export const SCRATCHPAD_SCOPES = ["task", "team", "project", "workspace"] as const;
export const ScratchpadScope = Schema.Literals(SCRATCHPAD_SCOPES);
export type ScratchpadScope = typeof ScratchpadScope.Type;

export const ScratchpadEntryMetadata = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  checklistItemId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  kind: ScratchpadEntryKind,
  scope: ScratchpadScope,
  verified: Schema.Boolean,
  confidence: Schema.optional(UnitInterval),
  root: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  files: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))).check(
      Schema.isMaxLength(200),
    ),
  ),
  fileHashes: Schema.optional(Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString)),
  tags: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(50)),
  ),
  version: PositiveInt,
  supersedesId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  expiresAt: Schema.optional(IsoDateTime),
  stale: Schema.optional(Schema.Boolean),
  staleReason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  contentHash: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type ScratchpadEntryMetadata = typeof ScratchpadEntryMetadata.Type;

export const CHECKLIST_ITEM_STATUSES = [
  "pending",
  "in_progress",
  "blocked",
  "failed",
  "completed",
] as const;
export const ChecklistItemStatus = Schema.Literals(CHECKLIST_ITEM_STATUSES);
export type ChecklistItemStatus = typeof ChecklistItemStatus.Type;

export const LESSON_DISTILLATION_STATUSES = [
  "not_required",
  "required",
  "distilled",
  "waived_non_constraint",
] as const;
export const LessonDistillationStatus = Schema.Literals(LESSON_DISTILLATION_STATUSES);
export type LessonDistillationStatus = typeof LessonDistillationStatus.Type;

export const VERIFICATION_EVIDENCE_KINDS = [
  "test",
  "typecheck",
  "lint",
  "build",
  "diff_verified",
  "acceptance_criteria",
  "independent_review",
  "completion_receipt",
] as const;
export const VerificationEvidenceKind = Schema.Literals(VERIFICATION_EVIDENCE_KINDS);
export type VerificationEvidenceKind = typeof VerificationEvidenceKind.Type;

export const VerificationEvidence = Schema.Struct({
  kind: VerificationEvidenceKind,
  passed: Schema.Boolean,
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  command: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  receiptId: Schema.optional(TrimmedNonEmptyString),
  candidateReceiptId: Schema.optionalKey(Sha256Digest),
  verifierRole: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  recordedAt: IsoDateTime,
});
export type VerificationEvidence = typeof VerificationEvidence.Type;

export const ExecutionTelemetrySnapshot = Schema.Struct({
  inputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  contextInjectionBytes: NonNegativeInt,
  mcpToolCallCount: NonNegativeInt,
  agentCommunicationBytes: NonNegativeInt,
  repeatedFileReadCount: NonNegativeInt,
  deduplicatedReadCount: NonNegativeInt,
  durationMs: NonNegativeInt,
  verificationPassCount: NonNegativeInt,
  verificationFailCount: NonNegativeInt,
  recoveryCount: NonNegativeInt,
  estimatedCostUsd: NonNegativeNumber,
  directTokens: NonNegativeInt,
  coordinationOverheadTokens: NonNegativeInt,
});
export type ExecutionTelemetrySnapshot = typeof ExecutionTelemetrySnapshot.Type;

export const EMPTY_EXECUTION_TELEMETRY_SNAPSHOT: ExecutionTelemetrySnapshot = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  contextInjectionBytes: 0,
  mcpToolCallCount: 0,
  agentCommunicationBytes: 0,
  repeatedFileReadCount: 0,
  deduplicatedReadCount: 0,
  durationMs: 0,
  verificationPassCount: 0,
  verificationFailCount: 0,
  recoveryCount: 0,
  estimatedCostUsd: 0,
  directTokens: 0,
  coordinationOverheadTokens: 0,
};
