import {
  isDelegatedAppThread,
  type AgentRole,
  ALL_BUILT_IN_AGENT_ROLES,
  type AgentTeamSlot,
  type ProviderInstanceId,
  CommandId,
  type CompletionReceiptCheck,
  type CompletionReceiptCheckSource,
  type CompletionReceiptSummary,
  type ContextTransferId,
  DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
  DEFAULT_AGENT_ROLES,
  DEFAULT_USAGE_SAVER_SETTINGS,
  type UsageSaverSettings,
  normalizeAgentRoles,
  type RunId,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  NodeId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS,
  ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  TurnItemId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpTaskTier,
  type OrchestratorMcpTokenUsage,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  type ProjectId,
  type RunAttemptId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  ProviderRequestKind,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  scheduledTaskThreadMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings as ServerSettingsData,
  type SubagentTokenBudget,
  type SubagentTokenBudgetRoleKey,
  ThreadId,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  resolveProjectProviderInstanceEnabled,
  SECRET_REQUEST_UNSAVED_NOTE,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as KeyedLock from "@egresscode/shared/KeyedLock";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@egresscode/shared/model";
import { backgroundWorkHoldsCompletion } from "@egresscode/shared/orchestrationV2PendingBackgroundWork";
import {
  latestRootProviderFailure,
  runRanAfter,
} from "@egresscode/shared/orchestrationV2ThreadError";
import {
  isAbsolutePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import {
  agentTeamTeammateLane,
  effectiveAgentTeams,
  implicitAgentTeamTeammateId,
  resolveAgentTeamAssignments,
  sanitizeModelSelectionOptions,
} from "@egresscode/shared/agentTeamSend";
import {
  canAutomaticallySelectProvider,
  canAutomaticallySubstituteProvider,
  exhaustedUsageWindow,
  isExplicitBillingProviderDriver,
  type ProviderBillingMetadataSources,
} from "@egresscode/shared/usageLimits";
import {
  checklistCapContinuationIds,
  hasChecklistCapContinuation,
  legacyChecklistCapContinuation,
} from "../orchestration-v2/ChecklistCapContinuation.ts";
import { teamSelectionAvailable } from "../orchestration-v2/teamLeadSelection.ts";
import { formatThreadLink } from "@egresscode/shared/threadLinks";
import { threadPullRequestUpdatedAtMs } from "@egresscode/shared/threadPullRequests";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Tool from "effect/ai/Tool";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  clearThreadMarketplaceScope,
  recordThreadMarketplaceScope,
} from "./marketplaceMcpScope.ts";
import { providerRuntimeMode } from "../orchestration-v2/RuntimePolicy.ts";
import {
  resolveDelegationFallbackRole,
  resolveEligibleRoleFallbackSelection,
  usageLimitBreakerFor,
} from "../orchestration-v2/subagentUsageLimitFallback.ts";
import {
  subagentReportToolTypes,
  subagentResultForRun,
  subagentResultTurnItemTypes,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@egresscode/provider-core/server/subagentProjection";
import { buildDelegatedWorktreeBranchName } from "@egresscode/shared/git";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { AuthenticatedDelegation } from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  clientModeCeiling,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ServerConfig from "../config.ts";
import { acpCallerInlineCapBytes, acpCallerWaitCapMs, callerInlineCapBytes } from "./acpCallers.ts";
import {
  consumePendingPreinjectedLessonSeed,
  consumePersistedPendingPreinjectedLessonSeed,
  earliestRootRun,
  earliestWorkspacePreparedRun,
  createDelegatedRootContextLoader,
  filterSelectedSimMemoryForBoundedContext,
  inferSimMemoryDomain,
  loadPreinjectedRootContextWithSelection,
  persistPendingPreinjectedLessonSeedHandle,
  type PreinjectedLessons,
  type PreinjectedRootContextSelection,
  rekeyPendingPreinjectedLessonSeed,
  rememberPendingPreinjectedLessonSeed,
  selectWorkspaceRoot,
} from "./delegatedRootContext.ts";
import type { SimMemoryDomain } from "@egresscode/contracts";
import type { SimMemoryInjectedRef } from "../persistence/SimMemoryRepository.ts";
import * as SimMemoryService from "../simMemory/SimMemoryService.ts";
import {
  delegatedReceiptSimEvidence,
  delegatedReviewSimEvidence,
  effectiveDelegatedTaskId,
  isNonImplementationRole,
  recordSimRunOutcomeBestEffort,
  resolveImplementationSimRunForLineage,
  simRunRef,
} from "../simMemory/simRunOutcomeHelpers.ts";
import {
  persistDelegatedSimSelection,
  removeDelegatedSimSelection,
} from "../simMemory/delegatedSimSelectionStore.ts";
import { exactLessonRootPath } from "./projectLessonStorage.ts";
import { isLessonRole } from "./toolkits/lesson/tools.ts";
import { delegatedTaskRun, taskResultTransfer } from "../teamTaskLifecycle.ts";
import {
  delegatedRoleFromPrompt,
  delegatedRoleEvidence,
  filterReadOnlyDelegatedReceiptFiles,
  findDelegatedRole,
  interactionModeRank,
  DEFAULT_MAX_ACTIVE_LEAF_INSPECTORS_PER_THREAD,
  candidateReviewerVerdictGuidance,
  formatHandoffContext,
  isIndependentReviewerRole,
  isLeafInspectorTask,
  isPlannerPrompt,
  isReadOnlyDelegatedRole,
  isReviewRoundRole,
  isVerificationRole,
  leafInspectorLimitMessage,
  leafInspectorDelegationModes,
  leafInspectorDelegationRefused,
  plannerDelegationModes,
  readOnlySpecialistDelegationModes,
  resolveSpecialistRoleId,
  resolveTeammateSpecialistRoleId,
  restrictedDelegateTaskDenial,
  resolveInteractionMode,
  resolveRuntimeMode,
  reviewerDelegationModes,
  runtimeModeRank,
  splitLeadingHostEnvironment,
  localTaskLaunch,
  usesReadOnlyStandingPreamble,
} from "./delegatedTaskModes.ts";
import { deriveCompletionReceiptStatus } from "./completionReceiptStatus.ts";
import { inspectPriorWorktreeSurvival, resolveDelegatedWorktreeBase } from "./delegatedWorktree.ts";
import {
  defaultDelegatedTokenBudget,
  routineDelegatedInteractionMode,
} from "./delegatedTaskDefaults.ts";
import { resolveUsageSaverProfile } from "@egresscode/provider-core/adaptiveRouter";
import {
  hasHostEnvironmentTag,
  HostEnvironmentProbe,
} from "../environment/HostEnvironmentProbe.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import { resolveEffectiveSubagentBudget } from "../orchestration-v2/SubagentTokenBudgetGuard.ts";
import {
  isIndependentReviewerInLineage,
  resolveCallerDelegatedRole,
} from "./delegatedRoleLineage.ts";
import {
  checklistDelegationHeadroom,
  checklistDelegationLimits,
  MAX_STALLED_REVIEW_ATTEMPTS,
  classifyChecklistReview,
  countImplementationFixes,
  evaluateReviewDelegationRetryStreak,
  formatReviewDelegationRetryCapMessage,
  isReviewOrAuditDelegation,
  parseReviewVerdict,
  type ReviewDelegationAttemptRecord,
  type ReviewDelegationClassificationSubagent,
} from "./reviewDelegationRetryCap.ts";
import {
  compareDelegatedTaskGitBaseline,
  delegatedReceiptPatchFile,
  findOutOfScopeReceiptFiles,
  GitReceiptError,
  includeDelegatedReceiptPatchFiles,
  isDelegatedReceiptExempt,
  matchesGitReceiptRootDirectory,
  readGitReceiptDirectoryIdentity,
  resolveDelegatedTaskGitWorktree,
  sameGitReceiptCheckout,
  sameGitReceiptDirectory,
  verifyDelegatedTaskExistingWorktree,
} from "./delegatedTaskReceiptGitState.ts";
import {
  parseCargoVerifyDiagnostics,
  parseOxlintVerifyDiagnostics,
  parseTypeScriptVerifyDiagnostics,
  parseVitestVerifyDiagnostics,
  toWorkspaceRelativePosixPath,
} from "../review/verificationDiagnostics.ts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import { MAX_LINEAGE_DEPTH } from "@egresscode/shared/scratchpad";
import {
  claimChecklistItemForDelegation,
  delegatedTaskTerminalStatus,
  findTeamDelegatedTaskContextByChildThread,
  findTeamDelegatedTaskContextByResumedFrom,
  hasDelegatedFinalSummary,
  hasSavedReceiptPatch,
  listTeamCompletionReceiptRecords,
  listTeamCompletionReceipts,
  mutateTeamChecklist,
  confirmChecklistCapContinuation,
  decideChecklistCapExtension,
  replaceChecklistCapContinuationDelivery,
  requestChecklistCapExtension,
  type ChecklistCapExtensionInput,
  normalizeRootErrorSignature,
  reachedChecklistCapExtensionLimit,
  readFullTeamScratchpad,
  readTeamCandidateIndex,
  readTeamChecklist,
  readTeamCompletionReceiptPatch,
  readTeamDelegatedTaskBudgetHistory,
  readTeamDelegatedTaskContext,
  readTeamFileCheckpoint,
  readTeamScratchpadNotes,
  reassignChecklistItem,
  recordTeamCompletionReceipt,
  sealTeamWorktreeReceipt,
  recordTeamDelegatedTaskContext,
  releaseChecklistItemClaim,
  releaseTeamReservationsByOwner,
  removeUncommittedTeamDelegatedTaskIntent,
  requiresWorktreeReceiptPatch,
  resolveTeamThreadId,
  type TeamDelegatedTaskContext,
  type TeamScratchpadChecklistItem,
  type TeamScratchpadScope,
  settleTeamDelegatedTask,
  teamScratchpadScope,
  transferTeamReservationsByOwner,
  verifyTeamCompletionReceiptPatch,
  withTeamDelegatedTaskRegistration,
} from "../teamScratchpadStore.ts";
import { findOutOfScopeChangedFiles } from "../review/forbiddenDiffPatterns.ts";
import { assertTargetWithinLimits, isLiveCallerShell, threadNotFound } from "./threadAccess.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";

const FULL_HEX_SHA_RE = /^[0-9a-f]{40}$/i;
const REVIEWER_HANDOFF_DIFF_MAX_BYTES = 10_240;
const INDEPENDENT_REVIEWER_THREAD_READ_DENIED =
  "Independent Reviewer threads cannot read sibling or Coder threads via ec_thread_read (zero-chat-context isolation policy). Use ec_checklist, ec_diff, and ec_verify instead.";

function isFullHexSha(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && FULL_HEX_SHA_RE.test(value.trim());
}

function formatReviewerDiffTruncationHint(
  totalBytes: number,
  limitBytes: number,
  ecDiffCall: string,
  label: "diff" | "handoff",
): string {
  return `[... ${label} truncated from ${totalBytes} to ${limitBytes} UTF-8 bytes; call ${ecDiffCall} for full diff ...]`;
}

function truncateReviewerDiffUtf8(diffText: string, maxBytes: number, ecDiffCall: string): string {
  const bytes = Buffer.from(diffText, "utf8");
  if (bytes.length <= maxBytes) return diffText;
  const marker = `\n${formatReviewerDiffTruncationHint(bytes.length, maxBytes, ecDiffCall, "diff")}`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
  }
  const bodyBudget = maxBytes - markerBytes;
  const lastNewline = bytes.lastIndexOf(10, bodyBudget);
  const prefix =
    lastNewline > 0
      ? bytes.subarray(0, lastNewline).toString("utf8").replace(/\r$/, "")
      : new TextDecoder().decode(bytes.subarray(0, bodyBudget), { stream: true });
  return `${prefix}${marker}`;
}

function normalizeDelegatedOwnerRole(
  role: string | undefined,
  prompt?: string | undefined,
  title?: string | undefined,
): string | undefined {
  const specialist = resolveSpecialistRoleId(role, prompt, title);
  switch (role) {
    case "implementation":
      return specialist !== undefined && specialist !== "implementer" ? specialist : "coder";
    case "design":
      return "designer";
    case "review":
      return specialist === "security-reviewer" ? "security-reviewer" : "reviewer";
    case "research":
      return specialist ?? "researcher";
    case "test":
      return specialist ?? "test-engineer";
    default: {
      if (specialist !== undefined && (role === undefined || role === "general")) {
        return specialist;
      }
      const trimmed = role?.trim();
      return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
    }
  }
}

function normalizeTokenBudgetRoleKey(
  role: string | undefined,
): Exclude<SubagentTokenBudgetRoleKey, "default"> | undefined {
  switch (normalizeDelegatedOwnerRole(role)?.toLowerCase()) {
    case "inspector":
    case "researcher":
    case "research":
      return "inspector";
    case "planner":
    case "architect":
      return "planner";
    case "coder":
    case "implementer":
    case "debugger":
    case "test-engineer":
    case "performance-specialist":
    case "integration-specialist":
      return "coder";
    case "designer":
      return "designer";
    case "reviewer":
    case "security-reviewer":
      return "reviewer";
    default:
      return undefined;
  }
}

function validateAndNormalizeTokenBudget(
  budget: SubagentTokenBudget | undefined,
): Effect.Effect<SubagentTokenBudget | undefined, OrchestratorMcpFailure> {
  if (budget === undefined) return Effect.undefined;
  if (budget.soft !== undefined && (!Number.isInteger(budget.soft) || budget.soft <= 0)) {
    return Effect.fail(failure("invalid_request", "tokenBudget.soft must be a positive integer."));
  }
  if (budget.hard !== undefined && (!Number.isInteger(budget.hard) || budget.hard <= 0)) {
    return Effect.fail(failure("invalid_request", "tokenBudget.hard must be a positive integer."));
  }
  if (budget.soft !== undefined && budget.hard !== undefined && budget.soft >= budget.hard) {
    return Effect.fail(
      failure("invalid_request", "tokenBudget.soft must be less than tokenBudget.hard."),
    );
  }
  if (budget.soft === undefined && budget.hard === undefined) {
    return Effect.undefined;
  }
  return Effect.succeed({
    ...(budget.soft === undefined ? {} : { soft: budget.soft }),
    ...(budget.hard === undefined ? {} : { hard: budget.hard }),
  });
}

function resolveRoleTokenBudget(
  settings: ServerSettingsData | undefined,
  role: string | undefined,
  options?: {
    readonly projectId?: ProjectId | undefined;
    readonly prompt?: string | undefined;
    readonly title?: string | undefined;
    readonly tier?: OrchestratorMcpTaskTier | undefined;
  },
): SubagentTokenBudget | undefined {
  const budgets = settings?.subagentTokenBudgets;
  const roleKey = normalizeTokenBudgetRoleKey(role);
  const explicitCandidate =
    budgets !== undefined
      ? ((roleKey !== undefined ? budgets[roleKey] : undefined) ?? budgets.default)
      : undefined;
  const explicitBudget =
    explicitCandidate !== undefined &&
    (explicitCandidate.soft !== undefined || explicitCandidate.hard !== undefined)
      ? explicitCandidate
      : undefined;
  if (explicitBudget !== undefined) {
    return explicitBudget;
  }
  if (settings === undefined) return undefined;
  const resolvedProject =
    options?.projectId !== undefined
      ? resolveProjectSettings(settings, options.projectId)
      : undefined;
  const projectUsageSaverOverride = resolvedProject?.overrides.usageSaver;
  const usageSaver =
    projectUsageSaverOverride ??
    resolvedProject?.settings.usageSaver ??
    settings.usageSaver ??
    settings.adaptiveExecution?.usageSaver;
  if (usageSaver === undefined) return undefined;
  // Derive Usage Saver subagent budgets when explicitly configured away from default
  // or when custom budgets / efficiency-first / maximum-verification presets are active.
  if (
    usageSaver.mode === DEFAULT_USAGE_SAVER_SETTINGS.mode &&
    usageSaver.customBudget === undefined &&
    projectUsageSaverOverride === undefined
  ) {
    return undefined;
  }
  const derived = resolveEffectiveSubagentBudget({
    usageSaver,
    isVerificationRole: isVerificationRole(role, options?.prompt, options?.title),
  }).tokenBudget;
  if (
    derived !== undefined &&
    (usageSaver.mode === "quality-first" || usageSaver.mode === "maximum-verification")
  ) {
    const baseline = defaultDelegatedTokenBudget({ role, tier: options?.tier });
    if (baseline !== undefined) {
      return {
        ...(derived.soft !== undefined ? { soft: Math.max(derived.soft, baseline.soft) } : {}),
        ...(derived.hard !== undefined ? { hard: Math.max(derived.hard, baseline.hard) } : {}),
      };
    }
  }
  return derived;
}

const RECOVERY_CONTEXT_MAX_BYTES = 16_384;
const RECOVERY_GIT_STATUS_MAX_BYTES = 3_072;
const RECOVERY_GIT_DIFF_MAX_BYTES = 3_072;
const RECOVERY_PRIOR_SUMMARY_MAX_BYTES = 4_096;
const RECOVERY_PRIOR_HANDOFFS_MAX_BYTES = 3_072;
const RECOVERY_SCRATCHPAD_TAIL_MAX_BYTES = 4_096;
// One shared byte budget for the Turn-1 context blocks (recovery, workspace,
// handoff) so a resumed task cannot stack all three at their individual caps.
const TURN1_CONTEXT_BLOCKS_MAX_BYTES = 32_768;

function truncateRecoveryUtf8(text: string, maxBytes: number, label: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const marker = `\n[... ${label} truncated from ${bytes.length} to ${maxBytes} UTF-8 bytes ...]`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return new TextDecoder().decode(bytes.subarray(0, Math.max(0, maxBytes)), { stream: true });
  }
  const bodyBudget = maxBytes - markerBytes;
  const lastNewline = bytes.lastIndexOf(10, bodyBudget);
  const prefix =
    lastNewline > 0
      ? bytes.subarray(0, lastNewline).toString("utf8").replace(/\r$/, "")
      : new TextDecoder().decode(bytes.subarray(0, bodyBudget), { stream: true });
  return `${prefix}${marker}`;
}

function formatRecoveryContext(body: string): string {
  const wrapperOverhead = Buffer.byteLength(
    `<recovery_context chars="${RECOVERY_CONTEXT_MAX_BYTES}">\n\n</recovery_context>`,
    "utf8",
  );
  const boundedBody = truncateRecoveryUtf8(
    body,
    Math.max(0, RECOVERY_CONTEXT_MAX_BYTES - wrapperOverhead),
    "recovery_context",
  );
  return `<recovery_context chars="${boundedBody.length}">\n${boundedBody}\n</recovery_context>`;
}

const PREINJECTED_WORKSPACE_CLOSE_TAG = "\n</preinjected_workspace_context>";

function truncatePreinjectedWorkspaceContext(block: string, maxBytes: number): string | undefined {
  if (maxBytes <= 0 || block.length === 0) return undefined;
  if (Buffer.byteLength(block, "utf8") <= maxBytes) return block;
  const { hostEnvironment, rest } = splitLeadingHostEnvironment(block);
  if (hostEnvironment !== undefined) {
    const hostBytes = Buffer.byteLength(`${hostEnvironment}\n\n`, "utf8");
    if (Buffer.byteLength(hostEnvironment, "utf8") > maxBytes) return undefined;
    const boundedRest = truncatePreinjectedWorkspaceContext(rest, maxBytes - hostBytes);
    return boundedRest === undefined ? hostEnvironment : `${hostEnvironment}\n\n${boundedRest}`;
  }
  if (
    !block.startsWith("<preinjected_workspace_context") ||
    !block.endsWith(PREINJECTED_WORKSPACE_CLOSE_TAG)
  ) {
    return undefined;
  }
  const openTagEnd = block.indexOf(">");
  if (openTagEnd === -1) return undefined;
  const header = `${block.slice(0, openTagEnd + 1)}\n`;
  const body = block
    .slice(openTagEnd + 1, -PREINJECTED_WORKSPACE_CLOSE_TAG.length)
    .replace(/^\r?\n/, "");
  const overhead =
    Buffer.byteLength(header, "utf8") + Buffer.byteLength(PREINJECTED_WORKSPACE_CLOSE_TAG, "utf8");
  const bodyBudget = maxBytes - overhead;
  if (bodyBudget <= 0) return undefined;
  const boundedBody = truncateRecoveryUtf8(body, bodyBudget, "workspace context");
  if (boundedBody.length === 0) return undefined;
  return `${header}${boundedBody}${PREINJECTED_WORKSPACE_CLOSE_TAG}`;
}

export function boundTurn1ContextBlocks(input: {
  readonly recoveryContext?: string | undefined;
  readonly preinjectedRootContext?: string | undefined;
  readonly handoffContext?: string | undefined;
  readonly maxBytes?: number;
  readonly selectedSimMemorySpans?: PreinjectedRootContextSelection["selectedSimMemorySpans"];
}): {
  readonly formattedRecoveryContext: string | undefined;
  readonly preinjectedRootContext: string | undefined;
  readonly handoffContext: string | undefined;
  readonly selectedSimMemory: ReadonlyArray<SimMemoryInjectedRef>;
} {
  let remaining = Math.max(0, input.maxBytes ?? TURN1_CONTEXT_BLOCKS_MAX_BYTES);
  let formattedRecoveryContext: string | undefined;
  if (input.recoveryContext !== undefined && input.recoveryContext.length > 0 && remaining > 0) {
    const formatted = formatRecoveryContext(input.recoveryContext);
    if (Buffer.byteLength(formatted, "utf8") <= remaining) {
      formattedRecoveryContext = formatted;
      remaining = Math.max(0, remaining - Buffer.byteLength(formatted, "utf8"));
    } else {
      const wrapperOverhead = Buffer.byteLength(
        `<recovery_context chars="${remaining}">\n\n</recovery_context>`,
        "utf8",
      );
      const bodyBudget = Math.max(0, remaining - wrapperOverhead);
      if (bodyBudget > 0) {
        const boundedBody = truncateRecoveryUtf8(
          input.recoveryContext,
          bodyBudget,
          "recovery_context",
        );
        if (boundedBody.length > 0) {
          formattedRecoveryContext = `<recovery_context chars="${boundedBody.length}">\n${boundedBody}\n</recovery_context>`;
          remaining = Math.max(0, remaining - Buffer.byteLength(formattedRecoveryContext, "utf8"));
        }
      }
    }
  }

  let preinjectedRootContext: string | undefined;
  if (
    input.preinjectedRootContext !== undefined &&
    input.preinjectedRootContext.length > 0 &&
    remaining > 0
  ) {
    const bounded = truncatePreinjectedWorkspaceContext(input.preinjectedRootContext, remaining);
    if (bounded !== undefined && bounded.length > 0) {
      preinjectedRootContext = bounded;
      remaining = Math.max(0, remaining - Buffer.byteLength(bounded, "utf8"));
    }
  }

  let handoffContext: string | undefined;
  if (input.handoffContext !== undefined && input.handoffContext.length > 0 && remaining > 0) {
    const bounded = truncateRecoveryUtf8(input.handoffContext, remaining, "handoff context");
    if (bounded.length > 0) {
      handoffContext = bounded;
      remaining = Math.max(0, remaining - Buffer.byteLength(bounded, "utf8"));
    }
  }

  return {
    formattedRecoveryContext,
    preinjectedRootContext,
    handoffContext,
    selectedSimMemory: filterSelectedSimMemoryForBoundedContext(
      input.preinjectedRootContext ?? "",
      preinjectedRootContext,
      input.selectedSimMemorySpans,
    ),
  };
}

function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  // stream: true drops a trailing partial sequence, so no code point is split.
  return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
}

function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return maxBytes <= 3 ? utf8Prefix(text, maxBytes) : `${utf8Prefix(text, maxBytes - 3)}...`;
}

const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();

const HANDOFF_POINTER_MAX_BYTES = 600;

// A scratchpad-recorded handoff collapses to a pointer. Lines are allocated in
// priority order (identity, lookup hint, files, entry, excerpt) and each is
// clipped to the bytes left, so the joined pointer never exceeds maxBytes.
export function formatHandoffPointer(input: {
  readonly taskId: string;
  readonly entryId?: string | undefined;
  readonly status: string;
  readonly heading: string;
  readonly author: string;
  readonly files: ReadonlyArray<string>;
  readonly summary: string;
  readonly maxBytes?: number;
}): string {
  const author = clipUtf8(singleLine(input.author) || "teammate", 48);
  let remaining = (input.maxBytes ?? HANDOFF_POINTER_MAX_BYTES) + 1;
  const take = (line: string, cap: number) => {
    const room = Math.min(cap, remaining - 1);
    if (room < 8) return undefined;
    const clipped = clipUtf8(line, room);
    if (clipped.length === 0) return undefined;
    remaining -= Buffer.byteLength(clipped, "utf8") + 1;
    return clipped;
  };
  const formatFiles = (budget: number) => {
    const prefix = "- files: ";
    let line = prefix;
    let shown = 0;
    for (const file of input.files) {
      const entry = `${shown === 0 ? "" : ", "}${clipUtf8(singleLine(file), 120)}`;
      const suffix =
        shown + 1 < input.files.length ? ` (+${input.files.length - shown - 1} more)` : "";
      if (Buffer.byteLength(line + entry + suffix, "utf8") > budget) break;
      line += entry;
      shown += 1;
    }
    if (shown === 0) return `${prefix}${input.files.length} changed`;
    return shown < input.files.length ? `${line} (+${input.files.length - shown} more)` : line;
  };

  const header = take(
    `Task ${singleLine(input.taskId)} (${singleLine(input.status)}) recorded its full summary in the team scratchpad.`,
    200,
  );
  const lookup = input.entryId
    ? `id: ${JSON.stringify(input.entryId)}`
    : `author: ${JSON.stringify(author)}, tail: 5`;
  const hint = take(`- read: ec_scratchpad(action: "read", ${lookup})`, 160);
  const files =
    input.files.length === 0 ? undefined : take(formatFiles(Math.min(160, remaining - 1)), 160);
  const entry = take(`- entry: ### [${author}] ${singleLine(input.heading)}`, 160);
  const excerpt =
    remaining - 1 >= 32
      ? take(`- excerpt: ${singleLine(input.summary)}`, remaining - 1)
      : undefined;
  return [header, entry, files, hint, excerpt]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

const CHECKPOINT_HANDOFF_PREFIX_RE =
  /^Requested model [^\n]+; the provider reported running [^\n]+\.\n\n/;

export function parseCheckpointHandoffId(summary: string): string | undefined {
  const stripped = summary
    .replace(CHECKPOINT_HANDOFF_PREFIX_RE, "")
    .replace(/^\uFEFF/, "")
    .trimStart();
  const nl = stripped.indexOf("\n");
  const firstLine = (nl === -1 ? stripped : stripped.slice(0, nl)).trim();
  const match = /^Checkpoint:\s*([A-Za-z0-9_.:-]+)\s*$/i.exec(firstLine);
  return match?.[1];
}

function parseCheckpointNoteFields(note: string):
  | {
      readonly finding: string;
      readonly evidence: string;
      readonly next: string;
    }
  | undefined {
  let finding: string | undefined;
  let evidence: string | undefined;
  let next: string | undefined;
  for (const rawLine of note.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const findingMatch = /^(?:[-*]\s+)?Finding:\s*(.+)$/i.exec(line);
    if (findingMatch) {
      if (finding !== undefined) return undefined;
      finding = singleLine(findingMatch[1]!);
      continue;
    }
    const evidenceMatch = /^(?:[-*]\s+)?Evidence:\s*(.+)$/i.exec(line);
    if (evidenceMatch) {
      if (evidence !== undefined) return undefined;
      evidence = singleLine(evidenceMatch[1]!);
      continue;
    }
    const nextMatch = /^(?:[-*]\s+)?Next:\s*(.+)$/i.exec(line);
    if (nextMatch) {
      if (next !== undefined) return undefined;
      next = singleLine(nextMatch[1]!);
      continue;
    }
  }
  if (!finding || !evidence || !next) return undefined;
  return { finding, evidence, next };
}

function shortReceiptRevision(headSha: string | null | undefined): string | undefined {
  const trimmed = headSha?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 12);
}

export function formatCheckpointHandoff(input: {
  readonly status: string;
  readonly entryId: string;
  readonly checkpoint?: { readonly path: string; readonly note: string } | undefined;
  readonly receiptStatus?: CompletionReceiptSummary["status"] | undefined;
  readonly shortRevision?: string | undefined;
  readonly maxBytes?: number;
}): string {
  const maxBytes = Math.max(0, input.maxBytes ?? HANDOFF_POINTER_MAX_BYTES);
  const entryId = singleLine(input.entryId);
  const status = singleLine(input.status);
  const receiptLine =
    input.receiptStatus !== undefined
      ? `- receipt: ${singleLine(input.receiptStatus)}${
          input.shortRevision ? ` (${singleLine(input.shortRevision)})` : ""
        }`
      : undefined;

  if (input.checkpoint !== undefined) {
    const fields = parseCheckpointNoteFields(input.checkpoint.note);
    if (fields !== undefined) {
      const verifiedLines = [
        `Checkpoint (${status}): ec_scratchpad(action: "read", id: ${JSON.stringify(entryId)})`,
        `- source: ${singleLine(input.checkpoint.path)}`,
        ...(receiptLine === undefined ? [] : [receiptLine]),
        `- reported finding: ${fields.finding}`,
        `- reported evidence: ${fields.evidence}`,
        `- reported next: ${fields.next}`,
      ];
      const candidate = verifiedLines.join("\n");
      if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
        return candidate;
      }
    }
  }

  let remaining = maxBytes + 1;
  const take = (line: string, cap: number) => {
    const room = Math.min(cap, remaining - 1);
    if (room < 8) return undefined;
    const clipped = clipUtf8(line, room);
    if (clipped.length === 0) return undefined;
    remaining -= Buffer.byteLength(clipped, "utf8") + 1;
    return clipped;
  };
  const readHint = take(
    `- read: ec_scratchpad(action: "read", id: ${JSON.stringify(entryId)})`,
    140,
  );
  const reservedReceipt = receiptLine !== undefined ? take(receiptLine, 80) : undefined;
  const header = take(
    `Checkpoint ${entryId} (${status}): unverified here; recheck source before relying on it.`,
    220,
  );
  return [header, readHint, reservedReceipt]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

const TASK_STATUS_BLOCKER_LINE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Blocker(?:\*\*)?:[^\r\n]+/im;

function compactTaskStatusSummary(summary: string | null): string | null {
  if (summary === null || Buffer.byteLength(summary, "utf8") <= 640) return summary;
  const bytes = Buffer.from(summary, "utf8");
  const blocker = TASK_STATUS_BLOCKER_LINE.exec(summary)?.[0].trim();
  let start = bytes.length - (blocker === undefined ? 384 : 224);
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  const head = utf8Prefix(summary, 192).trimEnd();
  const tail = bytes.toString("utf8", start).trimStart();
  const excerpt = [
    head,
    "[Excerpt. For more, call task_status with includeFullTranscript: true.]",
    ...(blocker === undefined || head.includes(blocker) || tail.includes(blocker)
      ? []
      : [clipUtf8(blocker, 160)]),
    tail,
  ].join("\n");
  const verdict = parseReviewVerdict(summary);
  return verdict !== "unknown" && parseReviewVerdict(excerpt) !== verdict
    ? "Verdict: " + verdict.toUpperCase() + "\n" + excerpt
    : excerpt;
}

// Bound the final JSON and keep the latest distinct report ahead of older transcript text.
export function capTaskStatusForInline(
  result: OrchestratorMcpDelegateTaskResult,
  capBytes: number,
  summaryRunId = result.childRunId,
): OrchestratorMcpDelegateTaskResult | undefined {
  const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const fits = (value: OrchestratorMcpDelegateTaskResult) => jsonBytes(value) <= capBytes;
  if (fits(result)) return result;

  const original = result.summary;
  const latest = result.latestTerminalSummary === original ? null : result.latestTerminalSummary;
  const where =
    result.childThreadId === null
      ? (result.link ?? "the child thread")
      : "childThreadId " + result.childThreadId;
  const hint = (runId: RunId | null, transferId: ContextTransferId | null) =>
    "[task_status truncated to the " +
    capBytes +
    "-byte inline budget. Read the full output" +
    (runId === null ? "" : " for run " + runId) +
    " with ec_thread_read on " +
    where +
    (transferId === null ? "" : " or resultContextTransferId " + transferId) +
    ".]";
  const originalHint = hint(summaryRunId, result.resultContextTransferId);
  const latestHint = hint(result.latestTerminalRunId, result.latestTerminalResultContextTransferId);
  const smaller = (body: string | null, pointer: string) =>
    body === null || jsonBytes(body) <= jsonBytes(pointer) ? body : pointer;

  let envelope = result;
  let receiptNote = "";
  const withReports = (summary: string | null, latestTerminalSummary: string | null) => ({
    ...envelope,
    summary: receiptNote === "" ? summary : [summary, receiptNote].filter(Boolean).join("\n"),
    latestTerminalSummary,
  });
  const reservedOriginal = smaller(original, originalHint);
  const reservedLatest = smaller(latest, latestHint);
  const receipt = result.receipt;
  if (
    receipt != null &&
    (receipt.files.length > 0 || receipt.checks.length > 0) &&
    !fits(withReports(reservedOriginal, latest))
  ) {
    envelope = { ...result, receipt: { ...receipt, files: [], checks: [] } };
    receiptNote =
      "[Receipt files and checks omitted from inline output. The durable receipt is unchanged. " +
      "Use ec_diff with receiptId for the saved patch, if available.]";
  }
  if (!fits(withReports(reservedOriginal, reservedLatest))) return undefined;

  const reports = [
    { field: "latestTerminalSummary", body: latest, reserved: reservedLatest, pointer: latestHint },
    { field: "summary", body: original, reserved: reservedOriginal, pointer: originalHint },
  ].flatMap(({ field, body, reserved, pointer }) => {
    if (body === null || body === reserved) return [];
    const verdict = parseReviewVerdict(body);
    return [
      {
        field: field === "summary" ? ("summary" as const) : ("latestTerminalSummary" as const),
        body,
        pointer,
        verdict: verdict === "unknown" ? "" : "Verdict: " + verdict.toUpperCase(),
        blocker: TASK_STATUS_BLOCKER_LINE.exec(body)?.[0].trim() ?? "",
        keyLines: [] as string[],
      },
    ];
  });
  const excerpts = { summary: reservedOriginal, latestTerminalSummary: reservedLatest };
  for (const report of reports) {
    const { field, verdict, pointer, keyLines } = report;
    if (verdict !== "" && fits(withReportsFor(field, [verdict, pointer].join("\n")))) {
      keyLines.push(verdict);
      excerpts[field] = [verdict, pointer].join("\n");
    }
  }
  for (const { field, blocker, pointer, keyLines } of reports) {
    const prefix = fittingPrefix(blocker, (value) =>
      fits(withReportsFor(field, [...keyLines, value, pointer].join("\n"))),
    );
    if (prefix !== "") {
      keyLines.push(prefix);
      excerpts[field] = [...keyLines, pointer].join("\n");
    }
  }
  for (const { field, body, pointer, blocker, verdict, keyLines } of reports) {
    if (fits(withReportsFor(field, body))) {
      excerpts[field] = body;
      continue;
    }
    const prose = body
      .split(/\r?\n/)
      .filter((line) => line.trim() !== blocker && line.trim() !== verdict)
      .join("\n");
    const prefix = fittingPrefix(prose, (value) =>
      fits(withReportsFor(field, [...keyLines, value, pointer].join("\n"))),
    );
    if (prefix !== "") excerpts[field] = [...keyLines, prefix, pointer].join("\n");
  }
  return withReports(excerpts.summary, excerpts.latestTerminalSummary);

  function withReportsFor(field: keyof typeof excerpts, candidate: string) {
    const next = { ...excerpts, [field]: candidate };
    return withReports(next.summary, next.latestTerminalSummary);
  }

  function fittingPrefix(value: string, accepts: (prefix: string) => boolean) {
    return utf8Prefix(
      value,
      longestFitting(1, Buffer.byteLength(value, "utf8"), (n) => accepts(utf8Prefix(value, n))),
    );
  }
}

function normalizeReceiptFileEntry(workspaceRoot: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;
  const relative = toWorkspaceRelativePosixPath(workspaceRoot, trimmed);
  if (relative !== undefined) {
    return relative.length > 0 && !isDelegatedReceiptExempt(relative) ? relative : null;
  }
  const cleaned = trimmed.replaceAll("\\", "/");
  return cleaned.length > 0 && !isDelegatedReceiptExempt(cleaned) ? cleaned : null;
}

function parseGitNumstatOutput(
  stdout: string,
  workspaceRoot: string,
): {
  readonly files: Map<string, { additions: number; deletions: number }>;
} {
  const files = new Map<string, { additions: number; deletions: number }>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length === 0) continue;
    const firstTab = rawLine.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = rawLine.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const rawAdded = rawLine.slice(0, firstTab).trim();
    const rawDeleted = rawLine.slice(firstTab + 1, secondTab).trim();
    const rawPath = rawLine.slice(secondTab + 1);
    const normalized = normalizeReceiptFileEntry(workspaceRoot, rawPath);
    if (normalized === null) continue;
    const added = /^\d+$/.test(rawAdded) ? Number(rawAdded) : 0;
    const deleted = /^\d+$/.test(rawDeleted) ? Number(rawDeleted) : 0;
    const prev = files.get(normalized);
    files.set(normalized, {
      additions: (prev?.additions ?? 0) + added,
      deletions: (prev?.deletions ?? 0) + deleted,
    });
  }
  return { files };
}

function extractFallbackFilesFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  workspaceRoot: string,
): {
  readonly files: ReadonlyArray<string>;
  readonly additions: number;
  readonly deletions: number;
} {
  const seen = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const item of turnItems) {
    if (item.type === "file_change") {
      const normalized = normalizeReceiptFileEntry(workspaceRoot, item.fileName);
      if (normalized !== null) seen.add(normalized);
      for (const change of item.changes ?? []) {
        const changePath = normalizeReceiptFileEntry(workspaceRoot, change.path);
        if (changePath !== null) seen.add(changePath);
      }
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
      continue;
    }
    if (
      item.type === "dynamic_tool" &&
      item.status === "completed" &&
      item.toolName !== null &&
      (item.toolName === "ec_ws_replace" || item.toolName.endsWith("__ec_ws_replace")) &&
      typeof item.input === "object" &&
      item.input !== null
    ) {
      const rawPath = (item.input as { readonly path?: unknown }).path;
      if (typeof rawPath === "string") {
        const normalized = normalizeReceiptFileEntry(workspaceRoot, rawPath);
        if (normalized !== null) seen.add(normalized);
      }
    }
  }
  return {
    files: [...seen].toSorted(),
    additions,
    deletions,
  };
}

function classifyVerificationCommandSource(
  command: string,
  checklistVerifyCmd?: string,
): CompletionReceiptCheckSource | null {
  const trimmed = command.trim();
  if (trimmed.length === 0) return null;
  if (/\bcargo\s+(?:check|test|clippy|build)\b/i.test(trimmed)) return "cargo";
  if (/\b(?:tsc|tsgo|effect-tsgo|typecheck|vue-tsc|svelte-check)\b/i.test(trimmed)) {
    return "typecheck";
  }
  if (
    /\b(?:oxlint|eslint|biome\s+(?:check|lint)|knip(?::\S+)?|(?:vp(?:\.cmd)?|pnpm|npm|yarn|bun)\s+(?:run\s+)?lint(?::\S+)?)\b/i.test(
      trimmed,
    )
  ) {
    return "lint";
  }
  if (
    /\b(?:vitest|jest|pytest|go\s+test|node\s+--test|(?:vp(?:\.cmd)?|pnpm|npm|yarn|bun)\s+(?:run\s+)?test(?::\S+)?)\b/i.test(
      trimmed,
    )
  ) {
    return "test";
  }
  const verifyTarget = checklistVerifyCmd?.trim();
  if (verifyTarget !== undefined && verifyTarget.length > 0 && trimmed.includes(verifyTarget)) {
    return "verify_cmd";
  }
  if (
    /\b(?:check:changed|(?:vp(?:\.cmd)?|pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:verify|check)(?::\S+)?)\b/i.test(
      trimmed,
    )
  ) {
    return "verify_cmd";
  }
  return null;
}

function parseCheckCounts(
  source: CompletionReceiptCheckSource,
  output: string,
  workspaceRoot: string,
  scopedFiles: ReadonlyArray<string>,
  exitCode: number,
): { readonly errorCount: number; readonly warningCount: number } {
  const runParse = (files: ReadonlyArray<string> | undefined) => {
    const input = { output, workspaceRoot, ...(files === undefined ? {} : { scopedFiles: files }) };
    switch (source) {
      case "typecheck":
        return parseTypeScriptVerifyDiagnostics(input);
      case "lint":
        return parseOxlintVerifyDiagnostics(input);
      case "test":
        return parseVitestVerifyDiagnostics(input);
      case "cargo":
        return parseCargoVerifyDiagnostics(input);
      case "verify_cmd": {
        const ts = parseTypeScriptVerifyDiagnostics(input);
        const lint = parseOxlintVerifyDiagnostics(input);
        const test = parseVitestVerifyDiagnostics(input);
        const cargo = parseCargoVerifyDiagnostics(input);
        return {
          errorCount: ts.errorCount + lint.errorCount + test.errorCount + cargo.errorCount,
          warningCount:
            ts.warningCount + lint.warningCount + test.warningCount + cargo.warningCount,
        };
      }
    }
  };
  const scoped = runParse(scopedFiles.length > 0 ? scopedFiles : undefined);
  const effective =
    exitCode !== 0 && scoped.errorCount === 0 && scopedFiles.length > 0
      ? runParse(undefined)
      : scoped;
  return {
    errorCount: exitCode !== 0 && effective.errorCount === 0 ? 1 : effective.errorCount,
    warningCount: effective.warningCount,
  };
}

const FILE_EDIT_TOOL_NAMES = [
  "ec_ws_replace",
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
] as const;

function isReadOnlyOrReviewHandoff(input: {
  readonly ownerRole?: string | null | undefined;
  readonly prompt?: string | null | undefined;
  readonly title?: string | null | undefined;
}): boolean {
  return (
    isReviewOrAuditDelegation({
      ownerRole: input.ownerRole,
      task: input.prompt,
      title: input.title,
    }) ||
    isReviewRoundRole(input.ownerRole, input.prompt, input.title) ||
    isReadOnlyDelegatedRole(input.ownerRole, input.prompt, input.title)
  );
}

function resolveUniqueChecklistItemId(ids: ReadonlyArray<string | undefined>): string | undefined {
  let resolved: string | undefined;
  for (const raw of ids) {
    const trimmed = raw?.trim();
    if (trimmed === undefined || trimmed.length === 0) continue;
    if (resolved === undefined) {
      resolved = trimmed;
    } else if (resolved !== trimmed) {
      return undefined;
    }
  }
  return resolved;
}

function isFileEditTurnItem(item: OrchestrationV2TurnItem): boolean {
  if (item.type === "file_change") {
    return item.status !== "failed" && item.status !== "cancelled" && item.status !== "interrupted";
  }
  if (item.type !== "dynamic_tool" || item.status !== "completed" || item.toolName === null) {
    return false;
  }
  const normalized = item.toolName.trim().toLowerCase();
  const tail = normalized.split(/__|[:/.]/).at(-1) ?? normalized;
  return FILE_EDIT_TOOL_NAMES.some((name) => tail === name || tail.endsWith(`_${name}`));
}

function extractChecksFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  workspaceRoot: string,
  scopedFiles: ReadonlyArray<string>,
  checklistVerifyCmd?: string,
): {
  readonly checks: ReadonlyArray<CompletionReceiptCheck>;
  readonly recorded: ReadonlyArray<{
    readonly check: CompletionReceiptCheck;
    readonly editEpoch: number;
  }>;
  readonly finalEditEpoch: number;
} {
  const recorded: Array<{
    readonly check: CompletionReceiptCheck;
    readonly editEpoch: number;
    readonly normalizedCommand: string;
  }> = [];
  let editEpoch = 0;
  for (const item of turnItems) {
    if (isFileEditTurnItem(item)) {
      editEpoch += 1;
      continue;
    }
    if (item.type !== "command_execution" || item.monitor === true) continue;
    if (
      item.status === "idle" ||
      item.status === "pending" ||
      item.status === "running" ||
      item.status === "waiting"
    ) {
      continue;
    }
    const source = classifyVerificationCommandSource(item.input, checklistVerifyCmd);
    if (source === null) continue;
    const exitCode =
      typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
        ? Math.trunc(item.exitCode)
        : item.status !== "completed" || item.outputIndicatesFailure === true
          ? 1
          : 0;
    const durationMs =
      item.startedAt !== null && item.completedAt !== null
        ? Math.max(
            0,
            DateTime.toEpochMillis(item.completedAt) - DateTime.toEpochMillis(item.startedAt),
          )
        : undefined;
    const { errorCount, warningCount } = parseCheckCounts(
      source,
      item.output ?? "",
      workspaceRoot,
      scopedFiles,
      exitCode,
    );
    const summaryCommand = item.input.trim().replace(/\s+/g, " ").slice(0, 240);
    recorded.push({
      check: {
        source,
        exitCode,
        editEpoch,
        ...(durationMs !== undefined ? { durationMs } : {}),
        errorCount,
        warningCount,
        ...(summaryCommand.length > 0 ? { summary: summaryCommand } : {}),
      },
      editEpoch,
      normalizedCommand: summaryCommand.toLowerCase(),
    });
  }
  const filtered = recorded.filter((entry, index) => {
    for (let later = index + 1; later < recorded.length; later += 1) {
      const candidate = recorded[later]!;
      if (
        entry.normalizedCommand.length > 0 &&
        candidate.normalizedCommand === entry.normalizedCommand
      ) {
        return false;
      }
      if (candidate.check.source === entry.check.source && candidate.editEpoch > entry.editEpoch) {
        return false;
      }
    }
    return true;
  });
  return {
    checks: filtered.map((entry) => entry.check),
    recorded: recorded.map((entry) => ({
      check: entry.check,
      editEpoch: entry.editEpoch,
    })),
    finalEditEpoch: editEpoch,
  };
}

const MIN_CONFIGURED_MAX_WAIT_TIMEOUT_MS = 1_000;

function resolveMaxWaitTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.ECCODE_MCP_MAX_WAIT_TIMEOUT_MS?.trim();
  if (raw === undefined || raw.length === 0 || !/^\d+$/.test(raw)) {
    return ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= MIN_CONFIGURED_MAX_WAIT_TIMEOUT_MS
    ? parsed
    : ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS;
}

const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 10;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_READ_RESULT_MAX_BYTES = 30_000;
const WAIT_DELIVERED_RESULT_NOTE =
  '[Result already returned by delegate_task (mode: "wait"). Use that summary directly instead of calling task_status.]';

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

// Retry accounting also accepts historical, content-only fingerprints. A grant requires
// two checkout-bound observations from the same environment and comparison commit.
type CheckReviewRetry = (
  itemId: string | undefined,
  fingerprint?: string,
) => Effect.Effect<void, OrchestratorMcpFailure>;

interface ReviewCheckoutSource {
  readonly itemId: string;
  readonly itemRoot?: string | undefined;
  readonly itemBase?: string | null | undefined;
  readonly environmentId: string;
  readonly handoffContext?: TeamDelegatedTaskContext | undefined;
}

const encodeReviewReceiptId = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const encodeReviewCheckout = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const verifiedReviewFingerprint =
  /^review-v5:([a-f0-9]{64}):([a-f0-9]{40}|[a-f0-9]{64}):([a-f0-9]{64}):[a-f0-9]{64}$/;
function reviewContentFingerprint(value: string | undefined) {
  if (value && verifiedReviewFingerprint.test(value)) return value.slice(0, value.lastIndexOf(":"));
  return value?.replace(/^review-v[34]:[a-f0-9]{64}:/, "review-v2:");
}

function advancingReview(attempts: ReadonlyArray<ReviewDelegationAttemptRecord>) {
  const rounds = attempts
    .filter((attempt) => attempt.outcome !== "active" && attempt.outcome !== "cancelled")
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const previous = rounds.at(-2);
  const latest = rounds.at(-1);
  const before = verifiedReviewFingerprint.exec(previous?.diffFingerprint ?? "");
  const after = verifiedReviewFingerprint.exec(latest?.diffFingerprint ?? "");
  return previous !== undefined &&
    latest !== undefined &&
    latest.outcome !== "crashed" &&
    previous.outcome === "completed_fail" &&
    previous.timestampMs < latest.timestampMs &&
    previous.timestampMs !== rounds.at(-3)?.timestampMs &&
    before !== null &&
    after !== null &&
    before[1] === after[1] &&
    before[2] === after[2] &&
    before[3] !== after[3] &&
    (latest.outcome === "completed_pass" ||
      (!!latest.failureDetail &&
        normalizeRootErrorSignature(latest.failureDetail) !==
          normalizeRootErrorSignature(previous.failureDetail ?? ""))) &&
    evaluateReviewDelegationRetryStreak(
      attempts.map((a) => ({ ...a, diffFingerprint: reviewContentFingerprint(a.diffFingerprint) })),
      {
        currentDiffFingerprint: reviewContentFingerprint(latest.diffFingerprint),
        enforcePassCap: false,
      },
    ).trippedReason === null
    ? ([previous, latest] as const)
    : undefined;
}

export interface OrchestratorMcpServiceShape {
  readonly decideChecklistCapExtension: (
    input: Parameters<typeof decideChecklistCapExtension>[0],
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly requestChecklistCapExtension: (
    scope: McpInvocationScope,
    input: ChecklistCapExtensionInput,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof requestChecklistCapExtension>>,
    OrchestratorMcpFailure
  >;
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
    access?: "live" | "pending-linked-admission",
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
    includeFullTranscript?: boolean,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("ec/mcp/OrchestratorMcpService") {}

const countActiveLeafInspectorChildren = (
  subagents: ReadonlyArray<{
    readonly origin: string;
    readonly childThreadId: string | null;
    readonly assignedRole?: OrchestrationV2Subagent["assignedRole"];
    readonly prompt: string;
    readonly status: string;
  }>,
) =>
  subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isLeafInspectorTask(task) &&
      task.status !== "completed" &&
      task.status !== "failed" &&
      task.status !== "cancelled" &&
      task.status !== "interrupted",
  ).length;

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function rejectReviewerWorktreeIsolation() {
  return failure(
    "invalid_request",
    'Independent Reviewer delegation inspects the target checkout directly and cannot use isolation "worktree". Omit isolation or use "shared".',
  );
}

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

function isVerifiedUnstartedPreReleaseFailure(
  child: {
    readonly runs: ReadonlyArray<
      Pick<OrchestrationV2Run, "status" | "startedAt" | "workspacePreparation">
    >;
  },
  extra: {
    readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
  options: { readonly requirePrepEvidence: boolean },
): boolean {
  if (!Array.isArray(extra.providerTurns) || !Array.isArray(extra.turnItems)) return false;
  if (extra.providerTurns.length > 0) return false;
  if (
    !child.runs.every(
      (run) => (run.status === "failed" || run.status === "cancelled") && run.startedAt === null,
    )
  ) {
    return false;
  }
  const hasPostPrepActivity = extra.turnItems.some(
    (item) =>
      item.type === "file_change" ||
      item.type === "dynamic_tool" ||
      (item.type === "command_execution" &&
        (item.input !== WORKSPACE_PREPARATION_INPUT || item.status === "completed")),
  );
  if (hasPostPrepActivity) return false;
  if (!options.requirePrepEvidence) return true;
  if (child.runs.length === 0) return false;
  const hasPrepError = extra.turnItems.some(
    (item) =>
      item.type === "error" &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  );
  return hasPrepError || child.runs.every((run) => run.workspacePreparation !== undefined);
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

// Without a reason, a Stop reads as the user's (see RunExecutionService.USER_STOP_REASON).
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scheduledTaskSummary(task: ScheduledTask, mayRun: boolean): OrchestratorMcpScheduledTask {
  return {
    scheduledTaskId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus: task.lastRunStatus,
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

/**
 * Large catalogs (OpenCode, Cursor, Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent", "muse", "grok"]);
const LISTED_MODEL_LIMIT = 8;

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const rank = new Map(input.preferences?.modelOrder.map((slug, index) => [slug, index]));
  const visible = input.provider.models
    .filter((model) => model.isCustom || !input.preferences?.hiddenModels.includes(model.slug))
    .toSorted((a, b) => (rank.get(a.slug) ?? rank.size) - (rank.get(b.slug) ?? rank.size));
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`.toLowerCase();
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.toLowerCase();
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every((term) => text.includes(term));
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

function capabilityModelOption(descriptor: ProviderOptionDescriptor): OrchestratorMcpModelOption {
  const defaultValue = getProviderOptionCurrentValue(descriptor);
  const distinctLabels =
    descriptor.type === "select" &&
    (descriptor.id === SESSION_MODE_OPTION_ID || descriptor.id === LEGACY_MODE_OPTION_ID)
      ? descriptor.options.filter(
          (choice) => choice.label.trim().toLowerCase() !== choice.id.trim().toLowerCase(),
        )
      : [];
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean" ? [false, true] : descriptor.options.map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
    ...(distinctLabels.length === 0
      ? {}
      : {
          valueLabels: Object.fromEntries(
            distinctLabels.map((choice) => [choice.id, choice.label]),
          ),
        }),
  };
}

function capabilityOptionDescriptors(
  options: ReadonlyArray<OrchestratorMcpModelOption> | undefined,
): ReadonlyArray<ProviderOptionDescriptor> | undefined {
  if (options === undefined || options.length === 0) return undefined;
  return options.map(({ id, values, valueLabels }) =>
    values.length === 2 && values.includes(false) && values.includes(true)
      ? { id, label: id, type: "boolean" }
      : {
          id,
          label: id,
          type: "select",
          options: values
            .filter((value): value is string => typeof value === "string")
            .map((value) => ({
              id: value,
              label:
                valueLabels !== undefined && Object.hasOwn(valueLabels, value)
                  ? valueLabels[value]!
                  : value,
            })),
        },
  );
}

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

const isAcpDriver = (driver: ServerProvider["driver"]): boolean =>
  driver === "acp" || driver === "acpRegistry";

const isAcpNativeDefaultSentinel = (
  provider: Pick<ServerProvider, "driver">,
  model: string,
): boolean =>
  isAcpDriver(provider.driver) &&
  (model === "default" ||
    model === "auto" ||
    (provider.driver === "acpRegistry" && model === "devin-default"));

const normalizeAcpRequestedModel = (provider: ServerProvider, model: string): string =>
  provider.driver === "acpRegistry" &&
  model === "devin-default" &&
  advertisedModel(provider, model) === undefined
    ? "default"
    : model;

const resolveAcpPresetModel = (provider: ServerProvider | undefined, model: string): string => {
  if (
    provider !== undefined &&
    isAcpDriver(provider.driver) &&
    advertisedModel(provider, model) === undefined &&
    (provider.models.length > 0 || provider.driver === "acpRegistry")
  ) {
    return model === "auto" ? "auto" : "default";
  }
  return model;
};

function resolveConfiguredRoleModel(provider: ServerProvider | undefined, model: string): string {
  return provider === undefined
    ? model
    : (advertisedModel(provider, model)?.slug ?? resolveAcpPresetModel(provider, model));
}

function resolveRequestedRoleModel(provider: ServerProvider | undefined, model: string): string {
  return provider === undefined
    ? model
    : (advertisedModel(provider, model)?.slug ?? normalizeAcpRequestedModel(provider, model));
}

type RemoteProviderCapability = OrchestratorMcpCapabilitiesResult["providers"][number];

function resolveRemoteConfiguredRoleModel(
  provider: RemoteProviderCapability,
  model: string,
): string {
  if (provider.models.some((candidate) => candidate.id === model)) return model;
  if (
    isAcpDriver(provider.driverKind) &&
    (provider.omittedModels ?? 0) === 0 &&
    (provider.models.length > 0 || provider.driverKind === "acpRegistry")
  ) {
    return model === "auto" ? "auto" : "default";
  }
  return model;
}

function resolveRemoteRequestedRoleModel(
  provider: RemoteProviderCapability,
  model: string,
): string {
  if (provider.models.some((candidate) => candidate.id === model)) return model;
  return provider.driverKind === "acpRegistry" &&
    model === "devin-default" &&
    (provider.omittedModels ?? 0) === 0
    ? "default"
    : model;
}

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (
    provider.models.length === 0 ||
    advertisedModel(provider, model) !== undefined ||
    isAcpNativeDefaultSentinel(provider, model)
  ) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

const SESSION_MODE_OPTION_ID = "_ec/session-mode";
const LEGACY_MODE_OPTION_ID = "mode";

function normalizeProviderOptionSelections<
  Selections extends ReadonlyArray<ProviderOptionSelection> | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  selections: Selections,
): Selections | ReadonlyArray<ProviderOptionSelection> {
  const ultracodeNormalized = withLegacyUltracodeEffort(descriptors, selections);
  if (
    ultracodeNormalized === undefined ||
    ultracodeNormalized.length === 0 ||
    descriptors === undefined ||
    descriptors.length === 0
  ) {
    return ultracodeNormalized;
  }
  const hasSessionMode = descriptors.some((descriptor) => descriptor.id === SESSION_MODE_OPTION_ID);
  const hasLegacyMode = descriptors.some((descriptor) => descriptor.id === LEGACY_MODE_OPTION_ID);
  const aliasLegacyMode = hasSessionMode && !hasLegacyMode;
  const hasExplicitSessionMode =
    aliasLegacyMode &&
    ultracodeNormalized.some((selection) => selection.id === SESSION_MODE_OPTION_ID);

  let changed = false;
  const normalized: Array<ProviderOptionSelection> = [];
  for (const selection of ultracodeNormalized) {
    if (hasExplicitSessionMode && selection.id === LEGACY_MODE_OPTION_ID) {
      changed = true;
      continue;
    }
    const id =
      aliasLegacyMode && selection.id === LEGACY_MODE_OPTION_ID
        ? SESSION_MODE_OPTION_ID
        : selection.id;
    let value = selection.value;
    if (
      (id === SESSION_MODE_OPTION_ID || id === LEGACY_MODE_OPTION_ID) &&
      typeof value === "string"
    ) {
      const descriptor = descriptors.find((candidate) => candidate.id === id);
      if (
        descriptor?.type === "select" &&
        !descriptor.options.some((choice) => choice.id === value)
      ) {
        const needle = value.trim().toLowerCase();
        const matched =
          descriptor.options.find((choice) => choice.id.trim().toLowerCase() === needle) ??
          descriptor.options.find((choice) => choice.label.trim().toLowerCase() === needle);
        if (matched !== undefined) {
          value = matched.id;
        }
      }
    }
    if (id !== selection.id || value !== selection.value) {
      changed = true;
      normalized.push({ id, value });
    } else {
      normalized.push(selection);
    }
  }
  return changed ? normalized : ultracodeNormalized;
}

function mergeOptionSelections(
  defaults: ReadonlyArray<ProviderOptionSelection> | undefined,
  overrides: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (overrides === undefined || overrides.length === 0) return overrides ?? defaults;
  const merged = new Map<string, ProviderOptionSelection>();
  for (const option of defaults ?? []) merged.set(option.id, option);
  for (const option of overrides) merged.set(option.id, option);
  return [...merged.values()];
}

/** ec_thread_launch keeps a selection as given, so it can hold options its model does not have. */
function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined || descriptors.length === 0) {
    return options;
  }
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined || descriptors.length === 0) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

function invalidCapabilityOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  options: ReadonlyArray<OrchestratorMcpModelOption> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (options === undefined || options.length === 0) continue;
    const option = options.find((candidate) => candidate.id === selection.id);
    if (option === undefined) {
      const known = options.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known}.`);
    } else if (!option.values.includes(selection.value)) {
      const choices = option.values.join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices || "none"}.`);
    }
  }
  return problems;
}

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"] | OrchestrationV2Subagent["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isDelegateTaskResult = Schema.is(OrchestratorMcpDelegateTaskResult);
const isThreadReadResult = Schema.is(OrchestratorMcpThreadReadResult);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (
    target.thread.lineage.parentThreadId !== parent.thread.id ||
    target.thread.lineage.relationshipToParent !== "subagent"
  ) {
    return [];
  }
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.

const emptySubagentResultRecords: Omit<ProjectionRecords<"messages" | "turnItems">, "thread"> = {
  messages: [],
  turnItems: [],
};

function pageIncludesTerminalTaskResult(input: {
  readonly parentThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "contextTransfers"> &
    Parameters<typeof subagentResultForRun>[0];
}): boolean {
  const transfer = taskResultTransfer(input.parentThreadId, input.target, input.task);
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = subagentResultForRun(input.target, run);
  if (result.messageId === null && result.turnItemId === null) return false;

  return input.items.some((item) => {
    if (item.sourceThreadId !== input.target.thread.id) return false;
    const matchesResult =
      (result.turnItemId !== null && item.itemId === result.turnItemId) ||
      (result.messageId !== null &&
        item.type === "assistant_message" &&
        item.messageId === result.messageId);
    return matchesResult && item.text !== null && !item.textTruncated;
  });
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = new Set(
    projection.messages
      .filter((message) => message.notification?.source.kind === "monitor")
      .map((message) => message.runId),
  );
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const continuationParentId = (run: OrchestrationV2Run | undefined) =>
    run?.restartContinuationOfRunId ??
    run?.manualContinuationOfRunId ??
    run?.usageLimitContinuationOfRunId;
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = continuationParentId(runsById.get(id));
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(continuationParentId(run));
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail = input.title?.trim() || input.prompt?.trim();
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  if (detail.length <= 80) return detail;
  let end = 77;
  const previous = detail.charCodeAt(end - 1);
  const next = detail.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${detail.slice(0, end)}...`;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil"> {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

// Provider-internal links (parentTaskId, providerInstanceId) stay out of agent results.
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
): Required<Pick<OrchestratorMcpThreadListItem, "blockedOnThreadWait" | "pendingBackgroundTasks">> {
  return {
    blockedOnThreadWait: thread.blockedOnThreadWait === true,
    pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).map((task) => ({
      taskId: task.taskId,
      kind: task.kind,
      ...(task.description === undefined ? {} : { description: task.description }),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: normalizeThreadPullRequestKey(link).host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(
  activeStatus: OrchestratorMcpThreadListItem["status"] | null | undefined,
  settledStatus: OrchestratorMcpThreadListItem["status"],
  pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
) {
  if (activeStatus != null) return activeStatus;
  if (settledStatus === "failed") return settledStatus;
  return backgroundWorkHoldsCompletion(pendingBackgroundTasks ?? []) ? "waiting" : settledStatus;
}

function listedThreadStatus(shell: OrchestrationV2ThreadShell) {
  return threadStatus(shell.activityRunStatus, shell.status, shell.pendingBackgroundTasks);
}

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: threadLinkFor(scope, shell.id, shell.title),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: listedThreadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

interface TelemetrySummary {
  readonly durationMs: number | null;
  readonly activeDurationMs: number | null;
  readonly usage: OrchestratorMcpTokenUsage | null;
}

function epochMillisOrNull(value: DateTime.DateTime | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return DateTime.toEpochMillis(value);
}

function elapsedMs(
  start: DateTime.DateTime | string | null | undefined,
  end: DateTime.DateTime | string | null | undefined,
  isActive: boolean,
  nowMs: number,
): number | null {
  const startMs = epochMillisOrNull(start);
  if (startMs === null) return null;
  const endMs = epochMillisOrNull(end) ?? (isActive ? nowMs : null);
  if (endMs === null) return null;
  return Math.max(0, Math.round(endMs - startMs));
}

function sumNullableMs(values: ReadonlyArray<number | null | undefined>): number | null {
  let hasAny = false;
  let total = 0;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    hasAny = true;
    total += value;
  }
  return hasAny ? total : null;
}

function extractProviderTurnUsage(
  turn: Pick<OrchestrationV2ProviderTurn, "tokenUsage" | "turnTokenUsage">,
): OrchestratorMcpTokenUsage | null {
  const turnUsage = turn.turnTokenUsage;
  if (
    turnUsage !== undefined &&
    (turnUsage.inputTokens !== undefined ||
      turnUsage.cachedInputTokens !== undefined ||
      turnUsage.outputTokens !== undefined ||
      turnUsage.reasoningTokens !== undefined)
  ) {
    return {
      inputTokens: Math.max(0, turnUsage.inputTokens ?? 0),
      cachedInputTokens: Math.max(0, turnUsage.cachedInputTokens ?? 0),
      outputTokens: Math.max(0, turnUsage.outputTokens ?? 0),
      reasoningTokens: Math.max(0, turnUsage.reasoningTokens ?? 0),
    };
  }
  const liveUsage = turn.tokenUsage;
  if (
    liveUsage !== undefined &&
    (liveUsage.inputTokens !== undefined ||
      liveUsage.cachedInputTokens !== undefined ||
      liveUsage.outputTokens !== undefined ||
      liveUsage.reasoningOutputTokens !== undefined)
  ) {
    return {
      inputTokens: Math.max(0, liveUsage.inputTokens ?? 0),
      cachedInputTokens: Math.max(0, liveUsage.cachedInputTokens ?? 0),
      outputTokens: Math.max(0, liveUsage.outputTokens ?? 0),
      reasoningTokens: Math.max(0, liveUsage.reasoningOutputTokens ?? 0),
    };
  }
  return null;
}

function sumTokenUsage(
  usages: ReadonlyArray<OrchestratorMcpTokenUsage | null | undefined>,
): OrchestratorMcpTokenUsage | null {
  let hasAny = false;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  for (const usage of usages) {
    if (usage === null || usage === undefined) continue;
    hasAny = true;
    inputTokens += usage.inputTokens;
    cachedInputTokens += usage.cachedInputTokens;
    outputTokens += usage.outputTokens;
    reasoningTokens += usage.reasoningTokens;
  }
  return hasAny ? { inputTokens, cachedInputTokens, outputTokens, reasoningTokens } : null;
}

function runDurationMs(
  run: Pick<OrchestrationV2Run, "status" | "requestedAt" | "startedAt" | "completedAt">,
  nowMs: number,
): number | null {
  return elapsedMs(
    run.startedAt ?? run.requestedAt,
    run.completedAt,
    ThreadManagementService.isActiveRun(run as OrchestrationV2Run),
    nowMs,
  );
}

function providerTurnDurationMs(
  turn: Pick<OrchestrationV2ProviderTurn, "status" | "startedAt" | "completedAt">,
  nowMs: number,
): number | null {
  return elapsedMs(turn.startedAt, turn.completedAt, turn.status === "running", nowMs);
}

function providerTurnsForRun(
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  run: Pick<OrchestrationV2Run, "activeAttemptId" | "rootNodeId">,
): ReadonlyArray<OrchestrationV2ProviderTurn> {
  return providerTurns.filter(
    (turn) =>
      (run.activeAttemptId != null && turn.runAttemptId === run.activeAttemptId) ||
      (run.rootNodeId != null && turn.nodeId != null && turn.nodeId === run.rootNodeId),
  );
}

function runTelemetry(
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  run: Pick<
    OrchestrationV2Run,
    "status" | "requestedAt" | "startedAt" | "completedAt" | "activeAttemptId" | "rootNodeId"
  >,
  nowMs: number,
): TelemetrySummary {
  const turns = providerTurnsForRun(providerTurns, run);
  return {
    durationMs: runDurationMs(run, nowMs),
    activeDurationMs: sumNullableMs(turns.map((turn) => providerTurnDurationMs(turn, nowMs))),
    usage: sumTokenUsage(turns.map(extractProviderTurnUsage)),
  };
}

function aggregateTelemetry(
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      "status" | "requestedAt" | "startedAt" | "completedAt" | "activeAttemptId" | "rootNodeId"
    >
  >,
  nowMs: number,
  allTurnsBelongToRuns = false,
): TelemetrySummary {
  const durationMs = sumNullableMs(runs.map((run) => runDurationMs(run, nowMs)));
  let turns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  if (runs.length === 0 || providerTurns.length === 0) {
    turns = [];
  } else if (allTurnsBelongToRuns) {
    turns = providerTurns;
  } else {
    const attemptIds = new Set<RunAttemptId>();
    const rootNodeIds = new Set<NodeId>();
    for (const run of runs) {
      if (run.activeAttemptId != null) attemptIds.add(run.activeAttemptId);
      if (run.rootNodeId != null) rootNodeIds.add(run.rootNodeId);
    }
    turns =
      attemptIds.size === 0 && rootNodeIds.size === 0
        ? []
        : providerTurns.filter(
            (turn) =>
              (turn.runAttemptId != null && attemptIds.has(turn.runAttemptId)) ||
              (turn.nodeId != null && rootNodeIds.has(turn.nodeId)),
          );
  }
  return {
    durationMs,
    activeDurationMs: sumNullableMs(turns.map((turn) => providerTurnDurationMs(turn, nowMs))),
    usage: sumTokenUsage(turns.map(extractProviderTurnUsage)),
  };
}

function delegatedTaskTelemetryRuns(
  childControls: Pick<OrchestrationV2ThreadProjection, "runs">,
  taskId: NodeId,
  followupRuns: ReadonlyArray<OrchestrationV2Run> | undefined,
  fallbackRuns: ReadonlyArray<OrchestrationV2Run | undefined>,
): ReadonlyArray<OrchestrationV2Run> {
  if (followupRuns !== undefined && followupRuns.length > 0) {
    return followupRuns;
  }
  const untaggedOrOwned = childControls.runs.filter(
    (run) => run.delegatedTaskId === undefined || run.delegatedTaskId === taskId,
  );
  if (untaggedOrOwned.length > 0) {
    return untaggedOrOwned;
  }
  const seen = new Set<RunId>();
  const resolved: Array<OrchestrationV2Run> = [];
  for (const run of fallbackRuns) {
    if (run === undefined || seen.has(run.id)) continue;
    seen.add(run.id);
    resolved.push(run);
  }
  return resolved;
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerTurns" | "runtimeRequests"
  >,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  const latest = ThreadManagementService.latestRun(projection);
  const active = ThreadManagementService.latestActiveRun(projection);
  const telemetry = aggregateTelemetry(projection.providerTurns, projection.runs, nowMs);
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(active?.status, latest?.status ?? "idle", shell.pendingBackgroundTasks),
    latestRunId: latest?.id ?? null,
    activeRunId: active?.id ?? null,
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    lastTitleRegeneration:
      projection.thread.lastTitleRegeneration == null
        ? null
        : {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
    ...telemetry,
  };
}

function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
  nowMs: number,
): OrchestratorMcpThreadRun {
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    executedModel: runExecutedModel(projection, run),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
    ...runTelemetry(projection.providerTurns, run, nowMs),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request":
      return jsonText(item.questions);
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({ toolName: item.toolName, input: item.input, output: item.output });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): OrchestratorMcpThreadTimelineItem {
  const text = turnItemText(input.row.item);
  const offset = input.textOffset ?? 0;
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy: message?.createdBy ?? null,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    type: input.row.item.type,
    status: input.row.item.status,
    title: input.row.item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    nextTextOffset: textTruncated ? end : null,
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
// MCP returns both the structured result and its JSON representation inside a text block.
const linkedReadBytes = (value: unknown) => {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json) + jsonBytes(json);
};
// Includes the JSON-RPC envelope, MCP content block, and page cursor.
const LINKED_READ_PAYLOAD_BYTES = THREAD_READ_RESULT_MAX_BYTES - 256;
const serializeCapabilitiesCacheKey = (value: unknown) => JSON.stringify(value);

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  input: Parameters<typeof timelineItem>[0],
  maxBytes: number,
  measure: typeof jsonBytes,
): OrchestratorMcpThreadTimelineItem {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => measure(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || measure(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => measure({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_READ_RESULT_MAX_BYTES; `start` is the first kept index. Never empty for a non-empty page.
 */
function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof timelineItem>[0]>,
  newestFirst: boolean,
  linked: boolean,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const measure = linked ? linkedReadBytes : jsonBytes;
  const envelopeBytes = measure({ ...envelope, items: [] });
  const budget = linked
    ? LINKED_READ_PAYLOAD_BYTES - envelopeBytes
    : Math.max(THREAD_READ_RESULT_MAX_BYTES - envelopeBytes, THREAD_READ_RESULT_MAX_BYTES / 2);
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(input);
    bytes += measure(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(input, budget, measure));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

const RemoteTeammateCapabilities = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const DelegatedTaskBrief = RemoteDelegation.DelegatedTaskBrief;
type DelegatedTaskBrief = typeof DelegatedTaskBrief.Type;
const DelegatedTaskBriefJson = Schema.fromJsonString(DelegatedTaskBrief);
const decodeDelegatedTaskBrief = Schema.decodeUnknownEffect(DelegatedTaskBriefJson);
const encodeDelegatedTaskBrief = Schema.encodeEffect(DelegatedTaskBriefJson);

function ownRoleAssignment(
  assignments: ServerSettingsData["agentRoleAssignments"] | undefined,
  id: string,
) {
  return assignments !== undefined && Object.hasOwn(assignments, id) ? assignments[id] : undefined;
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const layerPeerForwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const hostEnvironment = yield* HostProcess.Environment;
  const maxWaitTimeoutMs = resolveMaxWaitTimeoutMs(hostEnvironment);
  const configuredInspectorLimit = hostEnvironment.ECCODE_MCP_MAX_ACTIVE_LEAF_INSPECTORS?.trim();
  const maxActiveLeafInspectors =
    configuredInspectorLimit !== undefined && /^-?\d+$/.test(configuredInspectorLimit)
      ? Math.min(8, Math.max(1, Number(configuredInspectorLimit)))
      : DEFAULT_MAX_ACTIVE_LEAF_INSPECTORS_PER_THREAD;
  const layerFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const layerPath = yield* Effect.serviceOption(Path.Path);
  const layerServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const layerProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const layerSimMemory = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
  const provideSimSelectionStorage = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      (operation) =>
        Option.isSome(layerFileSystem)
          ? Effect.provideService(operation, FileSystem.FileSystem, layerFileSystem.value)
          : operation,
      (operation) =>
        Option.isSome(layerPath)
          ? Effect.provideService(operation, Path.Path, layerPath.value)
          : operation,
      (operation) =>
        Option.isSome(layerServerConfig)
          ? Effect.provideService(operation, ServerConfig.ServerConfig, layerServerConfig.value)
          : operation,
    );
  const layerTelemetryMonitor = yield* Effect.serviceOption(
    ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
  );
  const layerHostEnvironmentProbe = yield* Effect.serviceOption(HostEnvironmentProbe);
  const resolveTelemetryMonitor = Effect.gen(function* () {
    const callMonitor = yield* Effect.serviceOption(
      ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
    );
    return Option.orElse(callMonitor, () => layerTelemetryMonitor);
  });
  const recordMcpToolTelemetry = (scopeKey: string, toolName: string, agentId?: string) =>
    resolveTelemetryMonitor.pipe(
      Effect.flatMap((monitorOption) =>
        Option.isSome(monitorOption)
          ? monitorOption.value.recordMcpToolCall({
              scopeKey,
              ...(agentId === undefined ? {} : { agentId }),
              toolName,
              count: 1,
            })
          : Effect.void,
      ),
      Effect.ignoreCause,
    );
  const recordDelegationCommTelemetry = (
    scopeKey: string,
    bytes: number,
    options?: {
      readonly agentId?: string | undefined;
      readonly contextInjectionBytes?: number | undefined;
    },
  ) =>
    resolveTelemetryMonitor.pipe(
      Effect.flatMap((monitorOption) => {
        if (Option.isNone(monitorOption)) return Effect.void;
        const monitor = monitorOption.value;
        return Effect.gen(function* () {
          if (bytes > 0) {
            yield* monitor.recordAgentCommunication({
              scopeKey,
              ...(options?.agentId === undefined ? {} : { agentId: options.agentId }),
              bytes,
            });
          }
          if (options?.contextInjectionBytes !== undefined && options.contextInjectionBytes > 0) {
            yield* monitor.recordContextInjection({
              scopeKey,
              ...(options?.agentId === undefined ? {} : { agentId: options.agentId }),
              bytes: options.contextInjectionBytes,
            });
          }
        });
      }),
      Effect.ignoreCause,
    );
  const recordRecoveryTelemetry = (scopeKey: string, reason: string, agentId?: string) =>
    resolveTelemetryMonitor.pipe(
      Effect.flatMap((monitorOption) =>
        Option.isSome(monitorOption)
          ? monitorOption.value.recordRecovery({
              scopeKey,
              ...(agentId === undefined ? {} : { agentId }),
              reason,
            })
          : Effect.void,
      ),
      Effect.ignoreCause,
    );
  const rootContextLoader = createDelegatedRootContextLoader();
  const usageLimitBreaker = usageLimitBreakerFor(providerRegistry);
  const recentRunSelections = new Map<RunId, ModelSelection>();
  const leafInspectorDispatchReservations = yield* SynchronizedRef.make(
    new Map<ThreadId, number>(),
  );
  const delegatedTaskContextByTaskId = new Map<NodeId, TeamDelegatedTaskContext>();
  const delegatedTaskBriefs = new Map<NodeId, DelegatedTaskBrief>();
  const digest = yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto));
  const delegatedTaskBriefFile = Effect.fn("OrchestratorMcpService.delegatedTaskBriefFile")(
    function* (taskId: NodeId) {
      const fs = Option.orElse(
        yield* Effect.serviceOption(FileSystem.FileSystem),
        () => layerFileSystem,
      );
      const path = Option.orElse(yield* Effect.serviceOption(Path.Path), () => layerPath);
      const config = Option.orElse(
        yield* Effect.serviceOption(ServerConfig.ServerConfig),
        () => layerServerConfig,
      );
      if (Option.isNone(fs) || Option.isNone(path) || Option.isNone(config)) return undefined;
      const directory = path.value.join(config.value.stateDir, "delegated-task-briefs");
      const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(taskId));
      const file = path.value.join(directory, hash + ".json");
      return { fs: fs.value, file, directory };
    },
  );
  const readDelegatedTaskBrief = Effect.fn("OrchestratorMcpService.readDelegatedTaskBrief")(
    function* (taskId: NodeId) {
      const location = yield* delegatedTaskBriefFile(taskId);
      if (location === undefined) return delegatedTaskBriefs.get(taskId);
      const raw = yield* location.fs.readFileString(location.file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (raw === undefined) return undefined;
      return yield* decodeDelegatedTaskBrief(raw);
    },
    Effect.mapError(() =>
      failure("orchestration_error", "Unable to read the delegated task brief."),
    ),
  );
  const historicalTaskIdentity = (
    brief: DelegatedTaskBrief | undefined,
    ownerRole: string | undefined,
    task: OrchestrationV2Subagent,
  ) =>
    task.assignedRole !== undefined
      ? delegatedRoleEvidence(task)
      : brief?.teammateId !== undefined
        ? {
            role: brief.resolvedSpecialistRole ?? agentTeamTeammateLane(brief.teammateId),
            prompt: undefined,
            title: undefined,
          }
        : {
            role: ownerRole,
            prompt: task.prompt,
            title: task.title ?? undefined,
          };
  const matchesInheritedResumeRole = (
    role: OrchestratorMcpDelegateTaskInput["role"],
    teammateId: string,
  ): boolean => {
    if (role === undefined || role === teammateId) return true;
    switch (role) {
      case "implementation":
        return teammateId === "coder";
      case "design":
        return teammateId === "designer";
      case "review":
        return teammateId === "reviewer";
      case "research":
        return teammateId === "researcher";
      case "test":
        return teammateId === "test-engineer";
      default:
        return false;
    }
  };
  const removeDelegatedTaskBrief = Effect.fn("OrchestratorMcpService.removeDelegatedTaskBrief")(
    function* (taskId: NodeId) {
      delegatedTaskBriefs.delete(taskId);
      const location = yield* delegatedTaskBriefFile(taskId);
      if (location !== undefined) yield* location.fs.remove(location.file, { force: true });
    },
  );
  const persistDelegatedTaskBrief = Effect.fn("OrchestratorMcpService.persistDelegatedTaskBrief")(
    function* (taskId: NodeId, metadata: DelegatedTaskBrief) {
      if (
        metadata.configuredRoleBrief === undefined &&
        metadata.teammateId === undefined &&
        metadata.resolvedSpecialistRole === undefined
      ) {
        return yield* removeDelegatedTaskBrief(taskId);
      }
      const location = yield* delegatedTaskBriefFile(taskId);
      if (location !== undefined) {
        const { fs, directory, file } = location;
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        const temporary = yield* fs.makeTempFile({ directory, prefix: ".brief-" });
        yield* encodeDelegatedTaskBrief(metadata).pipe(
          Effect.flatMap((json) => fs.writeFileString(temporary, json)),
          Effect.andThen(fs.rename(temporary, file)),
          Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
        );
        delegatedTaskBriefs.delete(taskId);
      } else {
        delegatedTaskBriefs.set(taskId, metadata);
      }
    },
    Effect.mapError(() =>
      failure("orchestration_error", "Unable to save the delegated task brief."),
    ),
  );
  const completionReceiptCacheByTaskId = new Map<
    NodeId,
    {
      readonly key: string;
      readonly receipt: CompletionReceiptSummary;
      readonly requiresSavedPatch: boolean;
    }
  >();
  const releasedReservationsTaskKeys = new Set<string>();
  const resumeAdmissionLock = yield* KeyedLock.make<string>();
  const delegationRequestLock = yield* KeyedLock.make<CommandId>();
  const resumedBySourceTaskId = new Map<
    NodeId,
    { readonly taskId: NodeId; readonly commandId: string }
  >();
  const reviewRetryAdmissionLock = yield* KeyedLock.make<string>();
  let reviewAttemptSequence = 0;
  const dispatchedReviewSequenceByThread = new Map<
    ThreadId,
    { readonly runId: RunId; readonly sequences: Map<NodeId, number> }
  >();
  const pruneStaleReviewRetryState = (parentThreadId: ThreadId, activeRunId: RunId) => {
    const dispatched = dispatchedReviewSequenceByThread.get(parentThreadId);
    if (dispatched !== undefined && dispatched.runId !== activeRunId) {
      dispatchedReviewSequenceByThread.delete(parentThreadId);
    }
  };

  const recordDispatchedReviewTask = (
    parentThreadId: ThreadId,
    parentRunId: RunId,
    taskId: NodeId,
  ) => {
    pruneStaleReviewRetryState(parentThreadId, parentRunId);
    let entry = dispatchedReviewSequenceByThread.get(parentThreadId);
    if (entry === undefined) {
      entry = { runId: parentRunId, sequences: new Map<NodeId, number>() };
      dispatchedReviewSequenceByThread.set(parentThreadId, entry);
    }
    reviewAttemptSequence += 1;
    entry.sequences.set(taskId, reviewAttemptSequence);
  };

  const executeReviewGit = (input: GitVcsDriver.ExecuteGitInput) =>
    gitDriver.execute({
      ...input,
      args: ["-c", "core.hooksPath=/dev/null", ...input.args],
      env: { ...input.env, GIT_NO_LAZY_FETCH: "1" },
    });

  const resolveReviewCommit = Effect.fn("OrchestratorMcpService.resolveReviewCommit")(function* (
    cwd: string,
    revision: string,
    operation = "OrchestratorMcpService.reviewCheckoutHead",
  ) {
    const out = yield* executeReviewGit({
      operation,
      allowNonZeroExit: true,
      cwd,
      args: ["rev-parse", "--verify", `${revision}^{commit}`],
    });
    const sha = out.stdout.trim();
    return out.exitCode === 0 &&
      !out.stdoutTruncated &&
      !out.stderrTruncated &&
      !out.stderr &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)
      ? sha
      : undefined;
  });

  const reviewGit = {
    execute: executeReviewGit,
    resolveCommit: Effect.fn("OrchestratorMcpService.resolveReviewDispatchCommit")(function* (
      input: GitVcsDriver.GitResolveCommitInput,
    ) {
      const commitSha = yield* resolveReviewCommit(
        input.cwd,
        input.revision,
        "OrchestratorMcpService.reviewDispatchCommit",
      );
      if (!commitSha)
        return yield* new GitReceiptError({ message: "Review commit is unavailable locally." });
      return { commitSha };
    }),
  };

  const reviewCheckoutIdentity = Effect.fn("OrchestratorMcpService.reviewCheckoutIdentity")(
    function* (source: ReviewCheckoutSource) {
      const baseline = source.handoffContext?.receiptGitBaseline;
      if (
        baseline?.state !== "captured" ||
        !baseline.directoryIdentity ||
        !(yield* matchesGitReceiptRootDirectory(baseline.root, {
          root: baseline.root,
          directoryIdentity: baseline.directoryIdentity,
        }))
      )
        return undefined;
      const checkout = yield* resolveDelegatedTaskGitWorktree(executeReviewGit, baseline.root);
      for (const expected of [baseline, source.handoffContext?.receiptWorktree]) {
        if (
          expected &&
          (expected.directoryIdentity !== checkout.directoryIdentity ||
            !sameGitReceiptDirectory(expected.root, checkout.root) ||
            !sameGitReceiptDirectory(expected.gitDir, checkout.gitDir) ||
            !sameGitReceiptDirectory(expected.commonDir, checkout.commonDir))
        )
          return undefined;
      }
      const origin = yield* executeReviewGit({
        operation: "OrchestratorMcpService.reviewCheckoutOrigin",
        cwd: checkout.root,
        args: ["config", "--null", "--get-all", "remote.origin.url"],
        allowNonZeroExit: true,
      });
      if (
        origin.stdoutTruncated ||
        origin.stderrTruncated ||
        origin.stderr ||
        origin.stdout.includes("\uFFFD") ||
        (origin.exitCode !== 0 && !(origin.exitCode === 1 && origin.stdout === ""))
      )
        return undefined;
      return yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(
          yield* encodeReviewCheckout([
            source.environmentId,
            source.itemId,
            source.itemRoot ?? "",
            source.itemBase ?? "",
            checkout.root,
            checkout.gitDir,
            checkout.commonDir,
            checkout.directoryIdentity,
            origin.stdout,
          ]),
        ),
      );
    },
    Effect.catchCause(() => Effect.undefined),
  );

  const resolveTeamScopeResult = Effect.fn("OrchestratorMcpService.resolveTeamScopeResult")(
    function* (
      threadId: ThreadId,
      options?: { readonly strict?: boolean; readonly knownTeamThreadId?: ThreadId },
    ) {
      const callServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const callFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
      const callPath = yield* Effect.serviceOption(Path.Path);
      const configService = Option.orElse(callServerConfig, () => layerServerConfig);
      const fsService = Option.orElse(callFileSystem, () => layerFileSystem);
      const pathService = Option.orElse(callPath, () => layerPath);
      if (Option.isNone(configService) || Option.isNone(fsService) || Option.isNone(pathService)) {
        return Option.none<{
          readonly scope: TeamScratchpadScope;
          readonly provide: <A, E>(
            effect: Effect.Effect<
              A,
              E,
              | ServerConfig.ServerConfig
              | FileSystem.FileSystem
              | Path.Path
              | ThreadManagementService.ThreadManagementService
            >,
          ) => Effect.Effect<A, E>;
        }>();
      }
      const provide = <A, E>(
        effect: Effect.Effect<
          A,
          E,
          | ServerConfig.ServerConfig
          | FileSystem.FileSystem
          | Path.Path
          | ThreadManagementService.ThreadManagementService
        >,
      ): Effect.Effect<A, E> =>
        effect.pipe(
          Effect.provideService(ServerConfig.ServerConfig, configService.value),
          Effect.provideService(FileSystem.FileSystem, fsService.value),
          Effect.provideService(Path.Path, pathService.value),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        );
      return yield* provide(
        Effect.gen(function* () {
          const teamThreadId =
            options?.knownTeamThreadId ?? (yield* resolveTeamThreadId(threadId, options));
          if (teamThreadId === null) return Option.none();
          const scope = yield* teamScratchpadScope(teamThreadId);
          return Option.some({ scope, provide });
        }),
      );
    },
  );

  const resolveTeamScopeOption = (threadId: ThreadId) =>
    resolveTeamScopeResult(threadId).pipe(Effect.catchCause(() => Effect.succeedNone));

  const resolveDelegationTeamScope = (threadId: ThreadId, strict: boolean) =>
    strict
      ? resolveTeamScopeResult(threadId, { strict: true }).pipe(
          Effect.mapError(delegationBudgetReadFailure),
        )
      : resolveTeamScopeOption(threadId);

  /**
   * The workspace root a thread is bound to, resolved the way workspace tools resolve the
   * caller root: the thread's own worktree, then the earliest run that bound a root at
   * launch, then the nearest bound ancestor in its lineage.
   */
  const resolveThreadBoundWorkspaceRoot = Effect.fn(
    "OrchestratorMcpService.resolveThreadBoundWorkspaceRoot",
  )(function* (
    initialThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    >,
  ) {
    const pathService = Option.orElse(yield* Effect.serviceOption(Path.Path), () => layerPath);
    const pathSep = Option.getOrUndefined(pathService)?.sep;
    let shell = initialThread;
    const visited = new Set<ThreadId>([shell.id]);
    for (let depth = 0; depth <= MAX_LINEAGE_DEPTH; depth += 1) {
      if (shell.deletedAt != null) break;
      if (typeof shell.worktreePath === "string" && shell.worktreePath.length > 0) {
        const records =
          depth === 0 && pathSep !== undefined
            ? yield* threadManagement
                .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, [
                  "runs",
                ])
                .pipe(Effect.catchCause(() => Effect.succeed(null)))
            : null;
        const run = Array.isArray(records?.runs)
          ? earliestWorkspacePreparedRun(records.runs)
          : undefined;
        const binding = run?.lessonRootBinding;
        return {
          root: shell.worktreePath,
          lessonRootBinding:
            pathSep !== undefined &&
            run?.workspacePreparation?.type === "worktree" &&
            binding?.projectId === initialThread.projectId &&
            exactLessonRootPath(binding.root, pathSep) ===
              exactLessonRootPath(shell.worktreePath, pathSep)
              ? binding
              : undefined,
        };
      }
      const records = yield* threadManagement
        .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["runs"])
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (records !== null && Array.isArray(records.runs)) {
        const run = earliestRootRun(records.runs);
        if (run?.workspacePreparation?.type === "root") {
          const literal = run.workspacePreparation.root;
          const root = literal?.trim();
          const binding =
            earliestWorkspacePreparedRun(records.runs) === run ? run.lessonRootBinding : undefined;
          return {
            root: root && isAbsolutePath(root) ? literal : undefined,
            lessonRootBinding:
              depth === 0 &&
              binding?.projectId === initialThread.projectId &&
              (literal === undefined || (root && isAbsolutePath(root) && literal === binding.root))
                ? binding
                : undefined,
          };
        }
      }
      if (depth === MAX_LINEAGE_DEPTH) break;
      const parentId =
        shell.lineage?.relationshipToParent === "subagent"
          ? (shell.lineage.parentThreadId ?? null)
          : (shell.delegatedFrom?.threadId ?? null);
      if (parentId === null || visited.has(parentId)) break;
      visited.add(parentId);
      const parentShell = yield* threadManagement
        .getThreadShell(parentId)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (parentShell === null || parentShell.deletedAt != null) break;
      shell = parentShell;
    }
    return undefined;
  });

  const resolveDelegatedTaskTarget = Effect.fn(
    "OrchestratorMcpService.resolveDelegatedTaskTargetRoot",
  )(function* (
    parentThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    >,
    taskText: string,
    options?: {
      readonly pinnedRoot?: string | null | undefined;
      readonly allowHomeFallback?: boolean | undefined;
    },
  ) {
    const pinned = options?.pinnedRoot;
    if (pinned && isAbsolutePath(pinned.trim())) {
      return { root: pinned.trim(), literalRoot: pinned, lessonRootBinding: undefined };
    }
    const projectLookup = yield* projects.getById(parentThread.projectId).pipe(
      Effect.map((option) => ({ resolved: true as const, project: Option.getOrUndefined(option) })),
      Effect.catchCause(() => Effect.succeed({ resolved: false as const, project: undefined })),
    );
    const project = projectLookup.project;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.catchCause(() => Effect.undefined),
    );
    const bound = yield* resolveThreadBoundWorkspaceRoot(parentThread);
    const homeRoot = yield* HostProcess.HomeDirectory.pipe(
      Effect.catchCause(() => Effect.undefined),
    );
    const literalRoot = selectWorkspaceRoot({
      task: taskText,
      worktreeRoot: parentThread.worktreePath,
      boundRoot: bound?.root,
      projectRoot: project?.workspaceRoot,
      additionalRoots:
        settings === undefined
          ? undefined
          : resolveProjectSettings(settings, parentThread.projectId, project).settings
              .additionalWorkspaceRoots,
      homeRoot,
      allowHomeFallback: Boolean(options?.allowHomeFallback && projectLookup.resolved),
    });
    const proof = bound?.lessonRootBinding;
    const defaultRoot = bound?.root ?? project?.workspaceRoot;
    const lessonRootBinding = literalRoot === defaultRoot ? proof : undefined;
    return { root: literalRoot?.trim(), literalRoot, lessonRootBinding };
  });

  const resolveDelegatedTaskTargetRoot = (...args: Parameters<typeof resolveDelegatedTaskTarget>) =>
    resolveDelegatedTaskTarget(...args).pipe(Effect.map((target) => target.root));

  const resolveFreshPrimarySharedCheckpointRoot = Effect.fn(
    "OrchestratorMcpService.resolveFreshPrimarySharedCheckpointRoot",
  )(function* (input: {
    readonly parentThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    > & { readonly forkedFrom?: OrchestrationV2ThreadShell["forkedFrom"] | undefined };
    readonly taskText: string;
    readonly isolation: OrchestratorMcpDelegateTaskInput["isolation"];
    readonly resumed: boolean;
    readonly reusedWorktree: boolean;
    readonly hasWorktreeStrategy?: boolean | undefined;
    readonly capturedRoot?: string | undefined;
  }) {
    const isEligibleTopLevelParent = (
      thread: Pick<
        OrchestrationV2ThreadShell,
        "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
      > & { readonly forkedFrom?: OrchestrationV2ThreadShell["forkedFrom"] | undefined },
    ) =>
      thread.deletedAt == null &&
      thread.delegatedFrom == null &&
      thread.forkedFrom == null &&
      thread.lineage != null &&
      thread.lineage.parentThreadId == null &&
      thread.lineage.relationshipToParent == null &&
      thread.lineage.sideChat !== true &&
      (thread.worktreePath == null || thread.worktreePath.trim().length === 0);

    if (
      input.resumed ||
      input.reusedWorktree ||
      input.isolation === "worktree" ||
      input.hasWorktreeStrategy === true ||
      !isEligibleTopLevelParent(input.parentThread)
    ) {
      return undefined;
    }

    const projectOption = yield* projects
      .getById(input.parentThread.projectId)
      .pipe(Effect.catchCause(() => Effect.succeedNone));
    if (Option.isNone(projectOption)) return undefined;
    const project = projectOption.value;
    if (project.id !== input.parentThread.projectId) return undefined;
    const projectRoot = project.workspaceRoot?.trim();
    if (!projectRoot || !isAbsolutePath(projectRoot)) return undefined;
    const normalizedProjectKey = normalizeProjectPathForComparison(projectRoot);

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.catchCause(() => Effect.undefined),
    );
    if (settings === undefined) return undefined;

    const records = yield* threadManagement
      .getProjectThreadRecords(
        { projectId: input.parentThread.projectId, threadId: input.parentThread.id },
        ["runs"],
      )
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (
      records === null ||
      records.thread == null ||
      records.thread.id !== input.parentThread.id ||
      records.thread.projectId !== input.parentThread.projectId ||
      !isEligibleTopLevelParent(records.thread) ||
      !Array.isArray(records.runs)
    ) {
      return undefined;
    }

    for (const run of records.runs) {
      if (
        run.worktreeBindingProjectId != null ||
        run.preparedWorktreeRepository != null ||
        run.preparedWorktreeRoot != null ||
        run.preparedWorktreeBranch != null
      ) {
        return undefined;
      }
      if (run.lessonRootBinding !== undefined) {
        const bindingRoot = run.lessonRootBinding.root?.trim();
        if (
          run.lessonRootBinding.projectId !== input.parentThread.projectId ||
          !bindingRoot ||
          !isAbsolutePath(bindingRoot) ||
          normalizeProjectPathForComparison(bindingRoot) !== normalizedProjectKey
        ) {
          return undefined;
        }
      }
      const prep = run.workspacePreparation;
      if (prep !== undefined) {
        if (prep.type !== "root") return undefined;
        if (prep.root !== undefined) {
          const prepRoot = typeof prep.root === "string" ? prep.root.trim() : "";
          if (
            !prepRoot ||
            !isAbsolutePath(prepRoot) ||
            normalizeProjectPathForComparison(prepRoot) !== normalizedProjectKey
          ) {
            return undefined;
          }
        }
      }
    }

    const additionalRoots = resolveProjectSettings(settings, input.parentThread.projectId, project)
      .settings.additionalWorkspaceRoots;
    const selectedRoot = selectWorkspaceRoot({
      task: input.taskText,
      projectRoot,
      additionalRoots,
      allowHomeFallback: false,
    })?.trim();
    if (
      !selectedRoot ||
      !isAbsolutePath(selectedRoot) ||
      normalizeProjectPathForComparison(selectedRoot) !== normalizedProjectKey
    ) {
      return undefined;
    }

    if (input.capturedRoot !== undefined) {
      const captured = input.capturedRoot.trim();
      if (
        !captured ||
        !isAbsolutePath(captured) ||
        normalizeProjectPathForComparison(captured) !== normalizedProjectKey
      ) {
        return undefined;
      }
    }

    return normalizeProjectPathForDispatch(projectRoot);
  });

  const loadChildWorkspace = Effect.fn("OrchestratorMcpService.loadChildWorkspace")(function* (
    parentThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    >,
    taskText: string,
    options?: {
      readonly pinnedRoot?: string | null | undefined;
      readonly resumed?: boolean | undefined;
      readonly role?: string | undefined;
      readonly delegatedRole?: string | undefined;
      readonly teamScope?: TeamScratchpadScope | undefined;
      readonly usageSaver?: UsageSaverSettings | undefined;
      readonly contextWindowTokens?: number | null | undefined;
      readonly model?: string | undefined;
      readonly domain?: SimMemoryDomain | undefined;
      readonly pinnedLessonRootBinding?: OrchestrationV2Run["lessonRootBinding"];
      readonly activeChecklistItemId?: string | undefined;
    },
  ) {
    const callFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const callPath = yield* Effect.serviceOption(Path.Path);
    const callServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const callProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const fsService = Option.orElse(callFileSystem, () => layerFileSystem);
    const pathService = Option.orElse(callPath, () => layerPath);
    const configService = Option.orElse(callServerConfig, () => layerServerConfig);
    const storeService = Option.orElse(callProjectStore, () => layerProjectStore);
    const empty: PreinjectedRootContextSelection = { text: undefined, selectedSimMemory: [] };
    if (Option.isNone(fsService) || Option.isNone(pathService)) return empty;

    // The agent's home directory may feed preinjected context only when the
    // thread has no attached workspace at all, and never for git base SHAs.
    const { literalRoot, lessonRootBinding } = yield* resolveDelegatedTaskTarget(
      parentThread,
      taskText,
      {
        pinnedRoot: options?.pinnedRoot,
        allowHomeFallback: true,
      },
    );
    if (literalRoot === undefined) return empty;
    const effectiveBinding = options?.resumed
      ? undefined
      : (lessonRootBinding ?? options?.pinnedLessonRootBinding);
    const normalizedRole = normalizeDelegatedOwnerRole(
      options?.delegatedRole ?? options?.role,
      taskText,
    )?.toLowerCase();
    return yield* loadPreinjectedRootContextWithSelection(rootContextLoader, {
      root: pathService.value.isAbsolute(literalRoot) ? literalRoot : literalRoot.trim(),
      lessonRootBinding: effectiveBinding,
      activeChecklistItemId: options?.activeChecklistItemId,
      model: options?.model,
      domain: options?.domain ?? inferSimMemoryDomain({ task: taskText, role: normalizedRole }),
      task: taskText,
      role: isLessonRole(normalizedRole) ? normalizedRole : undefined,
      ...(options?.delegatedRole === undefined ? {} : { delegatedRole: options.delegatedRole }),
      ...(options?.teamScope === undefined
        ? {}
        : { teamScope: options.teamScope, omitEmptyTeamState: true, skipTelemetry: true }),
      ...(options?.usageSaver === undefined ? {} : { usageSaver: options.usageSaver }),
      ...(options?.contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: options.contextWindowTokens }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fsService.value),
      Effect.provideService(Path.Path, pathService.value),
      (effect) =>
        Option.isSome(configService)
          ? Effect.provideService(effect, ServerConfig.ServerConfig, configService.value)
          : effect,
      (effect) =>
        Option.isSome(storeService)
          ? Effect.provideService(effect, ProjectStore.ProjectStoreV2, storeService.value)
          : effect,
      (effect) =>
        Option.isSome(layerSimMemory)
          ? Effect.provideService(effect, SimMemoryService.SimMemoryService, layerSimMemory.value)
          : effect,
      Effect.catchCause(() => Effect.succeed(empty)),
    );
  });

  // The host block leads so Turn-1 bounding can keep it intact while trimming the workspace.
  const loadChildRootContext = Effect.fn("OrchestratorMcpService.loadChildRootContext")(function* (
    parentThread: Parameters<typeof loadChildWorkspace>[0],
    taskText: string,
    options?: Parameters<typeof loadChildWorkspace>[2],
  ) {
    const hostEnvironmentXml =
      Option.isNone(layerHostEnvironmentProbe) || hasHostEnvironmentTag(taskText)
        ? undefined
        : yield* layerHostEnvironmentProbe.value
            .getFormattedXml()
            .pipe(Effect.catchCause(() => Effect.undefined));
    const workspaceContext = yield* loadChildWorkspace(parentThread, taskText, options);
    if (!hostEnvironmentXml) return workspaceContext;
    if (workspaceContext.text === undefined) {
      return { ...workspaceContext, text: hostEnvironmentXml };
    }
    const prefix = `${hostEnvironmentXml}\n\n`;
    return {
      ...workspaceContext,
      text: prefix + workspaceContext.text,
      selectedSimMemorySpans: workspaceContext.selectedSimMemorySpans?.map((span) => ({
        ...span,
        startOffset: span.startOffset + prefix.length,
        endOffset: span.endOffset + prefix.length,
      })),
    };
  });

  const formatDelegatedChecklistFailureReason = (
    taskId: NodeId,
    terminalStatus: Exclude<
      NonNullable<ReturnType<typeof delegatedTaskTerminalStatus>>,
      "completed"
    >,
    summary?: string | null | undefined,
  ): string => {
    const firstLine = summary
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    const raw =
      firstLine !== undefined && firstLine.length > 0
        ? `Delegated task ${taskId} ${terminalStatus}: ${firstLine}`
        : `Delegated task ${taskId} ${terminalStatus}.`;
    return raw.length <= 1000 ? raw : `${raw.slice(0, 997)}...`;
  };

  const checkOwnedChecklistItemBeforeSettle = Effect.fn(
    "OrchestratorMcpService.checkOwnedChecklistItemBeforeSettle",
  )(function* (store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>, taskId: NodeId) {
    if (Option.isNone(store)) return undefined;
    const context = yield* store.value
      .provide(
        withTeamDelegatedTaskRegistration(
          store.value.scope,
          readTeamDelegatedTaskContext(store.value.scope, taskId),
        ),
      )
      .pipe(Effect.catchCause(() => Effect.undefined));
    const normalizedOwnerRole = context?.ownerRole?.trim().toLowerCase();
    if (isReviewRoundRole(context?.ownerRole) || normalizedOwnerRole === "audit") {
      return undefined;
    }
    const checklistItemId = context?.checklistItemId;
    if (checklistItemId === undefined) return undefined;
    const checklist = yield* store.value
      .provide(readTeamChecklist(store.value.scope))
      .pipe(Effect.catchCause(() => Effect.undefined));
    const item = checklist?.items.find((candidate) => candidate.id === checklistItemId);
    if (item === undefined) return undefined;
    const owned =
      context?.claimToken !== undefined
        ? item.status === "in_progress" && item.claim === context.claimToken
        : item.claim === undefined && item.status === "in_progress";
    return owned ? { checklistItemId } : undefined;
  });

  const recordDelegatedReviewSimOutcome = Effect.fn(
    "OrchestratorMcpService.recordDelegatedReviewSimOutcome",
  )(
    function* (
      store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
      task: OrchestrationV2Subagent,
      context: TeamDelegatedTaskContext | undefined,
      terminalStatus: NonNullable<ReturnType<typeof delegatedTaskTerminalStatus>>,
      terminalRunId: RunId | undefined,
      effectiveSummary: string | null | undefined,
    ) {
      if (
        Option.isNone(layerSimMemory) ||
        Option.isNone(store) ||
        terminalStatus !== "completed" ||
        task.childThreadId === null
      )
        return;
      const { role, prompt, title } = delegatedRoleEvidence(task);
      const ownerRole = task.assignedRole ?? context?.ownerRole ?? role;
      if (
        !isReviewRoundRole(ownerRole, prompt, title) &&
        !isIndependentReviewerRole(ownerRole, prompt, title) &&
        !isReviewOrAuditDelegation({ ownerRole, task: prompt, title })
      )
        return;
      if (!effectiveSummary?.trim()) return;
      const { scope, provide } = store.value;
      const implSimRun = yield* provide(
        resolveImplementationSimRunForLineage({
          threads: threadManagement,
          teamScope: scope,
          handoffTaskIds: context?.handoffTaskIds,
          checklistItemId: context?.checklistItemId,
          excludeTaskId: task.id,
          excludeChildThreadId: task.childThreadId,
          requestedBy:
            task.completedAt == null ? undefined : DateTime.toEpochMillis(task.completedAt),
        }),
      );
      if (implSimRun === undefined) return;
      const receipts = yield* provide(listTeamCompletionReceiptRecords(scope, { strict: true }));
      const reviewerFailed = receipts.some(
        ({ receipt, terminalKey }) =>
          receipt.taskId === task.id &&
          receipt.childThreadId === task.childThreadId &&
          (terminalKey === undefined ||
            terminalKey === `${task.id}:${terminalRunId ?? "none"}:completed`) &&
          receipt.status === "failed",
      );
      const evidence = delegatedReviewSimEvidence({
        taskId: task.id,
        terminalRunId,
        receiptFailed: reviewerFailed,
        summary: effectiveSummary,
        at: DateTime.formatIso(task.completedAt ?? (yield* DateTime.now)),
      });
      if (evidence !== undefined) {
        yield* recordSimRunOutcomeBestEffort(layerSimMemory, implSimRun, evidence);
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Unable to attribute SIM review outcome", { cause }),
    ),
  );

  const recordDelegatedReceiptSimOutcome = Effect.fn(
    "OrchestratorMcpService.recordDelegatedReceiptSimOutcome",
  )(function* (
    task: OrchestrationV2Subagent,
    receipt: CompletionReceiptSummary,
    terminalRun: OrchestrationV2Run | undefined,
    ownerRole?: string,
  ) {
    if (Option.isNone(layerSimMemory) || receipt.childThreadId === null) return;
    const childThread = yield* threadManagement
      .getThreadShell(receipt.childThreadId)
      .pipe(Effect.catchCause(() => Effect.undefined));
    const outcome = delegatedReceiptSimEvidence(
      task,
      receipt,
      terminalRun,
      childThread ?? undefined,
      ownerRole,
    );
    if (outcome !== undefined) {
      yield* recordSimRunOutcomeBestEffort(layerSimMemory, outcome.run, outcome.evidence);
    }
  });

  const markOwnedChecklistItemFailedAfterSettle = Effect.fn(
    "OrchestratorMcpService.markOwnedChecklistItemFailedAfterSettle",
  )(function* (
    store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
    owned: { readonly checklistItemId: string } | undefined,
    taskId: NodeId,
    terminalStatus: NonNullable<ReturnType<typeof delegatedTaskTerminalStatus>>,
    summary?: string | null | undefined,
    task?: OrchestrationV2Subagent,
    terminalRun?: OrchestrationV2Run,
    childThread?: Parameters<typeof effectiveDelegatedTaskId>[1],
  ) {
    if (owned === undefined || terminalStatus === "completed" || Option.isNone(store)) return;
    const failureReason = formatDelegatedChecklistFailureReason(taskId, terminalStatus, summary);
    let eligible = false;
    const updated = yield* store.value
      .provide(
        mutateTeamChecklist(
          store.value.scope,
          {
            action: "update_item",
            id: owned.checklistItemId,
            status: "failed",
            failureReason,
            claim: null,
          },
          (item) => (eligible = item.status === "pending" && item.claim === undefined),
        ),
      )
      .pipe(Effect.catchCause(() => Effect.undefined));
    const run = simRunRef(terminalRun);
    if (
      !eligible ||
      !updated?.items.some(
        (item) => item.id === owned.checklistItemId && item.status === "failed",
      ) ||
      task === undefined ||
      run === undefined ||
      terminalRun === undefined ||
      run.threadId !== task.childThreadId
    )
      return;
    const { role, prompt, title } = delegatedRoleEvidence(task);
    if (isNonImplementationRole(role, prompt, title) || Option.isNone(layerSimMemory)) return;
    const shell =
      childThread ??
      (yield* threadManagement
        .getThreadShell(run.threadId)
        .pipe(Effect.catchCause(() => Effect.undefined)));
    if (effectiveDelegatedTaskId(terminalRun, shell ?? undefined) !== task.id) return;
    yield* recordSimRunOutcomeBestEffort(layerSimMemory, run, {
      source: "checklist",
      key: `checklist:fail:${owned.checklistItemId}:${run.runId}`,
      result: "fail",
      summary: failureReason,
      at: DateTime.formatIso(terminalRun.completedAt ?? (yield* DateTime.now)),
    });
  });

  const settleProjectedTask = Effect.fn("OrchestratorMcpService.settleProjectedTask")(function* (
    task: OrchestrationV2Subagent,
    child?: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers"> & {
      readonly thread?: OrchestrationV2ThreadProjection["thread"] | undefined;
    },
    fallbackSummary?: string | null,
    receiptSettlement?: {
      readonly terminalRunId: RunId | undefined;
      readonly receiptFinalized: boolean | "not_applicable";
    },
  ): Effect.fn.Return<void, OrchestratorMcpFailure> {
    const terminalStatus = delegatedTaskTerminalStatus(task.status);
    if (task.origin !== "app_owned" || terminalStatus === undefined) return;
    yield* removeDelegatedSimSelection(task.id).pipe(provideSimSelectionStorage);
    const store = yield* resolveTeamScopeOption(task.threadId);
    if (Option.isNone(store)) return;
    if (task.childThreadId !== null) {
      yield* releaseChildThreadReservations(task.threadId, task.childThreadId);
    }
    const taskContext = yield* loadDelegatedTaskContext(task.threadId, task.id);
    if (
      taskContext?.checklistItemId === undefined &&
      taskContext?.recordToScratchpad === undefined &&
      !taskContext?.handoffTaskIds?.length
    ) {
      return;
    }
    const ownedChecklist =
      terminalStatus === "completed"
        ? undefined
        : yield* checkOwnedChecklistItemBeforeSettle(store, task.id);
    let loadedChild:
      | (Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers"> & {
          readonly thread?: OrchestrationV2ThreadProjection["thread"] | undefined;
        })
      | undefined = child;
    let loadedFullChildControls:
      | Pick<
          OrchestrationV2ThreadProjection,
          | "thread"
          | "runs"
          | "messages"
          | "contextTransfers"
          | "subagents"
          | "providerThreads"
          | "providerTurns"
          | "runtimeRequests"
          | "nodes"
        >
      | undefined;
    let receiptFinalized: boolean | "not_applicable" | undefined =
      receiptSettlement?.receiptFinalized ?? (task.childThreadId === null ? undefined : false);
    const needsChildAssistantSummary =
      terminalStatus === "completed" &&
      task.childThreadId !== null &&
      !task.result?.trim() &&
      !fallbackSummary?.trim();
    if (loadedChild === undefined && task.childThreadId !== null) {
      if (needsChildAssistantSummary) {
        const fullChild = yield* threadManagement
          .getThreadRecords(
            task.childThreadId,
            [
              "runs",
              "messages",
              "contextTransfers",
              "subagents",
              "providerThreads",
              "providerTurns",
              "runtimeRequests",
              "nodes",
            ],
            { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
          )
          .pipe(Effect.catchCause(() => Effect.undefined));
        if (fullChild !== undefined) {
          loadedChild = fullChild;
          loadedFullChildControls = fullChild;
        }
      } else {
        const childWithThread = yield* threadManagement
          .getThreadRecords(task.childThreadId, ["runs", "contextTransfers"])
          .pipe(Effect.catchCause(() => Effect.undefined));
        if (childWithThread !== undefined) {
          loadedChild = childWithThread;
        }
      }
    }
    const transfer = loadedChild?.contextTransfers.findLast(
      (candidate) =>
        candidate.type === "subagent_result" &&
        candidate.targetThreadId === task.threadId &&
        task.completedAt != null &&
        DateTime.toEpochMillis(candidate.createdAt) === DateTime.toEpochMillis(task.completedAt),
    );
    const matchingRun = loadedChild?.runs.findLast(
      (run) => run.delegatedTaskId === task.id && run.status === terminalStatus,
    );
    const childRun = loadedChild === undefined ? undefined : delegatedTaskRun(loadedChild, task);
    const transferRun =
      transfer?.sourcePoint.runId === undefined || loadedChild === undefined
        ? undefined
        : loadedChild.runs.find((run) => run.id === transfer.sourcePoint.runId);
    const terminalRunId =
      receiptSettlement !== undefined
        ? receiptSettlement.terminalRunId
        : (transfer?.sourcePoint.runId ??
          task.cancelledRunId ??
          matchingRun?.id ??
          (loadedChild === undefined
            ? undefined
            : (taskResultTransfer(task.threadId, loadedChild, task)?.sourcePoint.runId ??
              childRun?.id)));
    const terminalRun =
      loadedChild?.runs.find((run) => run.id === terminalRunId) ??
      transferRun ??
      matchingRun ??
      childRun;
    if (
      receiptSettlement === undefined &&
      task.childThreadId !== null &&
      loadedChild?.thread !== undefined
    ) {
      const releaseKey = `${task.id}:${terminalRunId ?? "none"}:${terminalStatus}`;
      const taskRunIds = [
        ...new Set(
          [
            childRun?.id,
            terminalRun?.id,
            ...loadedChild.runs
              .filter((run) => run.delegatedTaskId === task.id)
              .map((run) => run.id),
          ].filter((id): id is RunId => id !== undefined),
        ),
      ];
      const finalizedResult = yield* finalizeTerminalTaskReceipt({
        parentThreadId: task.threadId,
        task,
        childThreadId: task.childThreadId,
        childThread: loadedChild.thread,
        status: terminalStatus,
        terminalRun,
        terminalRunId,
        taskRunIds,
        taskContext,
      }).pipe(
        Effect.map((receipt) => ({ ok: true as const, receipt })),
        Effect.catchCause(() => Effect.succeed({ ok: false as const, receipt: undefined })),
      );
      receiptFinalized = !finalizedResult.ok
        ? false
        : finalizedResult.receipt === undefined
          ? "not_applicable"
          : completionReceiptCacheByTaskId.get(task.id)?.key === releaseKey;
    }
    let effectiveSummary = task.result ?? fallbackSummary;
    if (needsChildAssistantSummary && task.childThreadId !== null) {
      const derivedAssistantSummary = yield* deriveCompletedChildAssistantSummary(
        task,
        task.childThreadId,
        loadedFullChildControls,
      );
      if (derivedAssistantSummary !== undefined) {
        effectiveSummary = derivedAssistantSummary;
      }
    }
    yield* recordDelegatedReviewSimOutcome(
      store,
      task,
      taskContext,
      terminalStatus,
      terminalRunId,
      effectiveSummary,
    );
    if (taskContext?.checklistItemId === undefined && taskContext?.recordToScratchpad === undefined)
      return;
    yield* store.value
      .provide(
        settleTeamDelegatedTask(store.value.scope, {
          taskId: task.id,
          terminalRunId,
          terminalStatus,
          verbatimSummary: effectiveSummary,
          receiptFinalized,
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "OrchestratorMcpFailure" ? error : threadManagementFailure(error),
        ),
      );
    yield* markOwnedChecklistItemFailedAfterSettle(
      store,
      ownedChecklist,
      task.id,
      terminalStatus,
      effectiveSummary,
      task,
      terminalRun,
      loadedChild?.thread,
    );
  });

  const loadDelegatedTaskContext = Effect.fn("OrchestratorMcpService.loadDelegatedTaskContext")(
    function* (parentThreadId: ThreadId, taskId: NodeId) {
      const cached = delegatedTaskContextByTaskId.get(taskId);
      if (cached !== undefined && cached.receiptGitBaseline?.state !== "pending") return cached;
      const store = yield* resolveTeamScopeOption(parentThreadId);
      if (Option.isNone(store)) return cached;
      const persisted = yield* store.value
        .provide(
          withTeamDelegatedTaskRegistration(
            store.value.scope,
            readTeamDelegatedTaskContext(store.value.scope, taskId),
          ),
        )
        .pipe(Effect.catchCause(() => Effect.undefined));
      if (persisted !== undefined) {
        delegatedTaskContextByTaskId.set(taskId, persisted);
      }
      return persisted ?? cached;
    },
  );

  const releaseChildThreadReservations = Effect.fn(
    "OrchestratorMcpService.releaseChildThreadReservations",
  )(function* (parentThreadId: ThreadId, childThreadId: ThreadId) {
    const store = yield* resolveTeamScopeOption(parentThreadId);
    if (Option.isNone(store)) return true;
    return yield* Effect.uninterruptible(
      store.value.provide(releaseTeamReservationsByOwner(store.value.scope, childThreadId)).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    );
  });

  const finalizeTerminalTaskReceipt = Effect.fn(
    "OrchestratorMcpService.finalizeTerminalTaskReceipt",
  )(function* (input: {
    readonly parentThreadId: ThreadId;
    readonly task: OrchestrationV2Subagent;
    readonly childThreadId: ThreadId;
    readonly childThread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">;
    readonly status: OrchestratorMcpDelegateTaskResult["status"];
    readonly terminalRun: OrchestrationV2Run | undefined;
    readonly terminalRunId: RunId | undefined;
    readonly taskRunIds: ReadonlyArray<RunId>;
    readonly taskContext: TeamDelegatedTaskContext | undefined;
    readonly registrationHeld?: boolean;
  }): Effect.fn.Return<CompletionReceiptSummary | undefined, GitReceiptError> {
    const releaseKey = `${input.task.id}:${input.terminalRunId ?? "none"}:${input.status}`;
    if (!releasedReservationsTaskKeys.has(releaseKey)) {
      const released = yield* releaseChildThreadReservations(
        input.parentThreadId,
        input.childThreadId,
      );
      if (released) {
        releasedReservationsTaskKeys.add(releaseKey);
      }
    }

    const store = yield* resolveTeamScopeResult(input.parentThreadId, { strict: true }).pipe(
      Effect.mapError(
        () =>
          new GitReceiptError({
            message: "Unable to resolve the delegated receipt store.",
          }),
      ),
    );
    const persistFinalizedKey = Effect.fn("OrchestratorMcpService.persistFinalizedReceiptKey")(
      function* (
        terminalKey: string,
        sealed: boolean,
        hasWorktreeReceipt: boolean,
        knownContext: TeamDelegatedTaskContext | undefined,
      ) {
        if (Option.isNone(store)) return;
        const { scope, provide } = store.value;
        const persistError = new GitReceiptError({
          message: "Unable to persist the finalized delegated worktree receipt.",
        });
        let requiresPersistence = hasWorktreeReceipt || requiresWorktreeReceiptPatch(knownContext);
        const update = Effect.gen(function* () {
          const context = input.registrationHeld
            ? knownContext
            : (yield* readTeamDelegatedTaskBudgetHistory(scope)).find(
                (entry) => entry.taskId === input.task.id,
              );
          if (context === undefined) {
            if (requiresPersistence) return yield* persistError;
            return;
          }
          requiresPersistence ||= requiresWorktreeReceiptPatch(context);
          if (
            (context.receiptFinalizedKey === terminalKey && (!sealed || context.receiptSealed)) ||
            (!sealed && context.receiptSealed === true && context.receiptFinalizedKey !== undefined)
          ) {
            return;
          }
          yield* recordTeamDelegatedTaskContext(scope, {
            ...context,
            receiptFinalizedKey: terminalKey,
            ...(sealed ? { receiptSealed: true } : {}),
          });
        });
        const marked = yield* provide(
          input.registrationHeld ? update : withTeamDelegatedTaskRegistration(scope, update),
        ).pipe(Effect.result);
        if (requiresPersistence && Result.isFailure(marked)) {
          completionReceiptCacheByTaskId.delete(input.task.id);
          return yield* persistError;
        }
      },
    );

    const requiresSavedPatch = requiresWorktreeReceiptPatch;
    const readReceiptTaskContext =
      Option.isSome(store) && !input.registrationHeld
        ? store.value
            .provide(
              withTeamDelegatedTaskRegistration(
                store.value.scope,
                readTeamDelegatedTaskBudgetHistory(store.value.scope),
              ),
            )
            .pipe(
              Effect.map(
                (contexts) =>
                  contexts.find((context) => context.taskId === input.task.id) ?? input.taskContext,
              ),
            )
        : Effect.succeed(input.taskContext);
    const unreadableReceipt = new GitReceiptError({
      message: "Unable to read the finalized delegated receipt.",
    });
    const cached = completionReceiptCacheByTaskId.get(input.task.id);
    let prefetchedTaskContext: TeamDelegatedTaskContext | undefined;
    let hasPrefetchedTaskContext = false;
    const loadReceiptTaskContext = Effect.gen(function* () {
      if (hasPrefetchedTaskContext) return prefetchedTaskContext;
      prefetchedTaskContext = yield* readReceiptTaskContext;
      hasPrefetchedTaskContext = true;
      return prefetchedTaskContext;
    });
    if (Option.isSome(store)) {
      const persisted = yield* store.value
        .provide(listTeamCompletionReceiptRecords(store.value.scope, { strict: true }))
        .pipe(Effect.result);
      const persistedRecord = Result.isSuccess(persisted)
        ? persisted.success.find(
            ({ receipt, terminalKey, sealed }) =>
              receipt.taskId === input.task.id && (sealed === true || terminalKey === releaseKey),
          )
        : undefined;
      if (persistedRecord !== undefined) {
        if (persistedRecord.patchFile !== undefined) {
          const verified = yield* store.value
            .provide(verifyTeamCompletionReceiptPatch(store.value.scope, persistedRecord))
            .pipe(Effect.result);
          if (Result.isFailure(verified)) {
            completionReceiptCacheByTaskId.delete(input.task.id);
            return yield* unreadableReceipt;
          }
        }
        const hasPatch = hasSavedReceiptPatch(persistedRecord);
        let needsSavedPatch = requiresSavedPatch(input.taskContext) || hasPatch;
        if (!hasPatch) {
          const currentContext = yield* loadReceiptTaskContext.pipe(Effect.result);
          if (
            Result.isFailure(currentContext) ||
            requiresSavedPatch(input.taskContext) ||
            requiresSavedPatch(currentContext.success)
          ) {
            completionReceiptCacheByTaskId.delete(input.task.id);
            return yield* unreadableReceipt;
          }
        } else {
          const currentContext = yield* loadReceiptTaskContext.pipe(Effect.result);
          if (Result.isSuccess(currentContext)) {
            needsSavedPatch ||= requiresSavedPatch(currentContext.success);
          }
        }
        yield* persistFinalizedKey(
          persistedRecord.terminalKey ?? releaseKey,
          persistedRecord.sealed === true,
          hasPatch,
          input.taskContext,
        );
        completionReceiptCacheByTaskId.set(input.task.id, {
          key: releaseKey,
          receipt: persistedRecord.receipt,
          requiresSavedPatch: needsSavedPatch,
        });
        if (persistedRecord.terminalKey === releaseKey) {
          yield* recordDelegatedReceiptSimOutcome(
            input.task,
            persistedRecord.receipt,
            input.terminalRun,
            persistedRecord.receipt.ownerRole ?? input.taskContext?.ownerRole,
          );
        }
        return persistedRecord.receipt;
      }
      if (Result.isFailure(persisted)) {
        completionReceiptCacheByTaskId.delete(input.task.id);
        return yield* unreadableReceipt;
      }
    } else if (cached?.key === releaseKey) {
      return cached.receipt;
    }
    const taskContext = yield* loadReceiptTaskContext.pipe(
      Effect.mapError(
        () =>
          new GitReceiptError({
            message: "Unable to read or decode the delegated worktree receipt baseline.",
          }),
      ),
    );
    const needsSavedPatch =
      requiresSavedPatch(input.taskContext) ||
      requiresSavedPatch(taskContext) ||
      (cached?.key === releaseKey && cached.requiresSavedPatch);

    if (
      needsSavedPatch &&
      (cached?.key === releaseKey ||
        taskContext?.receiptSealed === true ||
        taskContext?.receiptFinalizedKey === releaseKey)
    ) {
      completionReceiptCacheByTaskId.delete(input.task.id);
      return yield* unreadableReceipt;
    }
    if (cached?.key === releaseKey) {
      return cached.receipt;
    }

    const childWorktree = input.childThread.worktreePath?.trim();
    const baseline = taskContext?.receiptGitBaseline;
    if (baseline?.state === "pending") {
      return yield* new GitReceiptError({
        message: "The delegated worktree receipt baseline was not captured.",
      });
    }
    if (baseline?.state === "aborted_before_release") {
      return undefined;
    }
    const capturedBaseline = baseline?.state === "captured" ? baseline : undefined;
    if (capturedBaseline !== undefined && !childWorktree) {
      return yield* new GitReceiptError({
        message: "The delegated worktree is unavailable for receipt comparison.",
      });
    }
    const delta =
      capturedBaseline !== undefined && childWorktree
        ? yield* compareDelegatedTaskGitBaseline(gitDriver.execute, childWorktree, capturedBaseline)
        : undefined;
    const contextRoot = taskContext?.root?.trim();
    const fallbackProjectRoot =
      childWorktree && childWorktree.length > 0
        ? undefined
        : contextRoot && contextRoot.length > 0
          ? undefined
          : input.childThread.projectId !== undefined
            ? yield* projects.getById(input.childThread.projectId).pipe(
                Effect.map((opt) => Option.getOrUndefined(opt)?.workspaceRoot?.trim()),
                Effect.catchCause(() => Effect.undefined),
              )
            : undefined;
    const rawRoot =
      childWorktree && childWorktree.length > 0
        ? childWorktree
        : contextRoot && contextRoot.length > 0
          ? contextRoot
          : fallbackProjectRoot && fallbackProjectRoot.length > 0
            ? fallbackProjectRoot
            : undefined;
    if (rawRoot === undefined) {
      return undefined;
    }
    const receiptRoot = delta?.root ?? normalizeProjectPathForDispatch(rawRoot);
    if (receiptRoot.length === 0) {
      return undefined;
    }

    const checklistItemId = taskContext?.checklistItemId?.trim();
    const checklistVerifyCmd =
      checklistItemId !== undefined && checklistItemId.length > 0 && Option.isSome(store)
        ? yield* store.value.provide(readFullTeamScratchpad(input.parentThreadId)).pipe(
            Effect.map(
              (full) => full.checklist.find((item) => item.id === checklistItemId)?.verifyCmd,
            ),
            Effect.catchCause(() => Effect.undefined),
          )
        : undefined;

    const headSha = yield* gitDriver.resolveCommit({ cwd: receiptRoot, revision: "HEAD" }).pipe(
      Effect.map((resolved) => {
        const trimmed = resolved.commitSha.trim();
        return trimmed.length > 0 ? trimmed : null;
      }),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    const rawBaseSha = taskContext?.baseSha?.trim();
    const baseSha = capturedBaseline?.head ?? (rawBaseSha ? rawBaseSha : null);

    const receiptTurnItems = yield* threadManagement
      .getThreadRecords(input.childThreadId, ["turnItems"], {
        ...(input.taskRunIds.length > 0 ? { turnItemRunIds: input.taskRunIds } : {}),
        turnItemTypes: ["command_execution", "file_change", "dynamic_tool"],
      })
      .pipe(
        Effect.map((records) => records.turnItems),
        Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<OrchestrationV2TurnItem>)),
      );

    const evidence = delegatedRoleEvidence(input.task);
    const ownerRole =
      input.task.assignedRole ??
      taskContext?.ownerRole ??
      normalizeDelegatedOwnerRole(evidence.role);
    const readOnlyPrecheck = filterReadOnlyDelegatedReceiptFiles({
      role: ownerRole,
      prompt: evidence.prompt,
      turnItems: receiptTurnItems,
    });

    let files: ReadonlyArray<string>;
    let additions = 0;
    let deletions = 0;
    if (readOnlyPrecheck.suppressed) {
      files = [];
    } else if (delta !== undefined) {
      files = delta.files;
      additions = delta.additions;
      deletions = delta.deletions;
    } else {
      const gitDiff =
        baseSha === null
          ? null
          : yield* gitDriver
              .execute({
                operation: "OrchestratorMcpService.completionReceiptDiff",
                cwd: receiptRoot,
                args: [
                  "-c",
                  "core.quotePath=false",
                  "--no-optional-locks",
                  "diff",
                  "--numstat",
                  "--no-renames",
                  baseSha,
                  "--",
                ],
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.flatMap((diffOut) =>
                  Number(diffOut.exitCode) !== 0
                    ? Effect.succeed(null)
                    : gitDriver
                        .execute({
                          operation: "OrchestratorMcpService.completionReceiptUntracked",
                          cwd: receiptRoot,
                          args: [
                            "-c",
                            "core.quotePath=false",
                            "--no-optional-locks",
                            "ls-files",
                            "--others",
                            "--exclude-standard",
                          ],
                          allowNonZeroExit: true,
                        })
                        .pipe(
                          Effect.map((untrackedOut) => ({
                            numstatStdout: diffOut.stdout,
                            untrackedStdout:
                              Number(untrackedOut.exitCode) === 0 ? untrackedOut.stdout : "",
                          })),
                          Effect.catchCause(() =>
                            Effect.succeed({ numstatStdout: diffOut.stdout, untrackedStdout: "" }),
                          ),
                        ),
                ),
                Effect.catchCause(() => Effect.succeed(null)),
              );

      if (gitDiff !== null) {
        const parsed = parseGitNumstatOutput(gitDiff.numstatStdout, receiptRoot);
        const callFs = yield* Effect.serviceOption(FileSystem.FileSystem);
        const callPath = yield* Effect.serviceOption(Path.Path);
        const fsOpt = Option.orElse(callFs, () => layerFileSystem);
        const pathOpt = Option.orElse(callPath, () => layerPath);
        for (const rawUntracked of gitDiff.untrackedStdout.split(/\r?\n/)) {
          const normalized = normalizeReceiptFileEntry(receiptRoot, rawUntracked);
          if (normalized === null || parsed.files.has(normalized)) continue;
          let untrackedLines = 0;
          if (Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
            untrackedLines = yield* fsOpt.value
              .readFileString(pathOpt.value.join(receiptRoot, normalized))
              .pipe(
                Effect.map((text) =>
                  text.length === 0
                    ? 0
                    : text.endsWith("\n")
                      ? text.split("\n").length - 1
                      : text.split("\n").length,
                ),
                Effect.catchCause(() => Effect.succeed(0)),
              );
          }
          parsed.files.set(normalized, { additions: untrackedLines, deletions: 0 });
        }
        files = [...parsed.files.keys()].toSorted();
        for (const stat of parsed.files.values()) {
          additions += stat.additions;
          deletions += stat.deletions;
        }
      } else {
        const fallback = extractFallbackFilesFromTurnItems(receiptTurnItems, receiptRoot);
        files = fallback.files;
        additions = fallback.additions;
        deletions = fallback.deletions;
      }
    }
    if (!readOnlyPrecheck.suppressed) {
      const filteredReceipt = filterReadOnlyDelegatedReceiptFiles({
        role: ownerRole,
        prompt: evidence.prompt,
        files,
        additions,
        deletions,
        turnItems: receiptTurnItems,
      });
      files = filteredReceipt.files;
      additions = filteredReceipt.additions;
      deletions = filteredReceipt.deletions;
    }

    const extractedChecks = extractChecksFromTurnItems(
      receiptTurnItems,
      receiptRoot,
      files,
      checklistVerifyCmd,
    );
    const checks = extractedChecks.checks;
    const receiptStatus: CompletionReceiptSummary["status"] = deriveCompletionReceiptStatus({
      terminalStatus: input.status,
      fileCount: files.length,
      recorded: extractedChecks.recorded,
      finalEditEpoch: extractedChecks.finalEditEpoch,
    });
    const completedAt = DateTime.formatIso(
      input.terminalRun?.completedAt ?? input.task.completedAt ?? (yield* DateTime.now),
    );
    const receipt: CompletionReceiptSummary = {
      id: `rcpt_${input.task.id}`,
      taskId: input.task.id,
      childThreadId: input.childThreadId,
      ...(checklistItemId !== undefined && checklistItemId.length > 0 ? { checklistItemId } : {}),
      ...(ownerRole !== undefined ? { ownerRole } : {}),
      baseSha,
      headSha,
      root: receiptRoot,
      files: [...files],
      additions: Math.max(0, Math.trunc(additions)),
      deletions: Math.max(0, Math.trunc(deletions)),
      status: receiptStatus,
      checks: [...checks],
      finalEditEpoch: extractedChecks.finalEditEpoch,
      completedAt,
    };
    const persisted = Option.isSome(store)
      ? yield* store.value
          .provide(
            recordTeamCompletionReceipt(store.value.scope, receipt, {
              terminalKey: releaseKey,
              ...(delta !== undefined
                ? { patch: readOnlyPrecheck.suppressed ? "" : delta.patch }
                : {}),
            }),
          )
          .pipe(Effect.result)
      : undefined;
    if (delta !== undefined && persisted?._tag !== "Success") {
      return yield* new GitReceiptError({
        message: "Unable to persist the finalized delegated worktree receipt.",
      });
    }
    const finalized = persisted?._tag === "Success" ? persisted.success : undefined;
    if (finalized !== undefined) {
      yield* recordDelegatedReceiptSimOutcome(input.task, finalized, input.terminalRun, ownerRole);
      yield* persistFinalizedKey(releaseKey, false, delta !== undefined, taskContext);
    }
    if (finalized !== undefined || Option.isNone(store)) {
      completionReceiptCacheByTaskId.set(input.task.id, {
        key: releaseKey,
        receipt: finalized ?? receipt,
        requiresSavedPatch:
          delta !== undefined ||
          requiresSavedPatch(input.taskContext) ||
          requiresSavedPatch(taskContext),
      });
    }
    return finalized ?? receipt;
  });

  const acquireLeafInspectorDispatchSlot = (
    parentThreadId: ThreadId,
  ): Effect.Effect<boolean, OrchestratorMcpFailure> =>
    SynchronizedRef.modifyEffect(leafInspectorDispatchReservations, (reserved) =>
      threadManagement.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const reservedCount = reserved.get(parentThreadId) ?? 0;
          const activeCount = countActiveLeafInspectorChildren(subagents);
          if (reservedCount + activeCount >= maxActiveLeafInspectors) {
            return [false, reserved] as const;
          }
          const next = new Map(reserved);
          next.set(parentThreadId, reservedCount + 1);
          return [true, next] as const;
        }),
        Effect.mapError(() =>
          failure(
            "orchestration_error",
            "Unable to verify active leaf Inspector delegates for delegate_task.",
          ),
        ),
      ),
    );

  const releaseLeafInspectorDispatchSlot = (parentThreadId: ThreadId) =>
    SynchronizedRef.update(leafInspectorDispatchReservations, (reserved) => {
      const next = new Map(reserved);
      const nextCount = (reserved.get(parentThreadId) ?? 0) - 1;
      if (nextCount <= 0) next.delete(parentThreadId);
      else next.set(parentThreadId, nextCount);
      return next;
    });

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const selection = resolveProjectSettings(settings, project.id, project).settings
      .defaultModelSelection;
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const secretRequests = yield* SecretRequests.SecretRequests;

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    });

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const safeDateTimeMillis = (value: DateTime.Utc | null | undefined): number | undefined => {
    if (value === null || value === undefined) return undefined;
    try {
      return DateTime.toEpochMillis(value);
    } catch {
      return undefined;
    }
  };

  const delegationBudgetReadFailure = (error: unknown) =>
    failure(
      "orchestration_error",
      `Unable to verify the delegation budget. Retry delegate_task after the underlying data is readable. ${errorMessage(error)}`,
    );

  type ChildReviewRead<E> = <A, B, SourceError>(
    read: Effect.Effect<A, SourceError>,
    fallback: B,
  ) => Effect.Effect<A | B, E>;

  const readChildReviewBestEffort: ChildReviewRead<never> = (read, fallback) =>
    read.pipe(Effect.catchCause(() => Effect.succeed(fallback)));

  const readChildReviewForBudget: ChildReviewRead<OrchestratorMcpFailure> = (read) =>
    read.pipe(Effect.mapError(delegationBudgetReadFailure));

  const loadChildReviewTurnContent = Effect.fn("OrchestratorMcpService.loadChildReviewTurnContent")(
    function* <E>(
      subagent: OrchestrationV2Subagent,
      childControls: Pick<
        OrchestrationV2ThreadProjection,
        | "thread"
        | "runs"
        | "messages"
        | "contextTransfers"
        | "subagents"
        | "providerThreads"
        | "providerTurns"
        | "runtimeRequests"
        | "nodes"
      >,
      readChild: ChildReviewRead<E>,
    ) {
      const childThreadId = subagent.childThreadId;
      if (childThreadId === null) {
        return {
          rootFailureMessage: undefined,
          fallbackErrorItem: undefined,
          derivedText: undefined,
          fallbackAssistantItem: undefined,
        };
      }
      const childRun = delegatedTaskRun(childControls, subagent);
      const progress = delegatedTaskProgress(childControls);
      const followupRuns =
        childRun?.delegatedTaskId === subagent.id
          ? delegatedTaskRuns(childControls, subagent.id)
          : undefined;
      const taskResultRun =
        followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
      const terminalRun = latestTerminalResultRun(childControls, childRun, undefined);
      const reportRuns =
        taskResultRun !== undefined ? delegatedTaskReportRuns(childControls, taskResultRun) : [];
      const failedChildRuns = childControls.runs.filter((run) => run.status === "failed");
      const resultRunIds = [
        ...new Set(
          [
            taskResultRun?.id,
            terminalRun?.id,
            childRun?.id,
            ...reportRuns.map((run) => run.id),
          ].filter((id): id is RunId => id !== undefined),
        ),
      ];
      const turnItemRunIds =
        failedChildRuns.length === 0
          ? resultRunIds
          : [...new Set([...resultRunIds, ...failedChildRuns.map((run) => run.id)])];
      const resultRecords = yield* readChild(
        threadManagement.getThreadRecords(childThreadId, ["messages", "turnItems"], {
          messageRoles: ["assistant"],
          ...(resultRunIds.length > 0 ? { messageRunIds: resultRunIds } : {}),
          ...(turnItemRunIds.length > 0
            ? { turnItemRunIds, turnItemOrdinalTypes: subagentReportToolTypes }
            : {}),
          turnItemTypes: subagentResultTurnItemTypes,
        }),
        emptySubagentResultRecords,
      );
      const targetRun = taskResultRun ?? terminalRun ?? childRun;
      const rootFailureMessage =
        targetRun !== undefined
          ? latestRootProviderFailure(targetRun, resultRecords.turnItems)?.message.trim()
          : undefined;
      const fallbackErrorItem = resultRecords.turnItems.findLast(
        (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
          item.type === "error" && item.failure.message.trim().length > 0,
      );
      const childProjection = {
        ...childControls,
        messages: [...childControls.messages, ...resultRecords.messages],
        turnItems: resultRecords.turnItems,
        lastTurnItemOrdinals: resultRecords.lastTurnItemOrdinals,
      };
      const derivedText =
        targetRun !== undefined
          ? subagentResultForRun(
              { ...childProjection, runs: targetRun.id === taskResultRun?.id ? reportRuns : [] },
              targetRun,
            ).text?.trim()
          : undefined;
      const fallbackAssistantItem = resultRecords.turnItems.findLast(
        (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
          item.type === "assistant_message" && item.text.trim().length > 0,
      );
      return {
        rootFailureMessage,
        fallbackErrorItem,
        derivedText,
        fallbackAssistantItem,
      };
    },
  );

  const deriveCompletedChildAssistantSummary = Effect.fn(
    "OrchestratorMcpService.deriveCompletedChildAssistantSummary",
  )(function* (
    subagent: OrchestrationV2Subagent,
    childThreadId: ThreadId,
    preloadedControls?: Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "messages"
      | "contextTransfers"
      | "subagents"
      | "providerThreads"
      | "providerTurns"
      | "runtimeRequests"
      | "nodes"
    >,
  ) {
    const childControls =
      preloadedControls ??
      (yield* threadManagement
        .getThreadRecords(
          childThreadId,
          [
            "runs",
            "messages",
            "contextTransfers",
            "subagents",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "nodes",
          ],
          { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
        )
        .pipe(Effect.catchCause(() => Effect.undefined)));
    if (childControls === undefined) return undefined;
    const content = yield* loadChildReviewTurnContent(
      subagent,
      childControls,
      readChildReviewBestEffort,
    );
    const derived = content.derivedText?.trim();
    if (derived !== undefined && derived.length > 0) return derived;
    const fallback = content.fallbackAssistantItem?.text.trim();
    return fallback !== undefined && fallback.length > 0 ? fallback : undefined;
  });

  const extractChildReviewFailureDetail = Effect.fn(
    "OrchestratorMcpService.extractChildReviewFailureDetail",
  )(function* <E>(
    subagent: OrchestrationV2Subagent,
    childControls: Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "messages"
      | "contextTransfers"
      | "subagents"
      | "providerThreads"
      | "providerTurns"
      | "runtimeRequests"
      | "nodes"
    >,
    status: "completed" | "failed" | "interrupted",
    readChild: ChildReviewRead<E>,
  ) {
    if (subagent.childThreadId === null) {
      return (
        subagent.result?.trim() ||
        `Delegated review task ${subagent.id} ended with status "${status}".`
      );
    }
    const { rootFailureMessage, fallbackErrorItem, derivedText, fallbackAssistantItem } =
      yield* loadChildReviewTurnContent(subagent, childControls, readChild);
    if (status === "completed") {
      return (
        subagent.result?.trim() ||
        derivedText ||
        fallbackAssistantItem?.text.trim() ||
        rootFailureMessage ||
        fallbackErrorItem?.failure.message.trim() ||
        `Delegated review task ${subagent.id} ended with status "${status}".`
      );
    }
    return (
      subagent.result?.trim() ||
      rootFailureMessage ||
      fallbackErrorItem?.failure.message.trim() ||
      derivedText ||
      fallbackAssistantItem?.text.trim() ||
      `Delegated review task ${subagent.id} ended with status "${status}".`
    );
  });

  const resolveProjectedSubagentRetryOutcome = Effect.fn(
    "OrchestratorMcpService.resolveProjectedSubagentRetryOutcome",
  )(function* <E>(
    subagent: OrchestrationV2Subagent,
    readChild: ChildReviewRead<E>,
    receipt?: CompletionReceiptSummary,
  ): Effect.fn.Return<
    {
      readonly outcome: ReviewDelegationAttemptRecord["outcome"];
      readonly timestampMs: number;
      readonly verdict?: "pass" | "fail" | undefined;
      readonly failureDetail?: string | undefined;
    },
    E
  > {
    const baseTimestampMs =
      safeDateTimeMillis(subagent.completedAt) ??
      safeDateTimeMillis(subagent.startedAt) ??
      safeDateTimeMillis(subagent.updatedAt) ??
      0;
    const loadChildReviewControls = () =>
      subagent.childThreadId === null
        ? Effect.succeed(null)
        : readChild(
            threadManagement.getThreadRecords(
              subagent.childThreadId,
              [
                "runs",
                "messages",
                "contextTransfers",
                "subagents",
                "providerThreads",
                "providerTurns",
                "runtimeRequests",
                "nodes",
              ],
              { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
            ),
            null,
          );
    const classifyCompletedOutcome = (summary: string, timestampMs: number) => {
      const parsedVerdict = parseReviewVerdict(summary);
      const verdict = parsedVerdict === "unknown" ? undefined : parsedVerdict;
      if (verdict === "fail" || receipt?.status === "failed") {
        return {
          outcome: "completed_fail" as const,
          timestampMs,
          verdict,
          failureDetail:
            summary.length > 0
              ? summary
              : receipt?.status === "failed"
                ? `Review completion receipt ${receipt.id} failed.`
                : `Delegated review task ${subagent.id} returned FAIL.`,
        };
      }
      return { outcome: "completed_pass" as const, timestampMs, verdict };
    };
    if (subagent.status === "cancelled" || subagent.cancelledRunId !== undefined) {
      return { outcome: "cancelled", timestampMs: baseTimestampMs };
    }
    if (subagent.status === "completed") {
      const directResult = subagent.result?.trim() ?? "";
      const summary =
        directResult.length > 0
          ? directResult
          : yield* loadChildReviewControls().pipe(
              Effect.flatMap((controls) =>
                controls === null
                  ? Effect.succeed("")
                  : extractChildReviewFailureDetail(subagent, controls, "completed", readChild),
              ),
            );
      return classifyCompletedOutcome(summary, baseTimestampMs);
    }
    if (subagent.status === "failed" || subagent.status === "interrupted") {
      const directResult = subagent.result?.trim();
      if (directResult !== undefined && directResult.length > 0) {
        return {
          outcome: "crashed",
          timestampMs: baseTimestampMs,
          failureDetail: directResult,
        };
      }
      if (subagent.childThreadId === null) {
        return {
          outcome: "crashed",
          timestampMs: baseTimestampMs,
          failureDetail: `Delegated review task ${subagent.id} ended with status "${subagent.status}".`,
        };
      }
      const childControls = yield* loadChildReviewControls();
      const detail =
        childControls === null
          ? `Delegated review task ${subagent.id} ended with status "${subagent.status}".`
          : yield* extractChildReviewFailureDetail(
              subagent,
              childControls,
              subagent.status,
              readChild,
            );
      return {
        outcome: "crashed",
        timestampMs: baseTimestampMs,
        failureDetail: detail,
      };
    }
    if (subagent.childThreadId === null) {
      return { outcome: "active", timestampMs: baseTimestampMs };
    }
    const childControls = yield* loadChildReviewControls();
    if (childControls === null || !Array.isArray(childControls.runs)) {
      return { outcome: "active", timestampMs: baseTimestampMs };
    }
    const childRun = delegatedTaskRun(childControls, subagent);
    const progress = delegatedTaskProgress(childControls);
    const followupRuns =
      childRun?.delegatedTaskId === subagent.id
        ? delegatedTaskRuns(childControls, subagent.id)
        : undefined;
    const taskResultRun =
      followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const hasActiveChildRun = childControls.runs.some(ThreadManagementService.isActiveRun);
    const hasQueuedChildRun = childControls.runs.some(
      (run) => run.status === "queued" && run.queueHeld !== true,
    );
    const heldForRestart =
      taskWorkState === "result_available" &&
      (yield* readChild(
        Effect.suspend(() =>
          threadManagement.delegatedTaskResultPending(
            subagent.childThreadId!,
            childRun?.delegatedTaskId,
          ),
        ),
        false,
      ));
    if (hasActiveChildRun || hasQueuedChildRun || heldForRestart) {
      return { outcome: "active", timestampMs: baseTimestampMs };
    }
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const terminalRun = latestTerminalResultRun(childControls, childRun, undefined);
    const terminalTimestampMs =
      safeDateTimeMillis(terminalRun?.completedAt) ??
      safeDateTimeMillis(taskResultRun?.completedAt) ??
      baseTimestampMs;
    if (runStatus === "completed") {
      const directResult = subagent.result?.trim() ?? "";
      const summary =
        directResult.length > 0
          ? directResult
          : yield* extractChildReviewFailureDetail(subagent, childControls, "completed", readChild);
      return classifyCompletedOutcome(summary, terminalTimestampMs);
    }
    if (runStatus === "cancelled") {
      return { outcome: "cancelled", timestampMs: terminalTimestampMs };
    }
    if (runStatus === "failed" || runStatus === "interrupted") {
      const detail = yield* extractChildReviewFailureDetail(
        subagent,
        childControls,
        runStatus,
        readChild,
      );
      return {
        outcome: "crashed",
        timestampMs: terminalTimestampMs,
        failureDetail: detail,
      };
    }
    return { outcome: "active", timestampMs: baseTimestampMs };
  });

  const isOwnedTask = (
    task: OrchestrationV2Subagent | undefined,
    threadId: ThreadId,
    taskId: NodeId,
  ): task is OrchestrationV2Subagent =>
    task?.id === taskId && task.threadId === threadId && task.origin === "app_owned";

  const resolveChecklistItemIdFromHandoffs = Effect.fn(
    "OrchestratorMcpService.resolveChecklistItemIdFromHandoffs",
  )(function* <E>(
    handoffIds: ReadonlyArray<NodeId> | undefined,
    options: {
      readonly parentThreadId: ThreadId;
      readonly readContext: (
        taskId: NodeId,
      ) => Effect.Effect<TeamDelegatedTaskContext | undefined, E>;
      readonly resolveSubagent: (
        taskId: NodeId,
      ) => Effect.Effect<OrchestrationV2Subagent | undefined, OrchestratorMcpFailure>;
      readonly receipts?: ReadonlyArray<CompletionReceiptSummary> | undefined;
      readonly initialVisited?: ReadonlyArray<NodeId> | undefined;
    },
  ): Effect.fn.Return<string | undefined, E | OrchestratorMcpFailure> {
    if (handoffIds === undefined || handoffIds.length === 0) return undefined;
    const visited = new Set<NodeId>(options.initialVisited ?? []);
    const queue: Array<NodeId> = [...handoffIds];
    const primaryIds: Array<string> = [];
    const fallbackIds: Array<string> = [];
    while (queue.length > 0) {
      const handoffId = queue.shift()!;
      if (visited.has(handoffId)) continue;
      visited.add(handoffId);
      const handoffSubagent = yield* options.resolveSubagent(handoffId);
      if (!isOwnedTask(handoffSubagent, options.parentThreadId, handoffId)) continue;
      const handoffCtx = yield* options.readContext(handoffId);
      const handoffReceipt = options.receipts?.find((entry) => entry.taskId === handoffId);
      const handoffBrief = yield* readDelegatedTaskBrief(handoffId);
      const handoffIdentity = historicalTaskIdentity(
        handoffBrief,
        handoffCtx?.ownerRole ?? handoffReceipt?.ownerRole,
        handoffSubagent,
      );
      const readOnlyOrReview = isReadOnlyOrReviewHandoff({
        ownerRole: handoffIdentity.role,
        prompt: handoffIdentity.prompt,
        title: handoffIdentity.title,
      });
      const itemId =
        handoffCtx?.checklistItemId?.trim() || handoffReceipt?.checklistItemId?.trim() || undefined;
      if (itemId !== undefined) {
        (readOnlyOrReview ? fallbackIds : primaryIds).push(itemId);
      } else if (
        handoffCtx?.handoffTaskIds !== undefined &&
        (readOnlyOrReview ||
          classifyChecklistReview({
            ownerRole: handoffIdentity.role,
            fixForReviewTaskId: handoffCtx.fixForReviewTaskId,
            task: handoffIdentity.prompt,
            title: handoffIdentity.title,
          }).isImplementation)
      ) {
        for (const nestedId of handoffCtx.handoffTaskIds) {
          if (!visited.has(nestedId)) queue.push(nestedId);
        }
      }
    }
    return primaryIds.length > 0
      ? resolveUniqueChecklistItemId(primaryIds)
      : resolveUniqueChecklistItemId(fallbackIds);
  });

  const readDelegatedTaskContextUnlocked = Effect.fn(
    "OrchestratorMcpService.readDelegatedTaskContextUnlocked",
  )(function* (store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>, taskId: NodeId) {
    const cached = delegatedTaskContextByTaskId.get(taskId);
    if (cached !== undefined) return cached;
    if (Option.isNone(store)) return undefined;
    const { scope, provide } = store.value;
    const context = yield* provide(readTeamDelegatedTaskContext(scope, taskId));
    if (context !== undefined) delegatedTaskContextByTaskId.set(taskId, context);
    return context;
  });

  const loadDelegationBudgetContexts = Effect.fn(
    "OrchestratorMcpService.loadDelegationBudgetContexts",
  )(function* ({
    scope,
    provide,
  }: Option.Option.Value<Effect.Success<ReturnType<typeof resolveTeamScopeOption>>>) {
    const contexts = yield* provide(readTeamDelegatedTaskBudgetHistory(scope)).pipe(
      Effect.mapError(delegationBudgetReadFailure),
    );
    return new Map(contexts.map((context) => [context.taskId, context]));
  });

  const resolveDelegationBudgetItemId = Effect.fn(
    "OrchestratorMcpService.resolveDelegationBudgetItemId",
  )(function* (
    parentThreadId: ThreadId,
    store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
    input: {
      readonly checklistItemId: string | undefined;
      readonly handoffTaskIds: ReadonlyArray<NodeId> | undefined;
      readonly classification: ReturnType<typeof classifyChecklistReview>;
      readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
    },
  ) {
    if (
      input.checklistItemId !== undefined ||
      input.handoffTaskIds === undefined ||
      Option.isNone(store) ||
      (!input.classification.countsAsReview && !input.classification.isImplementation)
    ) {
      return input.checklistItemId;
    }
    const subagents =
      input.subagents ?? (yield* loadThreadRecords(parentThreadId, ["subagents"])).subagents;
    const tasks = new Map(subagents.map((task) => [task.id, task]));
    const { scope, provide } = store.value;
    const contexts = yield* loadDelegationBudgetContexts(store.value);
    return yield* resolveChecklistItemIdFromHandoffs(input.handoffTaskIds, {
      parentThreadId,
      readContext: (id) => Effect.succeed(contexts.get(id)),
      resolveSubagent: (id) => Effect.succeed(tasks.get(id)),
      receipts: yield* provide(listTeamCompletionReceipts(scope)).pipe(
        Effect.mapError(delegationBudgetReadFailure),
      ),
    });
  });

  const readDelegationChecklist = ({
    scope,
    provide,
  }: Option.Option.Value<Effect.Success<ReturnType<typeof resolveTeamScopeOption>>>) =>
    provide(readTeamChecklist(scope, { strict: true })).pipe(
      Effect.mapError(delegationBudgetReadFailure),
    );

  const checklistBudgetUsage = Effect.fn("OrchestratorMcpService.checklistBudgetUsage")(function* (
    parentThreadId: ThreadId,
    store: Option.Option.Value<Effect.Success<ReturnType<typeof resolveTeamScopeOption>>>,
    checklistItemId: string,
    kind: "review" | "fix" | "extension",
    providedSubagents?: ReadonlyArray<OrchestrationV2Subagent>,
  ) {
    const isReview = kind === "review";
    const { scope, provide } = store;
    const subagents =
      providedSubagents ?? (yield* loadThreadRecords(parentThreadId, ["subagents"])).subagents;
    const tasks = new Map(
      subagents
        .filter((task) => task.origin === "app_owned" && task.threadId === parentThreadId)
        .map((task) => [task.id, task]),
    );
    const contexts = yield* loadDelegationBudgetContexts(store);
    const readContext = (taskId: NodeId) => Effect.succeed(contexts.get(taskId));
    let receipts: ReadonlyArray<CompletionReceiptSummary> | undefined;
    const verdicts: Array<Parameters<typeof countImplementationFixes>[0][number]> = [];
    const implementations: Array<Parameters<typeof countImplementationFixes>[1][number]> = [];
    const attempts: ReviewDelegationAttemptRecord[] = [];
    let reviewCount = 0;
    for (const task of tasks.values()) {
      const context = contexts.get(task.id);
      if (context === undefined) continue;
      if (context.checklistItemId === undefined && context.handoffTaskIds?.length) {
        receipts ??= yield* provide(listTeamCompletionReceipts(scope)).pipe(
          Effect.mapError(delegationBudgetReadFailure),
        );
      }
      const taskItemId =
        context.checklistItemId ??
        (yield* resolveChecklistItemIdFromHandoffs(context.handoffTaskIds, {
          parentThreadId,
          readContext,
          resolveSubagent: (id) => Effect.succeed(tasks.get(id)),
          receipts,
          initialVisited: [task.id],
        }));
      if (taskItemId !== checklistItemId) continue;
      const { countsAsReview, suppliesVerdict, isImplementation } = classifyChecklistReview({
        ownerRole: task.assignedRole ?? context.ownerRole,
        fixForReviewTaskId: context.fixForReviewTaskId,
        task: task.prompt,
        title: task.title,
      });
      if (countsAsReview || (!isReview && suppliesVerdict)) {
        const result = yield* resolveProjectedSubagentRetryOutcome(task, readChildReviewForBudget);
        if (kind === "extension" && countsAsReview) {
          attempts.push({
            ...result,
            taskId: task.id,
            diffFingerprint:
              !suppliesVerdict || result.verdict === undefined || task.remoteChild !== undefined
                ? undefined
                : context.reviewDiffFingerprint,
            projectionIndex: attempts.length,
          });
        }
        // Active reviews reserve a slot until they finish, crash, or are cancelled.
        if (countsAsReview && result.outcome !== "crashed" && result.outcome !== "cancelled") {
          reviewCount += 1;
        }
        if (suppliesVerdict && result.verdict !== undefined) {
          verdicts.push({
            taskId: task.id,
            timestampMs: result.timestampMs,
            verdict: result.verdict,
          });
        }
      } else if (!isReview && isImplementation) {
        const { outcome } = yield* resolveProjectedSubagentRetryOutcome(
          task,
          readChildReviewForBudget,
        );
        implementations.push({
          taskId: task.id,
          outcome,
          dispatchedAtMs:
            safeDateTimeMillis(task.startedAt) ?? safeDateTimeMillis(task.updatedAt) ?? 0,
          fixForReviewTaskId: context.fixForReviewTaskId,
        });
      }
    }

    return {
      reviewCount,
      fixes: countImplementationFixes(verdicts, implementations),
      attempts,
      tasks,
      contexts,
    };
  });

  function checklistCapSlotUsage(
    item: TeamScratchpadChecklistItem,
    { reviewCount, fixes }: Effect.Success<ReturnType<typeof checklistBudgetUsage>>,
  ) {
    const limits = checklistDelegationLimits(item);
    return {
      reviews: { used: reviewCount, limit: limits.review },
      fixes: { used: fixes.count, limit: limits.fix },
    };
  }

  const quoteChecklistItemId = (id: string) => JSON.stringify(id);

  function checklistCapGuidance(item: TeamScratchpadChecklistItem, kind: "review" | "fix") {
    if (item.capRequest?.status === "pending") {
      return "A cap request is pending. Wait for the operator's decision in Mission Control before retrying delegate_task.";
    }
    if (item.capRequest?.status === "declined") {
      return "The operator declined the request. Split or revise the checklist item with the operator.";
    }
    const used = item.capExtensions?.length ?? 0;
    const ceiling = reachedChecklistCapExtensionLimit(used, item.capExtensionLimit);
    const headroom = checklistDelegationHeadroom(item);
    const id = quoteChecklistItemId(item.id);
    const stale =
      item.capRequest?.status === "stale" ? "Reread the checklist before proposing again. " : "";
    if (ceiling !== undefined) {
      if (
        kind === "fix" &&
        headroom.fix > 0 &&
        used === ceiling &&
        Number.isSafeInteger(ceiling + 1)
      ) {
        return (
          stale +
          `The extension limit is exhausted (${used}/${ceiling}). The active lead may request one fix via ec_checklist(action: "extend_cap", checklistItemId: ${id}, additionalFixRounds: 1, additionalReviewRounds: 0, reason: "<remaining finding>"). Retry delegate_task on granted. On awaiting_user, wait for Mission Control.`
        );
      }
      return `It has reached the maximum of ${ceiling} cap extensions for this request. The active lead cannot override this limit. Split or revise the checklist item.`;
    }
    if (headroom[kind] === 0) {
      return `The total ${kind} ceiling is exhausted. Split or revise the checklist item.`;
    }
    if (used === 0 && item.capRequest === undefined) {
      return `The active lead may request up to ${headroom.review} review and ${headroom.fix} fix rounds via ec_checklist(action: "extend_cap", checklistItemId: ${id}, reason: "<progress summary>"). Outside Full access, the lead may self-extend once when the server verifies exhaustion and concrete progress without repeating errors. Retry delegate_task on granted. On awaiting_user, escalate to Mission Control and wait.`;
    }
    return (
      stale +
      `The active lead may request up to ${headroom.review} review and ${headroom.fix} fix rounds via ec_checklist(action: "extend_cap", checklistItemId: ${id}, reason: "<reason>"). Retry delegate_task on granted. On awaiting_user, wait for Mission Control approval.`
    );
  }

  // Runs inside the team registration lock, through dispatch and context binding.
  const enforceChecklistDelegationBudget = Effect.fn(
    "OrchestratorMcpService.enforceChecklistDelegationBudget",
  )(function* (
    parentThreadId: ThreadId,
    store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
    input: {
      readonly checklistItemId: string | undefined;
      readonly classification: ReturnType<typeof classifyChecklistReview>;
      readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
    },
  ) {
    const { checklistItemId } = input;
    const { countsAsReview: isReview, isImplementation: isFixCandidate } = input.classification;
    if (checklistItemId === undefined || Option.isNone(store) || (!isReview && !isFixCandidate)) {
      return undefined;
    }
    const checklist = yield* readDelegationChecklist(store.value);
    const item = checklist.items.find((candidate) => candidate.id === checklistItemId);
    if (item === undefined || item.circuitBreakerTripped === true) return undefined;

    const { reviewCount, fixes } = yield* checklistBudgetUsage(
      parentThreadId,
      store.value,
      checklistItemId,
      isReview ? "review" : "fix",
      input.subagents,
    );
    const kind = isReview ? "review" : "fix";
    const count = isReview ? reviewCount : fixes.count;
    const limit = checklistDelegationLimits(item)[kind];
    if (count >= limit && (isReview || fixes.fixForReviewTaskId !== undefined)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        cap: { kind, checklistItemId, count, limit },
        message:
          `Checklist item ${checklistItemId} has used ${count} ${kind} slots (limit: ${limit}). ` +
          checklistCapGuidance(item, kind),
      });
    }
    return isReview ? undefined : (fixes.fixForReviewTaskId ?? null);
  });

  const withReviewRetryAdmissionGuard = <A>(
    parentThreadId: ThreadId,
    parentRunId: RunId,
    input: {
      readonly role?: string | undefined;
      readonly task?: string | undefined;
      readonly title?: string | undefined;
      readonly resumeFromTaskId?: NodeId | undefined;
      readonly checklistItemId?: string | undefined;
    },
    options: {
      readonly isAccepted: () => Effect.Effect<boolean, OrchestratorMcpFailure>;
      readonly extractTaskId: (value: A) => NodeId;
    },
    runAdmission: (
      checkRetry: CheckReviewRetry | undefined,
    ) => Effect.Effect<A, OrchestratorMcpFailure>,
  ): Effect.Effect<A, OrchestratorMcpFailure> =>
    reviewRetryAdmissionLock.withLock(
      `${parentThreadId}:${parentRunId}`,
      Effect.gen(function* () {
        pruneStaleReviewRetryState(parentThreadId, parentRunId);
        const accepted = yield* options.isAccepted();
        const parentRecords = yield* loadThreadRecords(parentThreadId, ["subagents"]);
        const parentSubagents = Array.isArray(parentRecords.subagents)
          ? parentRecords.subagents
          : [];
        const subagentsById = new Map<NodeId, OrchestrationV2Subagent>();
        for (const candidate of parentSubagents) {
          subagentsById.set(candidate.id, candidate);
        }
        const relevantTaskIds = new Set<NodeId>();
        for (const candidate of parentSubagents) {
          if (
            candidate.origin === "app_owned" &&
            candidate.threadId === parentThreadId &&
            candidate.runId === parentRunId
          ) {
            relevantTaskIds.add(candidate.id);
            let ancestorId: NodeId | undefined = candidate.resumedFromTaskId;
            while (ancestorId !== undefined && !relevantTaskIds.has(ancestorId)) {
              relevantTaskIds.add(ancestorId);
              ancestorId = subagentsById.get(ancestorId)?.resumedFromTaskId;
            }
          }
        }
        if (input.resumeFromTaskId !== undefined) {
          let ancestorId: NodeId | undefined = input.resumeFromTaskId;
          while (ancestorId !== undefined && !relevantTaskIds.has(ancestorId)) {
            relevantTaskIds.add(ancestorId);
            ancestorId = subagentsById.get(ancestorId)?.resumedFromTaskId;
          }
        }
        const ownerRoleById = new Map<NodeId, string | undefined>();
        const briefById = new Map<NodeId, DelegatedTaskBrief | undefined>();
        const contextById = new Map<NodeId, TeamDelegatedTaskContext | undefined>();
        for (const taskId of relevantTaskIds) {
          if (!isOwnedTask(subagentsById.get(taskId), parentThreadId, taskId)) continue;
          const [context, brief] = yield* Effect.all([
            loadDelegatedTaskContext(parentThreadId, taskId),
            readDelegatedTaskBrief(taskId),
          ]);
          contextById.set(taskId, context);
          ownerRoleById.set(taskId, context?.ownerRole);
          briefById.set(taskId, brief);
        }
        const classificationSubagents: ReadonlyArray<ReviewDelegationClassificationSubagent> =
          parentSubagents.map((candidate) => {
            const identity = historicalTaskIdentity(
              briefById.get(candidate.id),
              ownerRoleById.get(candidate.id),
              candidate,
            );
            return {
              id: candidate.id,
              prompt: identity.prompt,
              title: identity.title,
              resumedFromTaskId: candidate.resumedFromTaskId,
              ownerRole: identity.role,
            };
          });
        const isReview = isReviewOrAuditDelegation({
          role: input.role,
          task: input.task,
          title: input.title,
          resumeFromTaskId: input.resumeFromTaskId,
          subagents: classificationSubagents,
        });
        if (!isReview) {
          return yield* runAdmission(undefined);
        }
        const checkRetry: CheckReviewRetry = Effect.fn("OrchestratorMcpService.checkReviewRetry")(
          function* (targetChecklistItemId, currentDiffFingerprint) {
            const store = yield* resolveTeamScopeOption(parentThreadId);
            const history = Option.isSome(store)
              ? yield* loadDelegationBudgetContexts(store.value)
              : undefined;
            const teamReceipts = Option.isSome(store)
              ? yield* store.value
                  .provide(listTeamCompletionReceipts(store.value.scope))
                  .pipe(
                    Effect.catchCause(() =>
                      Effect.succeed([] as ReadonlyArray<CompletionReceiptSummary>),
                    ),
                  )
              : ([] as ReadonlyArray<CompletionReceiptSummary>);
            const attempts: Array<ReviewDelegationAttemptRecord> = [];
            const dispatchedSequences = dispatchedReviewSequenceByThread.get(parentThreadId);
            for (let index = 0; index < parentSubagents.length; index += 1) {
              const candidate = parentSubagents[index]!;
              if (
                candidate.origin !== "app_owned" ||
                candidate.threadId !== parentThreadId ||
                candidate.runId !== parentRunId
              ) {
                continue;
              }
              const candidateIdentity = historicalTaskIdentity(
                briefById.get(candidate.id),
                ownerRoleById.get(candidate.id),
                candidate,
              );
              if (
                !isReviewOrAuditDelegation({
                  ownerRole: candidateIdentity.role,
                  task: candidateIdentity.prompt,
                  title: candidateIdentity.title,
                  resumeFromTaskId: candidate.resumedFromTaskId,
                  subagents: classificationSubagents,
                })
              ) {
                continue;
              }
              if (targetChecklistItemId !== undefined) {
                const candidateContext = contextById.get(candidate.id);
                const candidateChecklistItemId =
                  candidateContext?.checklistItemId?.trim() ||
                  (yield* resolveChecklistItemIdFromHandoffs(candidateContext?.handoffTaskIds, {
                    parentThreadId,
                    readContext: (taskId) => {
                      if (contextById.has(taskId)) {
                        return Effect.succeed(contextById.get(taskId));
                      }
                      return readDelegatedTaskContextUnlocked(store, taskId).pipe(
                        Effect.tap((ctx) => Effect.sync(() => contextById.set(taskId, ctx))),
                        Effect.catchCause(() => Effect.undefined),
                      );
                    },
                    resolveSubagent: (taskId) => Effect.succeed(subagentsById.get(taskId)),
                    receipts: teamReceipts,
                    initialVisited: [candidate.id],
                  }));
                if (candidateChecklistItemId !== targetChecklistItemId) {
                  continue;
                }
              }
              const receipt =
                completionReceiptCacheByTaskId.get(candidate.id)?.receipt ??
                teamReceipts.find((entry) => entry.taskId === candidate.id);
              const resolved = yield* resolveProjectedSubagentRetryOutcome(
                candidate,
                readChildReviewBestEffort,
                receipt,
              );
              const seq =
                dispatchedSequences?.runId === parentRunId
                  ? dispatchedSequences.sequences.get(candidate.id)
                  : undefined;
              const diffFingerprint = history?.get(candidate.id)?.reviewDiffFingerprint;
              attempts.push({
                outcome: resolved.outcome,
                timestampMs: resolved.timestampMs,
                ...(seq === undefined ? {} : { sequence: seq }),
                projectionIndex: index,
                taskId: candidate.id,
                title: candidate.title,
                diffFingerprint: reviewContentFingerprint(diffFingerprint),
                ...(resolved.failureDetail === undefined
                  ? {}
                  : { failureDetail: resolved.failureDetail }),
              });
            }
            const streak = evaluateReviewDelegationRetryStreak(attempts, {
              currentDiffFingerprint: reviewContentFingerprint(currentDiffFingerprint),
              checklistItemId: targetChecklistItemId,
              stalledLimit: MAX_STALLED_REVIEW_ATTEMPTS,
              enforcePassCap: false,
            });
            if (streak.trippedReason !== null) {
              return yield* failure(
                "invalid_request",
                formatReviewDelegationRetryCapMessage(streak, {
                  stalledLimit: MAX_STALLED_REVIEW_ATTEMPTS,
                }),
              );
            }
          },
        );
        const admitted = yield* runAdmission(accepted ? undefined : checkRetry);
        if (!accepted) {
          recordDispatchedReviewTask(parentThreadId, parentRunId, options.extractTaskId(admitted));
        }
        return admitted;
      }),
    );

  const resolveProjectTarget = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missingMessage = "Pass projectId: this MCP client is not running inside an Egress Code thread.",
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(failure("target_required", missingMessage));

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    // Keeps legacy import and project validation; callers read only the thread row.
    return yield* threadManagement
      .getProjectThreadRecords({ projectId: shell.projectId, threadId }, [])
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadManagementFailure),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, scope.thread?.providerInstanceId)
            ? Effect.void
            : Effect.fail(notActive),
        ),
      );
    }
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(notActive)
      : Effect.void;
  };

  const isCallerIndependentReviewer = Effect.fn(
    "OrchestratorMcpService.isCallerIndependentReviewer",
  )(function* (caller: OrchestrationV2ThreadProjection["thread"]) {
    const store = yield* resolveTeamScopeOption(caller.id).pipe(
      Effect.catchCause(() => Effect.succeedNone),
    );
    if (Option.isSome(store)) {
      const delegatedTask = yield* store.value
        .provide(findTeamDelegatedTaskContextByChildThread(store.value.scope, caller.id))
        .pipe(Effect.catchCause(() => Effect.undefined));
      if (delegatedTask !== undefined && isIndependentReviewerRole(delegatedTask.ownerRole)) {
        return true;
      }
    }
    return yield* isIndependentReviewerInLineage(threadManagement, caller);
  });

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    const isSelfRead = threadId === scope.thread?.threadId;
    const restrictToCallerThread =
      parent !== undefined &&
      (yield* isCallerIndependentReviewer(parent.thread).pipe(
        // A self read may still include timeline items merged from other threads.
        Effect.catchIf(
          () => isSelfRead,
          () => Effect.succeed(true),
        ),
      ));
    if (restrictToCallerThread && !isSelfRead) {
      return yield* failure("capability_denied", INDEPENDENT_REVIEWER_THREAD_READ_DENIED);
    }
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} is no longer available.`,
      );
    }
    const input = { projectId: shell.projectId, threadId };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(input, [
          "runs",
          "providerTurns",
          "runtimeRequests",
          "contextTransfers",
        ])
        .pipe(Effect.mapError(threadManagementFailure));
      return {
        parent,
        target,
        shell,
        runCount: target.runs.length,
        restrictToCallerThread,
      } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests"], {
        latestRunLimit: runLimit,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
      }),
      threadManagement.getRunCount(threadId),
    ]).pipe(Effect.mapError(threadManagementFailure));
    const { providerTurns } = yield* threadManagement
      .getProjectThreadRecords(input, ["providerTurns"], {
        providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, runCount, restrictToCallerThread } as const;
  });

  const readRunReports = (threadId: ThreadId, runIds: ReadonlyArray<RunId>) =>
    threadManagement.getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
      runIds,
      messageRoles: ["assistant"],
      messageRunIds: runIds,
      turnItemRunIds: runIds,
      turnItemTypes: subagentResultTurnItemTypes,
      turnItemOrdinalTypes: subagentReportToolTypes,
    });

  const readCompletedRunResult = Effect.fn("OrchestratorMcpService.readCompletedRunResult")(
    function* (threadId: ThreadId, runId: RunId) {
      const records = yield* readRunReports(threadId, [runId]);
      const run = records.runs.find((candidate) => candidate.id === runId);
      if (run?.status !== "completed") return undefined;
      const { providerTurns } = yield* threadManagement.getThreadRecords(
        threadId,
        ["providerTurns"],
        {
          providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
        },
      );
      const projection = { ...records, providerTurns };
      let result = subagentResultForRun(projection, run);
      if (result.messageId === null && result.turnItemId === null) {
        const controls = yield* threadManagement.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
          delegatedTaskMessagesOnly: true,
        });
        const wakeParents = new Map(
          controls.messages.flatMap((message) =>
            message.runId !== null && message.delegatedCompletion !== undefined
              ? [[message.runId, message.delegatedCompletion.parentRunId] as const]
              : [],
          ),
        );
        // A linked thread can serve multiple untagged tasks. Only persisted continuation
        // or completion-wake ancestry proves which earlier untagged run belongs to this one.
        let ancestor = run;
        const earlier = delegatedTaskReportRuns(controls, run).filter((candidate) => {
          if (candidate.ordinal >= run.ordinal) return false;
          if (run.delegatedTaskId !== undefined) return true;
          const parentId =
            ancestor.restartContinuationOfRunId ??
            ancestor.manualContinuationOfRunId ??
            ancestor.usageLimitContinuationOfRunId ??
            wakeParents.get(ancestor.id);
          if (candidate.id !== parentId) return false;
          ancestor = candidate;
          return true;
        });
        if (earlier.length > 0) {
          const reports = yield* readRunReports(threadId, [runId, ...earlier.map((row) => row.id)]);
          const turns = yield* threadManagement.getThreadRecords(threadId, ["providerTurns"], {
            providerTurnAttemptIds: earlier.flatMap((row) => row.activeAttemptId ?? []),
          });
          result = subagentResultForRun(
            {
              ...reports,
              runs: earlier,
              providerTurns: [...providerTurns, ...turns.providerTurns],
            },
            run,
          );
        }
      }
      const timeline = yield* threadManagement.getTimelinePage(threadId, {
        limit: 1,
        view: "messages",
      });
      return {
        ...result,
        executedModel: runExecutedModel(projection, run),
        itemCount: timeline.totalItems,
      };
    },
    Effect.mapError(threadManagementFailure),
  );

  class ReportKey extends Data.Class<{ threadId: ThreadId; runId: RunId }> {}
  const completedReports = yield* Cache.make({
    capacity: 16,
    timeToLive: "1 minute",
    lookup: (key: ReportKey) => readCompletedRunResult(key.threadId, key.runId),
  });

  const loadProviders = providerRegistry.getProviders;

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  const activeTeamSlot = Effect.fn("OrchestratorMcpService.activeTeamSlot")(function* (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
  ) {
    if (!scope.thread || !parent || parent.thread.id !== scope.thread.threadId) return;
    const run = ThreadManagementService.latestActiveRun(parent);
    if (
      !run?.rootNodeId ||
      !run.userMessageId ||
      run.providerInstanceId !== scope.thread.providerInstanceId
    )
      return;
    const { messages } = yield* loadThreadRecords(scope.thread.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    // Imported runs can reference an opening message that was never persisted.
    if (messages.length === 0) return;
    const opening = messages.find(
      (message) =>
        message.threadId === parent.thread.id &&
        message.id === run.userMessageId &&
        message.runId === run.id &&
        message.role === "user",
    );
    if (!opening)
      return yield* failure(
        "orchestration_error",
        "Unable to verify the active run's opening message.",
      );
    return opening.acceptedTeamSteer ? opening.acceptedTeamSteer.slot : opening.teamSlot;
  });

  const selectedRoster = Effect.fn("OrchestratorMcpService.selectedRoster")(function* (
    thread: OrchestrationV2ThreadProjection["thread"],
    slot: AgentTeamSlot,
    settings: ServerSettingsData,
    providers: ReadonlyArray<ServerProvider>,
    adapters: ReadonlyArray<ProviderInstanceId>,
  ) {
    const project = Option.getOrUndefined(
      yield* projects
        .getById(thread.projectId)
        .pipe(
          Effect.mapError(() =>
            failure("orchestration_error", "Unable to read team project settings."),
          ),
        ),
    );
    const effective = resolveProjectSettings(settings, thread.projectId, project).settings;
    const configuredRoles = normalizeAgentRoles(thread.agentRoles ?? effective.agentRoles);
    const assignments = resolveAgentTeamAssignments(
      slot,
      configuredRoles,
      thread.agentRoleAssignments ?? effective.agentRoleAssignments,
      effectiveAgentTeams({
        agentTeams: thread.agentTeams,
        agentRoles: thread.agentRoles,
        agentRoleAssignments: thread.agentRoleAssignments,
        fallbackTeams: effective.agentTeams,
        fallbackRoles: effective.agentRoles,
        fallbackAssignments: effective.agentRoleAssignments,
      }),
    );
    const roles = [
      ...configuredRoles,
      ...Object.keys(assignments)
        .filter((id) => !configuredRoles.some((role) => role.id === id))
        .map((id) => ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === id) ?? { id, label: id }),
    ] satisfies ReadonlyArray<AgentRole>;
    const catalog = {
      providers,
      adapters,
      managedPolicy: serverSettings.managedPolicy,
      settings,
      projectId: thread.projectId,
      cwd: thread.worktreePath ?? project?.workspaceRoot,
    };
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const available = (selection: ModelSelection) => {
      const provider = providers.find((row) => row.instanceId === selection.instanceId);
      return (
        teamSelectionAvailable(selection, catalog) &&
        exhaustedUsageWindow(provider, nowMs, selection.model) === undefined &&
        usageLimitBreaker.getActiveFailure({ ...selection, provider, nowMs }) === undefined
      );
    };
    return { roles, assignments, available };
  });

  /** Background agents miss foreground-only health probes; re-probe once before refusing. */
  const assertTargetEnabledForProject = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    commandId: CommandId,
    target: ResolvedTarget,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId: parent.thread.projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const resolveTargetRechecking = (input: Parameters<typeof resolveTarget>[0]) => {
    const instanceId =
      input.target?.providerInstanceId ??
      (input.target?.driverKind === undefined
        ? (input.priorSelection?.instanceId ?? input.parent.thread.modelSelection.instanceId)
        : undefined);
    const resolved = resolveTarget(input);
    if (instanceId === undefined) return resolved;
    return resolved.pipe(
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          providerRegistry
            .refreshInstance(instanceId)
            .pipe(Effect.flatMap((providers) => resolveTarget({ ...input, providers }))),
      ),
    );
  };

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly defaultRoleSelection?: ModelSelection | undefined;
    readonly priorSelection?: ModelSelection | undefined;
    /** Receipt replays bypass current settings because they start no work. Dispatch must reuse the checked command ID. */
    readonly skipProjectEnablementFilter?: boolean;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    let instanceId = requestedInstanceId;

    if (instanceId === undefined && requestedDriver !== undefined) {
      if (isExplicitBillingProviderDriver(requestedDriver)) {
        return yield* failure(
          "invalid_request",
          "Explicitly pass target.providerInstanceId for driver openai; driver-only selection cannot choose a billed OpenAI account.",
        );
      }
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (enabledForProject) {
          instanceId = candidate.instanceId;
          break;
        }
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : `No instance of driver ${requestedDriver} is enabled for this project.`,
        );
      }
    }
    instanceId ??=
      input.priorSelection?.instanceId ?? input.parent.thread.modelSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const inheritedSelection = input.parent.thread.modelSelection;
    const matchingPriorSelection =
      input.priorSelection !== undefined && input.priorSelection.instanceId === instanceId
        ? input.priorSelection
        : undefined;
    const requestedModel = input.target?.model;
    const antigravityTarget =
      requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
    const rawModel =
      antigravityTarget?.model ??
      requestedModel ??
      matchingPriorSelection?.model ??
      (instanceId === inheritedSelection.instanceId
        ? inheritedSelection.model
        : isExplicitBillingProviderDriver(provider.driver)
          ? undefined
          : provider.models[0]?.slug);
    if (rawModel === undefined) {
      return yield* failure(
        isExplicitBillingProviderDriver(provider.driver) ? "target_required" : "model_unavailable",
        isExplicitBillingProviderDriver(provider.driver)
          ? `Pass target.model explicitly when targeting OpenAI provider ${instanceId}.`
          : `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    if (requestedModel !== undefined) yield* requireAdvertisedModel(provider, rawModel);
    const model =
      requestedModel !== undefined ? normalizeAcpRequestedModel(provider, rawModel) : rawModel;
    const advertised = advertisedModel(provider, model);
    const rawDescriptors = advertised?.capabilities?.optionDescriptors;
    const descriptors =
      rawDescriptors === undefined || rawDescriptors.length === 0 ? undefined : rawDescriptors;
    const normalizedDefaultRoleOptions =
      input.defaultRoleSelection?.options === undefined ||
      input.defaultRoleSelection.options.length === 0
        ? undefined
        : sanitizeModelSelectionOptions(
            {
              ...input.defaultRoleSelection,
              options: normalizeProviderOptionSelections(
                descriptors,
                input.defaultRoleSelection.options,
              ),
            },
            descriptors?.map((descriptor) => descriptor.id),
          ).options;
    const normalizedPriorTaskOptions =
      matchingPriorSelection?.options === undefined || matchingPriorSelection.options.length === 0
        ? undefined
        : sanitizeModelSelectionOptions(
            {
              ...matchingPriorSelection,
              options: normalizeProviderOptionSelections(
                descriptors,
                matchingPriorSelection.options,
              ),
            },
            descriptors?.map((descriptor) => descriptor.id),
          ).options;
    const normalizedExplicitOptions = normalizeProviderOptionSelections(
      descriptors,
      input.target?.options,
    );
    if (normalizedExplicitOptions !== undefined) {
      const invalidExplicit = invalidOptionSelections(normalizedExplicitOptions, descriptors);
      if (invalidExplicit.length > 0) {
        return yield* failure(
          "invalid_request",
          `Model ${model} on provider ${instanceId} rejected options: ${invalidExplicit.join(" ")}`,
        );
      }
    }
    let requestedOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
    if (normalizedExplicitOptions !== undefined && normalizedExplicitOptions.length === 0) {
      requestedOptions = [];
    } else if (
      normalizedDefaultRoleOptions !== undefined ||
      normalizedPriorTaskOptions !== undefined ||
      normalizedExplicitOptions !== undefined ||
      antigravityTarget !== undefined
    ) {
      const merged = new Map<string, ProviderOptionSelection>();
      for (const selection of normalizedDefaultRoleOptions ?? []) {
        merged.set(selection.id, selection);
      }
      for (const selection of normalizedPriorTaskOptions ?? []) {
        merged.set(selection.id, selection);
      }
      if (antigravityTarget !== undefined) {
        merged.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of normalizedExplicitOptions ?? []) {
        merged.set(selection.id, selection);
      }
      requestedOptions = [...merged.values()];
    }
    if (requestedOptions !== undefined) {
      const invalid = invalidOptionSelections(requestedOptions, descriptors);
      if (invalid.length > 0) {
        return yield* failure(
          "invalid_request",
          `Model ${model} on provider ${instanceId} rejected options: ${invalid.join(" ")}`,
        );
      }
    }

    const inheritsOptions =
      !(
        matchingPriorSelection?.options !== undefined && matchingPriorSelection.options.length === 0
      ) &&
      instanceId === inheritedSelection.instanceId &&
      (advertised?.slug ?? model) ===
        (advertisedModel(provider, inheritedSelection.model)?.slug ?? inheritedSelection.model);
    let options = inheritsOptions
      ? knownOptions(
          normalizeProviderOptionSelections(descriptors, inheritedSelection.options),
          descriptors,
        )
      : undefined;
    if (requestedOptions !== undefined) {
      const selections = new Map(
        (requestedOptions.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      for (const selection of requestedOptions) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const waitDeliveredTaskRunByTaskId = new Map<NodeId, RunId | null>();
  // Capability listings are per project: settings overrides and role assignments differ
  // between projects, so each caller project gets its own cache entry.
  const capabilitiesSnapshotCache = new Map<
    ProjectId | null,
    {
      readonly key: string;
      readonly providers: OrchestratorMcpCapabilitiesResult["providers"];
    }
  >();

  const acknowledgeTaskStatus = Effect.fn("OrchestratorMcpService.acknowledgeTaskStatus")(
    function* (
      scope: McpThreadInvocationScope,
      task: OrchestrationV2Subagent,
      status: OrchestratorMcpDelegateTaskResult["status"],
      operation: string,
    ) {
      if (
        !isTerminalTaskStatus(status) ||
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "disposed"
      ) {
        return;
      }
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: yield* requestKey(undefined),
            operation,
          }),
          parentThreadId: scope.thread.threadId,
          taskId: task.id,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
            ),
          ),
        );
    },
  );

  type TaskObservation = {
    readonly task: OrchestrationV2Subagent;
    readonly result: OrchestratorMcpDelegateTaskResult;
    readonly summaryRunId: RunId | null;
  };

  const deliverTask = Effect.fn("OrchestratorMcpService.deliverTask")(function* <A>(
    scope: McpThreadInvocationScope,
    observation: TaskObservation,
    operation: "task-status-acknowledge" | "thread-read-acknowledge",
    prepare: () => Effect.Effect<A, OrchestratorMcpFailure>,
  ) {
    const response = yield* prepare();
    yield* acknowledgeTaskStatus(scope, observation.task, observation.result.status, operation);
    return response;
  });

  const prepareTaskResult = Effect.fn("OrchestratorMcpService.prepareTaskResult")(function* (
    result: OrchestratorMcpDelegateTaskResult,
    summaryRunId: RunId | null,
    capBytes: number | undefined,
  ) {
    const response =
      capBytes === undefined ? result : capTaskStatusForInline(result, capBytes, summaryRunId);
    if (response === undefined) {
      return yield* failure(
        "orchestration_error",
        "Task metadata exceeds the inline response budget.",
      );
    }
    if (!isDelegateTaskResult(response)) {
      return yield* failure(
        "orchestration_error",
        "Unable to prepare a valid delegated task result.",
      );
    }
    return response;
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    options?: {
      readonly suppressDeliveredResult?: boolean;
      readonly controlTool?: "task_status" | "task_cancel";
    },
  ): Effect.fn.Return<TaskObservation, OrchestratorMcpFailure> {
    const { suppressDeliveredResult = false, controlTool } = options ?? {};
    yield* requireCapability(scope);
    const parent = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      subagentIds: [taskId],
    });
    if (controlTool !== undefined) {
      const callerRole = yield* resolveCallerDelegatedRole(scope, threadManagement, parent.thread);
      if (callerRole === "inspector") {
        return yield* failure(
          "capability_denied",
          `The delegated inspector role cannot use ${controlTool}.`,
        );
      }
      if (
        callerRole === "planner" &&
        !parent.subagents.some(
          (candidate) =>
            candidate.id === taskId &&
            candidate.threadId === scope.thread.threadId &&
            candidate.origin === "app_owned" &&
            candidate.remoteChild === undefined &&
            isLeafInspectorTask(candidate),
        )
      ) {
        return yield* failure(
          "capability_denied",
          `The delegated planner role can only use ${controlTool} for its own local Inspector tasks.`,
        );
      }
    }
    const task = parent.subagents.find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    if (task === undefined || (task.childThreadId === null && task.remoteChild === undefined)) {
      return yield* failure(
        "task_not_found",
        `Delegated task ${taskId} does not belong to thread ${scope.thread.threadId}.`,
      );
    }
    if (task.childThreadId === null) {
      const result = yield* readRemoteTask(scope, task, suppressDeliveredResult);
      return { task, result, summaryRunId: result.childRunId };
    }
    const childControls = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const childRun = delegatedTaskRun(childControls, task);
    const progress = delegatedTaskProgress(childControls);
    const followupRuns =
      childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(childControls, task.id) : undefined;
    const taskResultRun =
      followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const activeOrQueuedRecoveryRun =
      task.cancelledRunId === undefined
        ? childControls.runs
            .filter(
              (run) =>
                (run.status === "queued" || ThreadManagementService.isActiveRun(run)) &&
                !(run.status === "queued" && run.queueHeld === true) &&
                (run.usageLimitContinuationOfRunId !== undefined ||
                  run.manualContinuationOfRunId !== undefined ||
                  run.restartContinuationOfRunId !== undefined) &&
                (run.delegatedTaskId === task.id ||
                  (run.delegatedTaskId === undefined &&
                    childControls.thread.forkedFrom?.type === "node" &&
                    childControls.thread.forkedFrom.nodeId === task.id)),
            )
            .toSorted((a, b) => b.ordinal - a.ordinal)[0]
        : undefined;
    const heldForRestart =
      (task.result === null || (task.status === "failed" && task.cancelledRunId === undefined)) &&
      (activeOrQueuedRecoveryRun !== undefined ||
        (taskWorkState === "result_available" &&
          (yield* threadManagement
            .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
            .pipe(Effect.mapError(threadManagementFailure)))));
    const recoveryInFlight = activeOrQueuedRecoveryRun !== undefined || heldForRestart;
    const effectiveResultRun = activeOrQueuedRecoveryRun ?? taskResultRun;
    const terminalRun = latestTerminalResultRun(
      childControls,
      childRun,
      recoveryInFlight ? effectiveResultRun : undefined,
    );
    const workState = recoveryInFlight
      ? "working"
      : task.result !== null
        ? "result_available"
        : taskWorkState;
    const runStatus = taskStatusForRun(effectiveResultRun ?? childRun);
    const status = recoveryInFlight
      ? runStatus === "queued" || runStatus === "starting"
        ? runStatus
        : "running"
      : task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? // A cancelled task's finished turn settles it as interrupted.
            task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : runStatus === "queued" || runStatus === "starting"
            ? runStatus
            : "running";
    // A mode:wait delivery already returned this run's result to this caller, so
    // task_status must not fetch the terminal body again. Checked before the
    // result records are read; a newer terminal run still fetches its own body.
    const alreadyDelivered =
      suppressDeliveredResult &&
      isTerminalTaskStatus(status) &&
      waitDeliveredTaskRunByTaskId.get(taskId) === (terminalRun?.id ?? childRun?.id ?? null);
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      !alreadyDelivered && task.result === null && taskResultRun !== undefined
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const failedChildRuns = alreadyDelivered
      ? []
      : childControls.runs.filter((run) => run.status === "failed");
    const resultRunIds = alreadyDelivered
      ? []
      : [
          ...new Set(
            [taskResultRun?.id, terminalRun?.id, ...reportRuns.map((run) => run.id)].filter(
              (id): id is RunId => id !== undefined,
            ),
          ),
        ];
    const turnItemRunIds =
      failedChildRuns.length === 0
        ? resultRunIds
        : [...new Set([...resultRunIds, ...failedChildRuns.map((run) => run.id)])];
    const resultRecords = alreadyDelivered
      ? emptySubagentResultRecords
      : yield* threadManagement
          .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
            messageRoles: ["assistant"],
            messageRunIds: resultRunIds,
            turnItemRunIds,
            turnItemTypes: subagentResultTurnItemTypes,
            turnItemOrdinalTypes: subagentReportToolTypes,
          })
          .pipe(Effect.mapError(threadManagementFailure));
    if (failedChildRuns.length > 0 && resultRecords.turnItems.length > 0) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      for (const failedRun of failedChildRuns) {
        const rootFailure = latestRootProviderFailure(failedRun, resultRecords.turnItems);
        if (rootFailure?.class === "usage_limit") {
          usageLimitBreaker.recordFailure({
            instanceId: failedRun.modelSelection.instanceId,
            model: failedRun.modelSelection.model,
            resetAt: rootFailure.resetAt,
            nowMs,
          });
        }
      }
    }
    const childProjection = {
      ...childControls,
      messages: [...childControls.messages, ...resultRecords.messages],
      turnItems: resultRecords.turnItems,
      lastTurnItemOrdinals: resultRecords.lastTurnItemOrdinals,
    };
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        { ...childProjection, runs: run.id === taskResultRun?.id ? reportRuns : [] },
        run,
      ).text;
    const derivedResult =
      task.result !== null
        ? task.result
        : !alreadyDelivered && taskResultRun !== undefined && isTerminalTaskStatus(status)
          ? resultText(taskResultRun)
          : null;
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childProjection, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const derivedResultRunId =
      resultTransfer?.sourcePoint.runId ??
      (task.result === null ? taskResultRun?.id : childRun?.id);
    const latestTerminalSummary =
      alreadyDelivered || !canExposeTaskRunResult(terminalRun)
        ? null
        : derivedResult !== null && terminalRun.id === derivedResultRunId
          ? derivedResult
          : resultText(terminalRun);
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const monitorRunIds = monitorUpdateRunIds(childControls.messages);
    const activeTaskRun = (followupRuns ?? childControls.runs).findLast(
      (run) =>
        !monitorRunIds.has(run.id) &&
        !ThreadManagementService.isTerminalRunStatus(run.status) &&
        !(run.status === "queued" && run.queueHeld === true),
    );
    const executionRun =
      task.result === null
        ? (activeTaskRun ?? taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ??
      task.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const taskRunIds = [
      ...new Set(
        [
          ...(followupRuns?.map((run) => run.id) ?? []),
          childRun?.id,
          taskResultRun?.id,
          terminalRun?.id,
        ].filter((id): id is RunId => id !== undefined),
      ),
    ];
    const taskContext = yield* loadDelegatedTaskContext(scope.thread.threadId, task.id);
    const terminalRunId = task.cancelledRunId ?? terminalRun?.id ?? childRun?.id;
    const receiptResult = isTerminalTaskStatus(status)
      ? yield* finalizeTerminalTaskReceipt({
          parentThreadId: scope.thread.threadId,
          task,
          childThreadId: task.childThreadId,
          childThread: childControls.thread,
          status,
          terminalRun,
          terminalRunId,
          taskRunIds,
          taskContext,
        }).pipe(Effect.result)
      : undefined;
    const receipt = receiptResult?._tag === "Success" ? receiptResult.success : undefined;
    const receiptError =
      receiptResult?._tag === "Failure" ? receiptResult.failure.message : undefined;
    if (
      status === "completed" &&
      (taskContext?.checklistItemId !== undefined || taskContext?.handoffTaskIds?.length)
    ) {
      const store = yield* resolveTeamScopeOption(scope.thread.threadId);
      yield* recordDelegatedReviewSimOutcome(
        store,
        task,
        taskContext,
        status,
        terminalRunId,
        task.result ?? derivedResult,
      );
    }
    if (
      isTerminalTaskStatus(status) &&
      (taskContext?.checklistItemId !== undefined || taskContext?.recordToScratchpad !== undefined)
    ) {
      const releaseKey = `${task.id}:${terminalRunId ?? "none"}:${status}`;
      const receiptFinalized =
        receiptError !== undefined
          ? false
          : receipt === undefined
            ? "not_applicable"
            : completionReceiptCacheByTaskId.get(task.id)?.key === releaseKey;
      if (task.result !== null || task.status === status) {
        yield* settleProjectedTask(task, childControls, derivedResult, {
          terminalRunId,
          receiptFinalized,
        });
      } else {
        const store = yield* resolveTeamScopeOption(scope.thread.threadId);
        if (Option.isSome(store)) {
          const ownedChecklist =
            status === "completed"
              ? undefined
              : yield* checkOwnedChecklistItemBeforeSettle(store, taskId);
          yield* store.value.provide(
            settleTeamDelegatedTask(store.value.scope, {
              taskId,
              terminalRunId,
              terminalStatus: status,
              verbatimSummary: derivedResult,
              receiptFinalized,
            }),
          );
          yield* markOwnedChecklistItemFailedAfterSettle(
            store,
            ownedChecklist,
            taskId,
            status,
            derivedResult,
            task,
            terminalRun,
          );
        }
      }
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const telemetryRuns = delegatedTaskTelemetryRuns(childControls, task.id, followupRuns, [
      childRun,
      taskResultRun,
      terminalRun,
      executionRun,
    ]);
    const allRunsOwnedByTask =
      telemetryRuns.length > 0 && telemetryRuns.length === childControls.runs.length;
    const taskTelemetry = aggregateTelemetry(
      childControls.providerTurns,
      telemetryRuns,
      nowMs,
      allRunsOwnedByTask,
    );
    const taskDurationMs =
      taskTelemetry.durationMs ??
      elapsedMs(task.startedAt, task.completedAt, !isTerminalTaskStatus(status), nowMs);
    const result = {
      taskId: task.id,
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      workState,
      hasPendingChildRuns: hasPendingChildRuns(childProjection, childRun),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary:
        alreadyDelivered && derivedResult !== null ? WAIT_DELIVERED_RESULT_NOTE : derivedResult,
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null,
      latestTerminalSummary:
        alreadyDelivered || latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      pendingApproval:
        isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
          ? null
          : pendingTaskApproval(childControls, task.id, childRun),
      waitTimedOut: false,
      ...(taskContext !== undefined
        ? { baseSha: receipt?.baseSha ?? taskContext.baseSha }
        : receipt !== undefined
          ? { baseSha: receipt.baseSha }
          : {}),
      ...(receipt !== undefined ? { receipt } : {}),
      ...(receiptError !== undefined ? { receiptError } : {}),
      ...((task.resumedFromTaskId ?? taskContext?.resumedFromTaskId) !== undefined
        ? { resumedFromTaskId: (task.resumedFromTaskId ?? taskContext?.resumedFromTaskId)! }
        : {}),
      ...(task.tokenBudget === undefined ? {} : { tokenBudget: task.tokenBudget }),
      ...(task.tokenBudgetState === undefined ? {} : { tokenBudgetState: task.tokenBudgetState }),
      durationMs: taskDurationMs,
      activeDurationMs: taskTelemetry.activeDurationMs,
      usage: taskTelemetry.usage,
    } satisfies OrchestratorMcpDelegateTaskResult;
    const response: OrchestratorMcpDelegateTaskResult =
      endsTaskWait(result) || task.completionDelivery?.state === "disposed"
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    return { task, result: response, summaryRunId: derivedResultRunId ?? null };
  });

  const deliverDelegatedTask = Effect.fn("OrchestratorMcpService.deliverDelegatedTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ) {
    const observation = yield* readTask(scope, taskId);
    const inlineCapBytes = isTerminalTaskStatus(observation.result.status)
      ? acpCallerInlineCapBytes({
          providerInstanceId: scope.thread.providerInstanceId,
          providers: yield* loadProviders,
        })
      : undefined;
    return yield* deliverTask(scope, observation, "task-status-acknowledge", () =>
      prepareTaskResult(observation.result, observation.summaryRunId, inlineCapBytes),
    );
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const providers = yield* loadProviders;
    const acpWaitCapMs = acpCallerWaitCapMs(providers, scope.thread.providerInstanceId);
    const timeoutMs = Math.min(
      maxWaitTimeoutMs,
      acpWaitCapMs ?? maxWaitTimeoutMs,
      Math.max(1, requestedTimeoutMs ?? ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS),
    );
    const terminalResult = (waited: Option.Option<Option.Option<TaskObservation>>) =>
      Option.filter(Option.flatten(waited), ({ result }) => isTerminalTaskStatus(result.status));
    let terminalAtWakeCheck: TaskObservation | undefined;
    const shouldSkipWakeUpgrade = Effect.gen(function* () {
      const tasks = yield* loadTasks(scope.thread.threadId, [taskId]).pipe(Effect.option);
      const task = Option.getOrUndefined(tasks)?.find((candidate) => candidate.id === taskId);
      if (
        (Option.isSome(tasks) && task === undefined) ||
        task?.completionWake === "always" ||
        task?.cancelledRunId !== undefined ||
        task?.status === "cancelled" ||
        task?.completionDelivery?.state === "disposed"
      ) {
        return true;
      }
      const settled = yield* readTask(scope, taskId).pipe(Effect.option);
      if (Option.isNone(settled) || settled.value.result.workState !== "result_available") {
        return false;
      }
      if (isTerminalTaskStatus(settled.value.result.status)) terminalAtWakeCheck = settled.value;
      return true;
    });
    const upgradeWake = Effect.gen(function* () {
      if (yield* shouldSkipWakeUpgrade) return;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const result = yield* Effect.result(
          threadManagement.dispatch({
            type: "delegated_task.wake-policy",
            commandId: stableCommandId({
              scope,
              requestKey: attempt === 0 ? wakePolicyRequestKey : yield* random.uuidV4(),
              operation: "delegate-task-wake-policy",
            }),
            parentThreadId: scope.thread.threadId,
            taskId,
            completionWake: "always",
          }),
        );
        if (Result.isSuccess(result)) return;
        if (yield* shouldSkipWakeUpgrade) return;
        if (
          attempt === 2 ||
          (result.failure._tag !== "OrchestratorDispatchError" &&
            result.failure._tag !== "OrchestratorProjectionError" &&
            result.failure._tag !== "OrchestratorCommandPreviouslyRejectedError" &&
            result.failure._tag !== "OrchestratorCommandRejectedError")
        ) {
          return yield* result.failure;
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("orchestrator-mcp.delegate-task.wake-policy-failed", {
          taskId,
          cause,
        }).pipe(
          Effect.andThen(
            failure(
              "orchestration_error",
              `Could not upgrade the completion wake for delegated task ${taskId}.`,
            ),
          ),
        ),
      ),
    );
    // The finalizer runs uninterruptibly, so a cancel right after the wait returns still upgrades.
    const waited = yield* waitForTask(scope, taskId, timeoutMs).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && Option.isSome(terminalResult(exit.value))
          ? Effect.void
          : upgradeWake,
      ),
    );
    const observation =
      Option.getOrUndefined(terminalResult(waited)) ??
      terminalAtWakeCheck ??
      (yield* readTask(scope, taskId));
    const current = observation.result;
    const result =
      Option.isNone(waited) && (current.status === "queued" || current.status === "running")
        ? { ...current, waitTimedOut: true }
        : current;
    const inlineCapBytes = acpCallerInlineCapBytes({
      providerInstanceId: scope.thread.providerInstanceId,
      providers,
    });
    const response = yield* deliverTask(scope, observation, "task-status-acknowledge", () =>
      prepareTaskResult(result, observation.summaryRunId, inlineCapBytes),
    );
    if (isTerminalTaskStatus(current.status)) {
      waitDeliveredTaskRunByTaskId.set(taskId, current.latestTerminalRunId ?? current.childRunId);
    }
    return response;
  });

  type ReviewReceipt = Effect.Success<ReturnType<typeof listTeamCompletionReceiptRecords>>[number];
  type ReviewItem = {
    readonly id: string;
    readonly root?: string | undefined;
    readonly baseSha?: string | null | undefined;
    readonly files?: readonly string[] | undefined;
  };

  const authorizedHandoffRoot = Effect.fn("OrchestratorMcpService.authorizedHandoffRoot")(
    function* (
      scope: McpInvocationScope,
      task: OrchestrationV2Subagent | undefined,
      context: TeamDelegatedTaskContext | undefined,
      root: string | undefined,
      item: ReviewItem | undefined,
    ) {
      if (
        !root ||
        !isAbsolutePath(root) ||
        root.split(/[\\/]/u).includes("..") ||
        !scope.thread ||
        !task ||
        task.status !== "completed" ||
        task.threadId !== scope.thread.threadId ||
        task.origin !== "app_owned" ||
        task.remoteChild ||
        (item?.root && !sameGitReceiptDirectory(root, item.root))
      )
        return false;
      const parent = yield* threadManagement.getThreadShell(task.threadId);
      if (
        !parent ||
        parent.deletedAt != null ||
        !isLiveCallerShell(parent, scope.thread.providerInstanceId)
      )
        return false;
      if (task.childThreadId) {
        const child = yield* threadManagement.getThreadShell(task.childThreadId);
        if (
          !child ||
          child.deletedAt != null ||
          child.lineage?.parentThreadId !== parent.id ||
          child.lineage.relationshipToParent !== "subagent"
        )
          return false;
        if (
          context?.registrationState === "bound" &&
          context.taskId === task.id &&
          context.childThreadId === child.id &&
          classifyChecklistReview({
            ownerRole: task.assignedRole ?? context.ownerRole,
            task: task.prompt,
            title: task.title,
          }).isImplementation &&
          context.receiptGitBaseline?.state === "captured" &&
          child.worktreePath &&
          sameGitReceiptDirectory(context.receiptGitBaseline.root, root) &&
          sameGitReceiptDirectory(child.worktreePath, root)
        )
          return true;
      }
      const selected = yield* resolveDelegatedTaskTargetRoot(parent, root);
      return !!selected && sameGitReceiptDirectory(selected, root);
    },
    Effect.catchCause(() => Effect.succeed(false)),
  );

  const receiptFingerprint = Effect.fn("OrchestratorMcpService.receiptFingerprint")(
    function* (
      scope: McpInvocationScope,
      item: ReviewItem,
      record: ReviewReceipt,
      task: OrchestrationV2Subagent | undefined,
      context: TeamDelegatedTaskContext | undefined,
    ) {
      const { receipt, patchFile, patchSha256, terminalKey } = record;
      const baseline = context?.receiptGitBaseline;
      if (
        !task?.childThreadId ||
        task.id !== receipt.taskId ||
        context?.registrationState !== "bound" ||
        context.taskId !== task.id ||
        context.childThreadId !== task.childThreadId ||
        receipt.childThreadId !== task.childThreadId ||
        context.checklistItemId !== item.id ||
        receipt.checklistItemId !== item.id ||
        !terminalKey ||
        terminalKey !== context.receiptFinalizedKey ||
        !patchFile ||
        !patchSha256 ||
        !record.exactFiles?.length ||
        !record.exactFiles.some((file) => !isDelegatedReceiptExempt(file)) ||
        findOutOfScopeReceiptFiles(
          record.exactFiles.filter((file) => !isDelegatedReceiptExempt(file)),
          item.files ?? [],
          receipt.root,
        ).length ||
        !classifyChecklistReview({
          ownerRole: task.assignedRole ?? context.ownerRole,
          task: task.prompt,
          title: task.title,
        }).isImplementation ||
        baseline?.state !== "captured" ||
        !baseline.directoryIdentity ||
        baseline.entries.length ||
        baseline.ignoredTruncated ||
        baseline.head !== receipt.baseSha ||
        (item.baseSha && item.baseSha !== baseline.head) ||
        !sameGitReceiptDirectory(receipt.root, baseline.root) ||
        !(yield* authorizedHandoffRoot(scope, task, context, baseline.root, item))
      )
        return undefined;
      const checkout = yield* reviewCheckoutIdentity({
        environmentId: scope.environmentId,
        itemId: item.id,
        itemRoot: item.root,
        itemBase: item.baseSha,
        handoffContext: context,
      });
      if (
        !checkout ||
        (yield* resolveReviewCommit(baseline.root, item.baseSha ?? "HEAD")) !== baseline.head
      )
        return undefined;
      const binding = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(yield* encodeReviewCheckout([task.id, receipt.id, terminalKey])),
      );
      return `review-v5:${checkout}:${baseline.head}:${patchSha256}:${binding}`;
    },
    Effect.catchCause(() => Effect.undefined),
  );

  const loadHandoffContext = Effect.fn("OrchestratorMcpService.loadHandoffContext")(function* (
    scope: McpThreadInvocationScope,
    handoffTaskIds: ReadonlyArray<NodeId> | undefined,
    options: {
      readonly checklistItemId?: string | undefined;
      readonly dispatchTask: string;
      readonly independentReviewer?: boolean | undefined;
      readonly checkpointSharedRoot?: string | undefined;
      readonly parentThread?:
        | Pick<OrchestrationV2ThreadShell, "worktreePath" | "projectId">
        | undefined;
    },
  ) {
    if (handoffTaskIds === undefined || handoffTaskIds.length === 0) return undefined;
    const independentReviewer = options?.independentReviewer === true;
    const ids = [...new Set(handoffTaskIds)];
    const tasks = yield* loadTasks(scope.thread.threadId, ids);
    const receiptReadFailure = () =>
      failure("orchestration_error", "Unable to read the finalized delegated receipt.");
    const store = independentReviewer
      ? yield* resolveTeamScopeResult(scope.thread.threadId, { strict: true }).pipe(
          Effect.mapError(receiptReadFailure),
        )
      : yield* resolveTeamScopeOption(scope.thread.threadId);
    const receiptRecords = Option.isSome(store)
      ? independentReviewer
        ? yield* store.value
            .provide(listTeamCompletionReceiptRecords(store.value.scope, { strict: true }))
            .pipe(Effect.mapError(receiptReadFailure))
        : yield* store.value
            .provide(listTeamCompletionReceiptRecords(store.value.scope))
            .pipe(Effect.catchCause(() => Effect.succeed([])))
      : [];
    const checklistItems =
      independentReviewer && Option.isSome(store)
        ? yield* store.value.provide(readTeamChecklist(store.value.scope)).pipe(
            Effect.map((result) => result.items),
            Effect.catchCause(() => Effect.succeed([])),
          )
        : [];
    const fallbackProjectRoot =
      independentReviewer && options?.parentThread !== undefined
        ? (options.parentThread.worktreePath ??
          Option.getOrUndefined(
            yield* projects
              .getById(options.parentThread.projectId)
              .pipe(Effect.catchCause(() => Effect.succeedNone)),
          )?.workspaceRoot)
        : undefined;
    let evidence:
      | {
          taskId: NodeId;
          item: ReviewItem;
          fingerprint: string;
          diffCall: string;
          dispatchRoot: string;
          dispatchBase: string;
        }
      | undefined;
    const summaries: Array<{
      readonly id: NodeId;
      readonly summary: string;
      readonly ecDiffCall?: string | undefined;
    }> = [];
    for (const id of ids) {
      const task = tasks.find(
        (candidate) =>
          candidate.id === id &&
          candidate.threadId === scope.thread.threadId &&
          candidate.origin === "app_owned",
      );
      const taskContext = Option.isSome(store)
        ? independentReviewer
          ? yield* store.value.provide(readTeamDelegatedTaskBudgetHistory(store.value.scope)).pipe(
              Effect.map((contexts) => contexts.find((context) => context.taskId === id)),
              Effect.mapError(() =>
                failure(
                  "orchestration_error",
                  "Unable to read or decode the delegated worktree receipt baseline for review.",
                ),
              ),
            )
          : yield* store.value
              .provide(readTeamDelegatedTaskContext(store.value.scope, id))
              .pipe(Effect.catchCause(() => Effect.undefined))
        : undefined;
      const receiptRecord = receiptRecords.find(({ receipt }) => receipt.taskId === id);
      const linkedId = taskContext?.checklistItemId ?? receiptRecord?.receipt.checklistItemId;
      const linkedItem = checklistItems.find((item) => item.id === linkedId);
      const requestedItem = checklistItems.find((item) => item.id === options.checklistItemId);
      const itemMatches =
        (!options.checklistItemId ||
          (!!requestedItem && (!linkedId || linkedId === requestedItem.id))) &&
        (!linkedId || !!linkedItem);
      const managedReceipt =
        requiresWorktreeReceiptPatch(taskContext) ||
        (receiptRecord !== undefined && hasSavedReceiptPatch(receiptRecord));
      const summary =
        task?.status === "completed"
          ? (task.result ??
            (task.childThreadId
              ? yield* deriveCompletedChildAssistantSummary(task, task.childThreadId)
              : !independentReviewer
                ? (yield* readTask(scope, id)).result.summary
                : null))
          : undefined;
      if (!hasDelegatedFinalSummary(summary)) {
        return yield* failure(
          "invalid_request",
          `Handoff task ${id} must be a completed sibling with a final summary.`,
        );
      }
      if (
        independentReviewer &&
        !receiptRecord &&
        (taskContext?.receiptFinalizedKey || taskContext?.receiptSealed)
      )
        return yield* receiptReadFailure();
      const receipt = receiptRecord?.receipt;

      if (independentReviewer) {
        const receiptRole = task?.assignedRole ?? receipt?.ownerRole ?? taskContext?.ownerRole;
        const receiptPrompt = task && delegatedRoleEvidence(task).prompt;
        const receiptChildThreadId = receipt?.childThreadId ?? task?.childThreadId ?? null;
        let receiptTurnItems: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
        if (
          receipt !== undefined &&
          receipt.files.length > 0 &&
          receiptChildThreadId !== null &&
          isReadOnlyDelegatedRole(receiptRole, receiptPrompt)
        ) {
          const childRecords = yield* threadManagement
            .getThreadRecords(receiptChildThreadId, ["runs", "turnItems"], {
              turnItemTypes: ["file_change", "dynamic_tool"],
            })
            .pipe(Effect.catchCause(() => Effect.undefined));
          if (childRecords !== undefined) {
            const taskRunIds = new Set(
              childRecords.runs.filter((run) => run.delegatedTaskId === id).map((run) => run.id),
            );
            receiptTurnItems =
              taskRunIds.size > 0
                ? childRecords.turnItems.filter(
                    (item) =>
                      item.runId === undefined || item.runId === null || taskRunIds.has(item.runId),
                  )
                : childRecords.turnItems;
          }
        }
        const filteredReceipt = filterReadOnlyDelegatedReceiptFiles({
          role: receiptRole,
          prompt: receiptPrompt,
          files: receiptRecord?.exactFiles ?? receipt?.files,
          additions: receipt?.additions,
          deletions: receipt?.deletions,
          turnItems: receiptTurnItems,
        });
        const linkedChecklistItemId = taskContext?.checklistItemId ?? receipt?.checklistItemId;
        const checklistItem =
          linkedChecklistItemId !== undefined
            ? checklistItems.find((candidate) => candidate.id === linkedChecklistItemId)
            : undefined;
        const shaCandidates = [
          checklistItem?.baseSha?.trim(),
          taskContext?.baseSha?.trim(),
          receipt?.baseSha?.trim(),
        ].filter(
          (candidate): candidate is string => candidate !== undefined && candidate.length > 0,
        );
        const fullBaseSha = managedReceipt
          ? (receipt?.baseSha ?? null)
          : (shaCandidates.find((candidate) => isFullHexSha(candidate)) ??
            shaCandidates[0] ??
            null);
        const receiptDiffFiles = filteredReceipt.files.filter(
          (file) => !isDelegatedReceiptExempt(file),
        );

        let diffRoot =
          receipt?.root?.trim() ||
          taskContext?.root?.trim() ||
          checklistItem?.root?.trim() ||
          undefined;
        if (diffRoot === undefined && receiptChildThreadId !== null) {
          const childShell = yield* threadManagement
            .getThreadShell(receiptChildThreadId)
            .pipe(Effect.catchCause(() => Effect.succeed(null)));
          diffRoot = childShell?.worktreePath ?? undefined;
        }
        diffRoot ??= fallbackProjectRoot;

        const savedPatch =
          !filteredReceipt.suppressed &&
          receiptRecord !== undefined &&
          hasSavedReceiptPatch(receiptRecord) &&
          Option.isSome(store)
            ? yield* store.value
                .provide(
                  readTeamCompletionReceiptPatch(scope.thread.threadId, receiptRecord.receipt.id),
                )
                .pipe(Effect.mapError(receiptReadFailure))
            : undefined;
        const rawDiff = savedPatch?.patch.replace(/\n$/, "");
        const patchDigest = savedPatch?.verifiedPatchSha256;

        const changedFiles = (
          managedReceipt
            ? includeDelegatedReceiptPatchFiles(
                (rawDiff ?? "").split("\n").flatMap((line) => {
                  const file = delegatedReceiptPatchFile(line);
                  return file === undefined ? [] : [file];
                }),
                receiptDiffFiles,
                filteredReceipt.suppressed ? undefined : receiptRecord?.exactFiles,
              )
            : [
                ...new Set(
                  receiptDiffFiles.map((file) =>
                    file
                      .trim()
                      .replace(/^"+|"+$/g, "")
                      .replaceAll("\\", "/")
                      .replace(/^(?:\.\/)+/, "")
                      .replace(/\/+$/, ""),
                  ),
                ),
              ]
        )
          .filter((file) => file.length > 0 && !isDelegatedReceiptExempt(file))
          .toSorted();
        const outOfScopeFiles = (
          managedReceipt ? findOutOfScopeReceiptFiles : findOutOfScopeChangedFiles
        )(changedFiles, checklistItem?.files ?? [], diffRoot);

        const plannerSpecLines = [
          "#### Planner Spec",
          `- id: ${checklistItem?.id ?? linkedChecklistItemId ?? "(unlinked)"}`,
          ...(checklistItem?.text ? [`- text: ${checklistItem.text}`] : []),
          ...(checklistItem?.files && checklistItem.files.length > 0
            ? [`- files: [${checklistItem.files.join(", ")}]`]
            : []),
          ...(checklistItem?.acceptanceCriteria
            ? [`- acceptanceCriteria: ${checklistItem.acceptanceCriteria}`]
            : []),
          ...(checklistItem?.verifyCmd ? [`- verifyCmd: ${checklistItem.verifyCmd}`] : []),
          `- baseSha: ${fullBaseSha ?? "unpinned"}`,
        ];

        const diffBudget = Math.max(
          2_048,
          Math.min(REVIEWER_HANDOFF_DIFF_MAX_BYTES, Math.floor(12_288 / Math.max(1, ids.length))),
        );
        const ecDiffCall =
          rawDiff && receipt
            ? `ec_diff with receiptId: ${yield* encodeReviewReceiptId(receipt.id).pipe(Effect.mapError(receiptReadFailure))}`
            : undefined;
        if (
          itemMatches &&
          ecDiffCall &&
          ids.length === 1 &&
          checklistItem &&
          receiptRecord &&
          rawDiff &&
          changedFiles.length &&
          !outOfScopeFiles.length &&
          patchDigest &&
          patchDigest === receiptRecord.patchSha256 &&
          patchDigest ===
            (yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(savedPatch.patch))) &&
          rawDiff.split("\n").some((line) => {
            const file = delegatedReceiptPatchFile(line);
            return file !== undefined && !isDelegatedReceiptExempt(file);
          })
        ) {
          const fingerprint = yield* receiptFingerprint(
            scope,
            checklistItem,
            receiptRecord,
            task,
            taskContext,
          );
          const lead =
            fingerprint &&
            (yield* threadManagement
              .getThreadShell(scope.thread.threadId)
              .pipe(Effect.catchCause(() => Effect.succeed(null))));
          const dispatchRoot =
            lead && !lead.deletedAt && isLiveCallerShell(lead, scope.thread.providerInstanceId)
              ? yield* resolveDelegatedTaskTargetRoot(lead, options.dispatchTask)
              : undefined;
          const dispatchBase = dispatchRoot
            ? yield* resolveReviewCommit(dispatchRoot, "HEAD").pipe(
                Effect.catchCause(() => Effect.undefined),
              )
            : undefined;
          if (fingerprint && dispatchRoot && dispatchBase)
            evidence = {
              taskId: id,
              item: checklistItem,
              fingerprint,
              diffCall: ecDiffCall,
              dispatchRoot,
              dispatchBase,
            };
        }
        const previewComplete =
          rawDiff !== undefined &&
          Buffer.byteLength(rawDiff, "utf8") <= diffBudget &&
          !rawDiff.endsWith("[... delegated receipt patch truncated ...]");
        const inventoryLimit = Math.min(2_048, Math.floor(diffBudget / 2));
        let inventoryBytes = 0;
        let listedFileCount = 0;
        for (const file of changedFiles) {
          const bytes = Buffer.byteLength(file, "utf8") + 2;
          if (inventoryBytes + bytes > inventoryLimit) break;
          inventoryBytes += bytes;
          listedFileCount += 1;
        }
        const inventoryLines = [
          "#### Review Coverage",
          ...(changedFiles.length > 0
            ? [
                `- files: ${changedFiles.slice(0, listedFileCount).join(", ")} (+${filteredReceipt.additions}/-${filteredReceipt.deletions})`,
                ...(listedFileCount < changedFiles.length
                  ? [
                      `- Only ${listedFileCount} of ${changedFiles.length} known paths are listed inline.`,
                    ]
                  : []),
              ]
            : []),
          ...(ecDiffCall
            ? [
                ...(listedFileCount < changedFiles.length
                  ? [`- List omitted paths via ${ecDiffCall} with statOnly: true.`]
                  : []),
                previewComplete
                  ? "- The saved patch fits this preview. Assess interactions across files before giving a verdict."
                  : `- This preview is partial. Use ${ecDiffCall} to inspect the saved patch and assess interactions across files before giving a verdict.`,
                "- Follow next_cursor with the same arguments until no cursor is returned. If the saved patch itself is incomplete, disclose that gap.",
                "- Passing checks are not review coverage. Report any unread paths or hunks as partial review and do not give a whole-change PASS.",
              ]
            : [
                "- No saved diff is available. The file inventory and check results alone do not establish review coverage.",
              ]),
        ];
        const diffSectionLines =
          rawDiff && ecDiffCall
            ? [
                `#### Raw git diff (vs ${fullBaseSha})`,
                "```diff",
                truncateReviewerDiffUtf8(rawDiff, diffBudget, ecDiffCall),
                "```",
                `- inspect full or untracked changes via ${ecDiffCall}.`,
              ]
            : [
                `#### Raw git diff${fullBaseSha !== null ? ` (vs ${fullBaseSha})` : ""}`,
                "- No saved patch is available for this handoff.",
              ];

        const checkLines =
          receipt === undefined || receipt.checks.length === 0
            ? ["- checks: (none recorded on receipt)"]
            : [
                "- checks:",
                ...receipt.checks.map(
                  (check) =>
                    `  - ${check.source}: exit=${check.exitCode}, errors=${check.errorCount}, warnings=${check.warningCount}${check.summary ? ` | ${check.summary}` : ""}`,
                ),
              ];
        const evidenceLines =
          checklistItem?.verificationEvidence !== undefined &&
          checklistItem.verificationEvidence.length > 0
            ? [
                "- verificationEvidence:",
                ...checklistItem.verificationEvidence
                  .slice(-5)
                  .map(
                    (ev) =>
                      `  - ${ev.kind}: ${ev.passed ? "passed" : "failed"} | ${ev.summary}${ev.command ? ` (${ev.command})` : ""}`,
                  ),
              ]
            : [];
        const verificationLines = [
          "#### Verification Gate Output",
          `- receiptStatus: ${receipt?.status ?? "none"}`,
          ...(fullBaseSha !== null || receipt?.headSha
            ? [`- commits: ${fullBaseSha ?? "unknown"}..${receipt?.headSha ?? "unknown"}`]
            : []),
          ...(outOfScopeFiles.length > 0
            ? [
                `- outOfScopeFiles: [${outOfScopeFiles.join(", ")}] (modified outside Planner Spec files scope)`,
              ]
            : []),
          ...checkLines,
          ...evidenceLines,
          ...(ecDiffCall ? [`- verify independently via ${ecDiffCall} and ec_verify.`] : []),
        ];

        const reviewerSections = [
          `Task ${id} (${task?.status ?? "completed"}): strict zero-chat-context review packet (Coder prose and scratchpad omitted).`,
          plannerSpecLines.join("\n"),
          inventoryLines.join("\n"),
          diffSectionLines.join("\n"),
          verificationLines.join("\n"),
        ];
        summaries.push({ id, summary: reviewerSections.join("\n\n"), ecDiffCall });
        continue;
      }

      const checkpointId = parseCheckpointHandoffId(summary);
      if (checkpointId !== undefined) {
        const receivingCheckpointSharedRoot = options.checkpointSharedRoot;
        const sourceCheckpointSharedRoot = taskContext?.checkpointSharedRoot;
        const canVerifyCheckpoint =
          Option.isSome(store) &&
          receivingCheckpointSharedRoot !== undefined &&
          sourceCheckpointSharedRoot !== undefined &&
          normalizeProjectPathForComparison(sourceCheckpointSharedRoot) ===
            normalizeProjectPathForComparison(receivingCheckpointSharedRoot);
        const verifiedCheckpoint = canVerifyCheckpoint
          ? yield* store.value
              .provide(
                readTeamFileCheckpoint(store.value.scope, {
                  id: checkpointId,
                  root: receivingCheckpointSharedRoot,
                }),
              )
              .pipe(Effect.catchCause(() => Effect.undefined))
          : undefined;
        const checkpointPacket = formatCheckpointHandoff({
          status: task?.status ?? "completed",
          entryId: checkpointId,
          checkpoint: verifiedCheckpoint,
          receiptStatus: receipt?.status,
          shortRevision: shortReceiptRevision(receipt?.headSha),
          maxBytes: HANDOFF_POINTER_MAX_BYTES - Buffer.byteLength(`### Handoff (${id})\n`, "utf8"),
        });
        summaries.push({ id, summary: checkpointPacket });
        continue;
      }

      // If the sibling already recorded its verbatim summary to the shared
      // scratchpad, ship a compact pointer instead of duplicating the body.
      if (
        taskContext?.recordToScratchpad !== undefined &&
        taskContext.scratchpadRecordedKey !== undefined
      ) {
        const receiptRole = task?.assignedRole ?? receipt?.ownerRole ?? taskContext.ownerRole;
        const receiptPrompt = task && delegatedRoleEvidence(task).prompt;
        const receiptChildThreadId = receipt?.childThreadId ?? task?.childThreadId ?? null;
        let receiptTurnItems: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
        if (
          receipt !== undefined &&
          receipt.files.length > 0 &&
          receiptChildThreadId !== null &&
          isReadOnlyDelegatedRole(receiptRole, receiptPrompt)
        ) {
          const childRecords = yield* threadManagement
            .getThreadRecords(receiptChildThreadId, ["runs", "turnItems"], {
              turnItemTypes: ["file_change", "dynamic_tool"],
            })
            .pipe(Effect.catchCause(() => Effect.undefined));
          if (childRecords !== undefined) {
            const taskRunIds = new Set(
              childRecords.runs.filter((run) => run.delegatedTaskId === id).map((run) => run.id),
            );
            receiptTurnItems =
              taskRunIds.size > 0
                ? childRecords.turnItems.filter(
                    (item) =>
                      item.runId === undefined || item.runId === null || taskRunIds.has(item.runId),
                  )
                : childRecords.turnItems;
          }
        }
        const filteredReceipt = filterReadOnlyDelegatedReceiptFiles({
          role: receiptRole,
          prompt: receiptPrompt,
          files: receipt?.files,
          additions: receipt?.additions,
          deletions: receipt?.deletions,
          turnItems: receiptTurnItems,
        });
        const pointer = formatHandoffPointer({
          taskId: id,
          entryId: taskContext.scratchpadEntryId,
          status: task?.status ?? "completed",
          heading: taskContext.recordToScratchpad.heading,
          // Mirrors the settlement author so the read hint's filter matches the entry.
          author: taskContext.recordToScratchpad.author ?? taskContext.ownerRole ?? "teammate",
          files: filteredReceipt.files,
          summary,
          maxBytes: HANDOFF_POINTER_MAX_BYTES - Buffer.byteLength(`### Handoff (${id})\n`, "utf8"),
        });
        summaries.push({ id, summary: pointer });
        continue;
      }
      summaries.push({ id, summary });
    }

    const headings = summaries.map(({ id }) => `### Handoff (${id})\n`);
    let remaining = 32_768 - Buffer.byteLength(formatHandoffContext(headings.join("\n\n"))) - 8;
    const sections = summaries.map(({ summary, ecDiffCall }, index) => {
      const limit = Math.max(
        0,
        Math.min(16_384, Math.floor(remaining / (summaries.length - index))),
      );
      const bytes = Buffer.from(summary, "utf8");
      const marker = independentReviewer
        ? `\n${formatReviewerDiffTruncationHint(bytes.length, limit, ecDiffCall ?? "ec_diff", "handoff")}`
        : `\n[... handoff truncated from ${bytes.length} to ${limit} UTF-8 bytes; call ec_thread_read for full output ...]`;
      const markerBytes = Buffer.byteLength(marker, "utf8");
      const bounded =
        bytes.length <= limit
          ? summary
          : limit <= markerBytes
            ? new TextDecoder().decode(bytes.subarray(0, limit), { stream: true })
            : (() => {
                const bodyBudget = limit - markerBytes;
                const lastNewline = bytes.lastIndexOf(10, bodyBudget);
                const prefix =
                  lastNewline > 0
                    ? bytes.subarray(0, lastNewline).toString("utf8").replace(/\r$/, "")
                    : new TextDecoder().decode(bytes.subarray(0, bodyBudget), { stream: true });
                return `${prefix}${marker}`;
              })();
      remaining -= Buffer.byteLength(bounded, "utf8");
      return headings[index] + bounded;
    });
    return { text: sections.join("\n\n"), evidence };
  });

  const sealManagedCheckoutOwners = Effect.fn("OrchestratorMcpService.sealManagedCheckoutOwners")(
    function* (
      store: Option.Option.Value<Effect.Success<ReturnType<typeof resolveTeamScopeOption>>>,
      identity: Effect.Success<ReturnType<typeof resolveDelegatedTaskGitWorktree>>,
      history: ReadonlyArray<TeamDelegatedTaskContext>,
      source: OrchestrationV2Subagent | undefined,
      parent: { id: ThreadId; subagents: ReadonlyArray<OrchestrationV2Subagent> },
      options?: { readonly access?: "read" | "write" },
    ) {
      const access = options?.access ?? "write";
      const unavailableWorktree = failure(
        "invalid_request",
        "The managed Git worktree is still in use or a prior owner's receipt could not be sealed.",
      );
      const failUnavailable = (reason: string, details?: Record<string, unknown>) =>
        Effect.logWarning("Managed Git worktree checkout unavailable", {
          reason,
          access,
          worktreeRoot: identity.root,
          ...details,
        }).pipe(Effect.flatMap(() => Effect.fail(unavailableWorktree)));
      const listedRecords = yield* store
        .provide(listTeamCompletionReceiptRecords(store.scope, { strict: true }))
        .pipe(Effect.result);
      if (Result.isFailure(listedRecords)) {
        return yield* failUnavailable("receipt_store_unavailable", {
          cause: listedRecords.failure,
        });
      }
      const sealedRecords = new Map(
        listedRecords.success.flatMap((record) =>
          record.sealed === true && record.terminalKey !== undefined
            ? [[record.receipt.taskId, { record, terminalKey: record.terminalKey }] as const]
            : [],
        ),
      );
      const persistSealedContext = Effect.fn(
        "OrchestratorMcpService.sealManagedCheckoutOwners.persistSealedContext",
      )(function* (entry: TeamDelegatedTaskContext, terminalKey: string) {
        const saved = yield* store
          .provide(
            recordTeamDelegatedTaskContext(store.scope, {
              ...entry,
              receiptSealed: true,
              receiptFinalizedKey: terminalKey,
            }),
          )
          .pipe(Effect.result);
        if (Result.isFailure(saved)) {
          return yield* failUnavailable("persist_sealed_context_failed", {
            taskId: entry.taskId,
            cause: saved.failure,
          });
        }
        return saved.success;
      });

      // The team registration lock covers the ownership scan, sealing, and binding the new child.
      const unsealedOwners = [];
      let foundSource = false;
      for (const entry of history) {
        const baseline = entry.receiptGitBaseline;
        const checkout =
          entry.receiptWorktree ?? (baseline?.state === "captured" ? baseline : undefined);
        if (checkout === undefined || !sameGitReceiptCheckout(checkout, identity)) continue;

        if (entry.registrationState === "intent" && entry.commandId !== undefined) {
          const committedResult = yield* threadManagement
            .hasReceipt(CommandId.make(entry.commandId))
            .pipe(Effect.result);
          if (Result.isFailure(committedResult)) {
            return yield* failUnavailable("intent_receipt_check_failed", {
              taskId: entry.taskId,
              cause: committedResult.failure,
            });
          }
          if (!committedResult.success) continue;
        }
        const childThreadId = entry.childThreadId;
        if (childThreadId === null) {
          return yield* failUnavailable("missing_child_thread", { taskId: entry.taskId });
        }
        const childResult = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs", "messages", "contextTransfers"], {
            messageRoles: ["user"],
          })
          .pipe(Effect.result);
        if (Result.isFailure(childResult)) {
          return yield* failUnavailable("child_records_unavailable", {
            taskId: entry.taskId,
            cause: childResult.failure,
          });
        }
        const child = childResult.success;
        const ownerParentId = child.thread.lineage.parentThreadId;
        if (ownerParentId == null) {
          return yield* failUnavailable("missing_owner_parent", { taskId: entry.taskId });
        }
        let ownerTasks = parent.subagents;
        if (ownerParentId !== parent.id) {
          const ownerResult = yield* loadThreadRecords(ownerParentId, ["subagents"]).pipe(
            Effect.result,
          );
          if (Result.isFailure(ownerResult)) {
            return yield* failUnavailable("owner_parent_subagents_unavailable", {
              taskId: entry.taskId,
              cause: ownerResult.failure,
            });
          }
          ownerTasks = ownerResult.success.subagents;
        }
        const task =
          entry.taskId === source?.id
            ? source
            : ownerTasks.find((candidate) => candidate.id === entry.taskId);
        if (
          task?.origin !== "app_owned" ||
          task.threadId !== ownerParentId ||
          task.childThreadId !== childThreadId ||
          task.remoteChild !== undefined
        ) {
          return yield* failUnavailable("invalid_owner_task", { taskId: entry.taskId });
        }

        const hasActiveRun = child.runs.some(
          (run) => run.status === "queued" || ThreadManagementService.isActiveRun(run),
        );
        const terminal = isTerminalTaskStatus(task.status);
        if (baseline?.state === "read_only") {
          if (hasActiveRun || !terminal) {
            if (access === "read") continue;
            return yield* failUnavailable("active_read_only_owner", { taskId: entry.taskId });
          }
          if (task.id === source?.id) foundSource = true;
          continue;
        }

        if (hasActiveRun || !terminal) {
          return yield* failUnavailable("active_owner", {
            taskId: entry.taskId,
            baselineState: baseline?.state ?? "none",
            taskStatus: task.status,
          });
        }

        if (task.id === source?.id) foundSource = true;
        const sealed = sealedRecords.get(task.id);
        if (sealed !== undefined) {
          if (sealed.record.patchFile !== undefined) {
            const verified = yield* store
              .provide(verifyTeamCompletionReceiptPatch(store.scope, sealed.record))
              .pipe(Effect.result);
            if (Result.isFailure(verified)) {
              return yield* failUnavailable("sealed_patch_invalid", {
                taskId: entry.taskId,
                cause: verified.failure,
              });
            }
          }
          if (entry.receiptSealed !== true || entry.receiptFinalizedKey !== sealed.terminalKey)
            yield* persistSealedContext(entry, sealed.terminalKey);
          continue;
        }
        if (baseline?.state === "aborted_before_release") {
          if (
            entry.receiptSealed === true ||
            task.id === source?.id ||
            (task.status !== "failed" && task.status !== "cancelled")
          ) {
            return yield* failUnavailable("invalid_aborted_before_release", {
              taskId: entry.taskId,
              taskStatus: task.status,
            });
          }
          const extraResult = yield* threadManagement
            .getThreadRecords(childThreadId, ["providerTurns", "turnItems"])
            .pipe(Effect.result);
          if (
            Result.isFailure(extraResult) ||
            !isVerifiedUnstartedPreReleaseFailure(child, extraResult.success, {
              requirePrepEvidence: false,
            })
          ) {
            return yield* failUnavailable("started_aborted_before_release", {
              taskId: entry.taskId,
            });
          }
          continue;
        }
        if (
          baseline?.state === "pending" &&
          entry.receiptSealed !== true &&
          task.id !== source?.id &&
          (task.status === "failed" || task.status === "cancelled")
        ) {
          const extraResult = yield* threadManagement
            .getThreadRecords(childThreadId, ["providerTurns", "turnItems"])
            .pipe(Effect.result);
          if (
            Result.isSuccess(extraResult) &&
            isVerifiedUnstartedPreReleaseFailure(child, extraResult.success, {
              requirePrepEvidence: true,
            })
          ) {
            const recovered: TeamDelegatedTaskContext = {
              ...entry,
              receiptGitBaseline: { state: "aborted_before_release" },
            };
            const persisted = yield* store
              .provide(recordTeamDelegatedTaskContext(store.scope, recovered))
              .pipe(Effect.result);
            if (Result.isFailure(persisted)) {
              return yield* failUnavailable("legacy_pending_recovery_write_failed", {
                taskId: entry.taskId,
                cause: persisted.failure,
              });
            }
            delegatedTaskContextByTaskId.set(entry.taskId, recovered);
            yield* Effect.logWarning("Recovered legacy pre-release pending receipt owner", {
              taskId: entry.taskId,
              worktreeRoot: identity.root,
            });
            continue;
          }
        }
        if (entry.receiptSealed === true || baseline?.state !== "captured") {
          return yield* failUnavailable(
            entry.receiptSealed === true
              ? "missing_sealed_receipt_record"
              : baseline?.state === "pending"
                ? "unsealed_pending_baseline"
                : "uncaptured_baseline",
            {
              taskId: entry.taskId,
              baselineState: baseline?.state ?? "none",
            },
          );
        }
        unsealedOwners.push({ entry, child, task, childThreadId, status: task.status });
      }
      if (source !== undefined && !foundSource) {
        return yield* failUnavailable("missing_source_owner", { sourceTaskId: source.id });
      }

      for (const { entry, child, task, childThreadId, status } of unsealedOwners) {
        const childRun = delegatedTaskRun(child, task);
        const terminalRun = latestTerminalResultRun(child, childRun, undefined);
        const terminalRunId = task.cancelledRunId ?? terminalRun?.id ?? childRun?.id;
        const taskRunIds = [
          ...new Set(
            [
              childRun?.id,
              terminalRun?.id,
              ...delegatedTaskRuns(child, task.id).map((run) => run.id),
            ].filter((id): id is RunId => id !== undefined),
          ),
        ];
        const finalizedResult = yield* finalizeTerminalTaskReceipt({
          parentThreadId: task.threadId,
          task,
          childThreadId,
          childThread: child.thread,
          status,
          terminalRun,
          terminalRunId,
          taskRunIds,
          taskContext: entry,
          registrationHeld: true,
        }).pipe(Effect.result);
        if (Result.isFailure(finalizedResult) || finalizedResult.success === undefined) {
          return yield* failUnavailable("finalize_prior_owner_failed", {
            taskId: entry.taskId,
            cause: Result.isFailure(finalizedResult) ? finalizedResult.failure : undefined,
          });
        }
        const terminalKey = `${task.id}:${terminalRunId ?? "none"}:${status}`;
        const sealed = yield* store
          .provide(sealTeamWorktreeReceipt(store.scope, task.id, terminalKey))
          .pipe(Effect.result);
        if (Result.isFailure(sealed) || !sealed.success) {
          return yield* failUnavailable("seal_prior_owner_failed", {
            taskId: entry.taskId,
            cause: Result.isFailure(sealed) ? sealed.failure : undefined,
          });
        }
        yield* persistSealedContext(entry, terminalKey);
      }
    },
  );

  const resolveReusableTaskWorktree = Effect.fn(
    "OrchestratorMcpService.resolveReusableTaskWorktree",
  )(function* (
    parent: Pick<OrchestrationV2ThreadShell, "id" | "projectId">,
    taskId: NodeId,
    store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
    execute: typeof gitDriver.execute,
  ) {
    const { subagents } = yield* loadThreadRecords(parent.id, ["subagents"]);
    const task = subagents.find(
      (entry) =>
        entry.id === taskId && entry.threadId === parent.id && entry.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* failure(
        "task_not_found",
        `Delegated task ${taskId} does not belong to this thread.`,
      );
    }
    const unavailableWorktree = failure(
      "invalid_request",
      "The source task has no reusable managed Git worktree.",
    );
    if (
      Option.isNone(store) ||
      !isTerminalTaskStatus(task.status) ||
      task.childThreadId === null ||
      task.remoteChild !== undefined
    ) {
      return yield* unavailableWorktree;
    }
    const child = yield* threadManagement
      .getThreadRecords(task.childThreadId, ["runs", "messages", "contextTransfers"], {
        messageRoles: ["user"],
      })
      .pipe(Effect.mapError(() => unavailableWorktree));
    const childThread = child.thread;
    if (
      childThread.deletedAt !== null ||
      childThread.projectId !== parent.projectId ||
      childThread.lineage.relationshipToParent !== "subagent" ||
      childThread.lineage.parentThreadId !== parent.id ||
      !childThread.worktreePath ||
      child.runs.some((run) => run.status === "queued" || ThreadManagementService.isActiveRun(run))
    ) {
      return yield* unavailableWorktree;
    }
    const childTeam = yield* store.value
      .provide(resolveTeamThreadId(childThread.id, { strict: true }))
      .pipe(Effect.mapError(() => unavailableWorktree));
    const history = yield* store.value
      .provide(readTeamDelegatedTaskBudgetHistory(store.value.scope))
      .pipe(Effect.mapError(() => unavailableWorktree));
    const context = history.find((entry) => entry.taskId === task.id);
    const baseline = context?.receiptGitBaseline;
    if (
      childTeam !== store.value.scope.teamThreadId ||
      context?.childThreadId !== childThread.id ||
      baseline?.state !== "captured" ||
      !(
        child.runs.some((run) => run.workspacePreparation?.type === "worktree") ||
        context.receiptWorktree?.kind === "reused"
      )
    ) {
      return yield* unavailableWorktree;
    }
    const project = yield* requireProject(parent.projectId);
    const identity = yield* resolveDelegatedTaskGitWorktree(execute, childThread.worktreePath).pipe(
      Effect.mapError(() => unavailableWorktree),
    );
    const projectIdentity = yield* resolveDelegatedTaskGitWorktree(
      execute,
      project.workspaceRoot,
    ).pipe(Effect.mapError(() => unavailableWorktree));
    const matchesRoot = (candidate: string) => matchesGitReceiptRootDirectory(candidate, identity);
    const [, identityGitId, identityCommonId] = identity.directoryIdentity.split("/");
    const [, , projectCommonId] = projectIdentity.directoryIdentity.split("/");
    if (
      sameGitReceiptDirectory(identity.gitDir, identity.commonDir) ||
      identityGitId === identityCommonId ||
      !sameGitReceiptDirectory(identity.commonDir, projectIdentity.commonDir) ||
      !identityCommonId ||
      identityCommonId !== projectCommonId ||
      !sameGitReceiptDirectory(identity.root, baseline.root) ||
      !sameGitReceiptDirectory(identity.gitDir, baseline.gitDir) ||
      !sameGitReceiptDirectory(identity.commonDir, baseline.commonDir) ||
      identity.directoryIdentity !== baseline.directoryIdentity ||
      !(yield* matchesRoot(childThread.worktreePath))
    ) {
      return yield* unavailableWorktree;
    }
    const listed = yield* gitDriver
      .listWorktreePaths(project.workspaceRoot)
      .pipe(Effect.mapError(() => unavailableWorktree));
    const registered = yield* Effect.findFirst(listed, matchesRoot);
    if (Option.isNone(registered)) return yield* unavailableWorktree;

    yield* sealManagedCheckoutOwners(store.value, identity, history, task, {
      id: parent.id,
      subagents,
    });
    return {
      branch: childThread.branch,
      receiptWorktree: { ...identity, kind: "reused" as const },
      lessonRootBinding: earliestWorkspacePreparedRun(child.runs)?.lessonRootBinding,
    };
  });

  const readResumableSourceState = Effect.fn("OrchestratorMcpService.readResumableSourceState")(
    function* (
      scope: McpThreadInvocationScope,
      callerRole: string | undefined,
      sourceTaskId: NodeId,
    ) {
      const parentRecords = yield* loadThreadRecords(scope.thread.threadId, ["subagents"]);
      const sourceTask = parentRecords.subagents.find(
        (candidate) =>
          candidate.id === sourceTaskId &&
          candidate.origin === "app_owned" &&
          candidate.threadId === scope.thread.threadId,
      );
      if (sourceTask === undefined) {
        return yield* failure(
          "task_not_found",
          `Delegated task ${sourceTaskId} does not belong to thread ${scope.thread.threadId}.`,
        );
      }
      if (sourceTask.childThreadId === null || sourceTask.remoteChild !== undefined) {
        return yield* failure(
          "invalid_request",
          `Delegated task ${sourceTaskId} is a remote task and cannot be resumed.`,
        );
      }
      if (callerRole === "planner" && !isLeafInspectorTask(sourceTask)) {
        return yield* failure(
          "capability_denied",
          "The delegated planner role can only resume its own local Inspector tasks.",
        );
      }

      const sourceChildControls = yield* threadManagement
        .getThreadRecords(
          sourceTask.childThreadId,
          [
            "runs",
            "messages",
            "contextTransfers",
            "subagents",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "nodes",
          ],
          { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      const childRun = delegatedTaskRun(sourceChildControls, sourceTask);
      const progress = delegatedTaskProgress(sourceChildControls);
      const followupRuns =
        childRun?.delegatedTaskId === sourceTask.id
          ? delegatedTaskRuns(sourceChildControls, sourceTask.id)
          : undefined;
      const taskResultRun =
        followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
      const taskWorkState =
        followupRuns === undefined
          ? progress.state
          : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
            ? "working"
            : delegatedTaskAwaitsWork(followupRuns, sourceChildControls)
              ? "waiting_for_children"
              : "result_available";
      const sourceChildThreadId = sourceTask.childThreadId;
      const heldForRestart =
        sourceTask.result === null &&
        taskWorkState === "result_available" &&
        (yield* Effect.suspend(() =>
          threadManagement.delegatedTaskResultPending(
            sourceChildThreadId,
            childRun?.delegatedTaskId,
          ),
        ).pipe(Effect.catchCause(() => Effect.succeed(false))));
      const workState =
        sourceTask.result !== null
          ? "result_available"
          : heldForRestart
            ? "working"
            : taskWorkState;
      const runStatus = taskStatusForRun(taskResultRun ?? childRun);
      const hasActiveChildRun = sourceChildControls.runs.some(ThreadManagementService.isActiveRun);
      const hasQueuedChildRun = sourceChildControls.runs.some(
        (run) => run.status === "queued" && run.queueHeld !== true,
      );
      const derivedStatus =
        heldForRestart || hasActiveChildRun || hasQueuedChildRun
          ? runStatus === "queued" || runStatus === "starting"
            ? runStatus
            : "running"
          : sourceTask.result !== null
            ? taskStatusForRun(
                sourceTask.status === "completed" ||
                  sourceTask.status === "failed" ||
                  sourceTask.status === "cancelled" ||
                  sourceTask.status === "interrupted"
                  ? { status: sourceTask.status }
                  : childRun,
              )
            : workState === "result_available"
              ? sourceTask.cancelledRunId !== undefined && runStatus === "completed"
                ? "interrupted"
                : runStatus
              : sourceTask.status === "failed" ||
                  sourceTask.status === "cancelled" ||
                  sourceTask.status === "interrupted"
                ? sourceTask.status
                : runStatus === "queued" || runStatus === "starting"
                  ? runStatus
                  : "running";

      if (sourceTask.status === "completed" || derivedStatus === "completed") {
        return yield* failure(
          "invalid_request",
          `Delegated task ${sourceTaskId} already completed and cannot be resumed.`,
        );
      }
      const sourceStatus =
        derivedStatus === "failed" ||
        derivedStatus === "interrupted" ||
        derivedStatus === "cancelled"
          ? derivedStatus
          : undefined;
      if (
        sourceStatus === undefined ||
        hasActiveChildRun ||
        hasQueuedChildRun ||
        heldForRestart ||
        (workState !== "result_available" &&
          sourceTask.status !== "failed" &&
          sourceTask.status !== "interrupted" &&
          sourceTask.status !== "cancelled")
      ) {
        return yield* failure(
          "invalid_request",
          `Delegated task ${sourceTaskId} is still active (${derivedStatus}) and cannot be resumed.`,
        );
      }

      return {
        sourceTask,
        sourceStatus,
        sourceChildControls,
        childRun,
        heldForRestart,
        taskResultRun,
        sourceChildThreadId,
        parentSubagents: parentRecords.subagents,
      };
    },
  );
  const resolveResumableSourceTask = Effect.fn("OrchestratorMcpService.resolveResumableSourceTask")(
    function* (
      scope: McpThreadInvocationScope,
      parentThread: Pick<OrchestrationV2ThreadShell, "worktreePath" | "projectId">,
      callerRole: string | undefined,
      sourceTaskId: NodeId,
      store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
    ) {
      const {
        sourceTask,
        sourceStatus,
        sourceChildControls,
        childRun,
        heldForRestart,
        taskResultRun,
        sourceChildThreadId,
        parentSubagents,
      } = yield* readResumableSourceState(scope, callerRole, sourceTaskId);
      let priorSummary: string | null = sourceTask.result?.trim() || null;
      if (priorSummary === null) {
        const terminalRun = latestTerminalResultRun(
          sourceChildControls,
          childRun,
          heldForRestart ? taskResultRun : undefined,
        );
        const reportRuns =
          taskResultRun !== undefined
            ? delegatedTaskReportRuns(sourceChildControls, taskResultRun)
            : [];
        const resultRunIds = [
          ...new Set(
            [
              taskResultRun?.id,
              terminalRun?.id,
              childRun?.id,
              ...reportRuns.map((run) => run.id),
            ].filter((id): id is RunId => id !== undefined),
          ),
        ];
        const resultRecords = yield* threadManagement
          .getThreadRecords(sourceChildThreadId, ["messages", "turnItems"], {
            messageRoles: ["assistant"],
            ...(resultRunIds.length > 0 ? { messageRunIds: resultRunIds } : {}),
            ...(resultRunIds.length > 0
              ? { turnItemRunIds: resultRunIds, turnItemOrdinalTypes: subagentReportToolTypes }
              : {}),
            turnItemTypes: subagentResultTurnItemTypes,
          })
          .pipe(Effect.catchCause(() => Effect.succeed(emptySubagentResultRecords)));
        const childProjection = {
          ...sourceChildControls,
          messages: [...sourceChildControls.messages, ...resultRecords.messages],
          turnItems: resultRecords.turnItems,
          lastTurnItemOrdinals: resultRecords.lastTurnItemOrdinals,
        };
        const targetRun = taskResultRun ?? terminalRun ?? childRun;
        const derived =
          targetRun !== undefined
            ? subagentResultForRun(
                { ...childProjection, runs: targetRun.id === taskResultRun?.id ? reportRuns : [] },
                targetRun,
              ).text
            : null;
        const fallbackErrorItem = resultRecords.turnItems.findLast(
          (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
            item.type === "error" && item.failure.message.trim().length > 0,
        );
        const fallbackAssistantItem = resultRecords.turnItems.findLast(
          (
            item,
          ): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
            item.type === "assistant_message" && item.text.trim().length > 0,
        );
        priorSummary =
          derived?.trim() ||
          fallbackErrorItem?.failure.message.trim() ||
          fallbackAssistantItem?.text.trim() ||
          null;
      }

      const history = Option.isNone(store)
        ? undefined
        : yield* store.value
            .provide(readTeamDelegatedTaskBudgetHistory(store.value.scope))
            .pipe(
              Effect.mapError(() =>
                failure("invalid_request", "Unable to read the source task's delegation history."),
              ),
            );
      const priorContext =
        history === undefined
          ? delegatedTaskContextByTaskId.get(sourceTask.id)
          : history.find((entry) => entry.taskId === sourceTask.id);
      if (priorContext !== undefined) {
        delegatedTaskContextByTaskId.set(sourceTask.id, priorContext);
      }
      const receiptBaseSha =
        (priorContext?.baseSha?.trim() ?? "").length > 0 || Option.isNone(store)
          ? null
          : yield* store.value.provide(listTeamCompletionReceipts(store.value.scope)).pipe(
              Effect.map(
                (receipts) =>
                  receipts.find((receipt) => receipt.taskId === sourceTask.id)?.baseSha?.trim() ||
                  null,
              ),
              Effect.catchCause(() => Effect.succeed(null)),
            );
      const priorWorktreePath = sourceChildControls.thread.worktreePath?.trim() || null;
      const priorBranch = sourceChildControls.thread.branch?.trim() || null;
      const parentWorktreePath = parentThread.worktreePath?.trim() || null;
      const hasPriorIsolatedWorktree =
        priorWorktreePath !== null &&
        normalizeProjectPathForDispatch(priorWorktreePath) !==
          (parentWorktreePath === null ? "" : normalizeProjectPathForDispatch(parentWorktreePath));
      const priorRoot = hasPriorIsolatedWorktree
        ? priorWorktreePath
        : priorContext?.root?.trim() || undefined;
      const originalBaseSha = priorContext?.baseSha?.trim() || receiptBaseSha || null;
      const childThreadModelSelection = sourceChildControls.thread?.modelSelection;
      const priorModelSelection: ModelSelection | undefined =
        sourceTask.modelSelection !== undefined
          ? sourceTask.modelSelection.options === undefined &&
            childThreadModelSelection !== undefined &&
            childThreadModelSelection.instanceId === sourceTask.modelSelection.instanceId &&
            childThreadModelSelection.model === sourceTask.modelSelection.model &&
            childThreadModelSelection.options !== undefined
            ? { ...sourceTask.modelSelection, options: childThreadModelSelection.options }
            : sourceTask.modelSelection
          : childThreadModelSelection;

      return {
        sourceTask,
        sourceChildThreadId,
        sourceStatus,
        parentSubagents,
        history,
        priorContext,
        priorSummary,
        priorWorktreePath,
        literalWorktreePath: sourceChildControls.thread.worktreePath,
        worktreeProjectId: sourceChildControls.thread.projectId,
        priorBranch,
        hasPriorIsolatedWorktree,
        priorRoot,
        originalBaseSha,
        priorModelSelection,
      } as const;
    },
  );

  const loadRecoveryContext = Effect.fn("OrchestratorMcpService.loadRecoveryContext")(
    function* (input: {
      readonly scope: McpThreadInvocationScope;
      readonly resumeSource: Effect.Success<ReturnType<typeof resolveResumableSourceTask>>;
      readonly effectiveChecklistItemId: string | undefined;
      readonly recoveryRoot: string | undefined;
      readonly originalBaseSha: string | null;
      readonly worktreeReused: boolean;
      readonly effectiveHandoffTaskIds: ReadonlyArray<NodeId> | undefined;
      readonly explicitHandoffTaskIds: ReadonlyArray<NodeId> | undefined;
      readonly store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>;
    }) {
      const {
        scope,
        resumeSource,
        effectiveChecklistItemId,
        recoveryRoot,
        originalBaseSha,
        worktreeReused,
        effectiveHandoffTaskIds,
        explicitHandoffTaskIds,
        store,
      } = input;

      const gitStatusResult =
        recoveryRoot === undefined
          ? null
          : yield* gitDriver
              .execute({
                operation: "OrchestratorMcpService.recoveryGitStatus",
                cwd: recoveryRoot,
                args: ["-c", "core.quotePath=false", "--no-optional-locks", "status", "--short"],
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.map((out) => (Number(out.exitCode) === 0 ? out.stdout.trimEnd() : null)),
                Effect.catchCause(() => Effect.succeed(null)),
              );

      const gitDiffNumstatResult =
        recoveryRoot === undefined || originalBaseSha === null
          ? null
          : yield* gitDriver
              .execute({
                operation: "OrchestratorMcpService.recoveryDiffNumstat",
                cwd: recoveryRoot,
                args: [
                  "-c",
                  "core.quotePath=false",
                  "--no-optional-locks",
                  "diff",
                  "--numstat",
                  "--no-renames",
                  originalBaseSha,
                  "--",
                ],
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.map((out) => (Number(out.exitCode) === 0 ? out.stdout.trimEnd() : null)),
                Effect.catchCause(() => Effect.succeed(null)),
              );

      const scratchpadTail = Option.isNone(store)
        ? ""
        : yield* store.value
            .provide(
              readTeamScratchpadNotes(store.value.scope, {
                limit: 10,
                maxBytes: RECOVERY_SCRATCHPAD_TAIL_MAX_BYTES,
              }),
            )
            .pipe(
              Effect.map((page) => page.notes.trim()),
              Effect.catchCause(() => Effect.succeed("")),
            );

      const explicitSet = new Set(explicitHandoffTaskIds ?? []);
      const inheritedHandoffIds = (resumeSource.priorContext?.handoffTaskIds ?? []).filter(
        (id) => !explicitSet.has(id),
      );
      const inheritedHandoffBlocks: Array<string> = [];
      if (inheritedHandoffIds.length > 0) {
        const siblingTasks = yield* loadTasks(scope.thread.threadId, inheritedHandoffIds).pipe(
          Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<OrchestrationV2Subagent>)),
        );
        for (const handoffId of inheritedHandoffIds) {
          const sibling = siblingTasks.find(
            (candidate) =>
              candidate.id === handoffId &&
              candidate.threadId === scope.thread.threadId &&
              candidate.origin === "app_owned" &&
              candidate.status === "completed",
          );
          const summary = sibling?.result?.trim();
          if (summary !== undefined && hasDelegatedFinalSummary(summary)) {
            inheritedHandoffBlocks.push(`#### Handoff (${handoffId})\n${summary}`);
          }
        }
      }

      const metadataLines = [
        `- sourceTaskId: ${resumeSource.sourceTask.id}`,
        `- sourceStatus: ${resumeSource.sourceStatus}`,
        ...(effectiveChecklistItemId === undefined
          ? []
          : [`- checklistItemId: ${effectiveChecklistItemId}`]),
        ...(originalBaseSha === null ? [] : [`- originalBaseSha: ${originalBaseSha}`]),
        ...(recoveryRoot === undefined ? [] : [`- workspaceRoot: ${recoveryRoot}`]),
        ...(worktreeReused ? ["- worktreeReused: true"] : []),
        ...(effectiveHandoffTaskIds !== undefined && effectiveHandoffTaskIds.length > 0
          ? [`- handoffTaskIds: ${effectiveHandoffTaskIds.join(", ")}`]
          : []),
      ];

      const sections: Array<string> = [
        `Resuming from prior delegated task ${resumeSource.sourceTask.id} (status: ${resumeSource.sourceStatus}). Continue from the existing workspace state instead of redoing completed work.`,
        `### Metadata\n${metadataLines.join("\n")}`,
      ];

      if (gitStatusResult !== null) {
        const statusBody =
          gitStatusResult.length === 0
            ? "(clean)"
            : truncateRecoveryUtf8(gitStatusResult, RECOVERY_GIT_STATUS_MAX_BYTES, "git status");
        sections.push(`### Git status\n\`\`\`\n${statusBody}\n\`\`\``);
      }

      if (gitDiffNumstatResult !== null && originalBaseSha !== null) {
        const diffBody =
          gitDiffNumstatResult.length === 0
            ? "(no diff)"
            : truncateRecoveryUtf8(
                gitDiffNumstatResult,
                RECOVERY_GIT_DIFF_MAX_BYTES,
                "git diff --numstat",
              );
        sections.push(
          `### Git diff --numstat (vs ${originalBaseSha})\n\`\`\`\n${diffBody}\n\`\`\``,
        );
      }

      if (resumeSource.priorSummary !== null && resumeSource.priorSummary.length > 0) {
        sections.push(
          `### Prior partial summary / error\n${truncateRecoveryUtf8(
            resumeSource.priorSummary,
            RECOVERY_PRIOR_SUMMARY_MAX_BYTES,
            "prior summary",
          )}`,
        );
      }

      if (inheritedHandoffBlocks.length > 0) {
        sections.push(
          `### Prior handoffs\n${truncateRecoveryUtf8(
            inheritedHandoffBlocks.join("\n\n"),
            RECOVERY_PRIOR_HANDOFFS_MAX_BYTES,
            "prior handoffs",
          )}`,
        );
      }

      if (scratchpadTail.length > 0) {
        sections.push(
          `### Latest ec_scratchpad tail\n${truncateRecoveryUtf8(
            scratchpadTail,
            RECOVERY_SCRATCHPAD_TAIL_MAX_BYTES,
            "scratchpad tail",
          )}`,
        );
      }

      return sections.join("\n\n");
    },
  );

  // The follower records the result here when the linked thread ends.
  const readRemoteTask = Effect.fn("OrchestratorMcpService.readRemoteTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    suppressDeliveredResult = false,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? (yield* remoteDelegation.runStatus(scope, task)) === "starting"
          ? "starting"
          : "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    if (terminal) yield* settleProjectedTask(task);
    const alreadyDelivered =
      suppressDeliveredResult &&
      terminal &&
      waitDeliveredTaskRunByTaskId.has(task.id) &&
      waitDeliveredTaskRunByTaskId.get(task.id) === null;

    const nowMs = yield* Clock.currentTimeMillis;
    return {
      taskId: task.id,
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      summary: alreadyDelivered && task.result !== null ? WAIT_DELIVERED_RESULT_NOTE : task.result,
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: terminal && !alreadyDelivered ? task.result : null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
      durationMs: elapsedMs(task.startedAt, task.completedAt, !terminal, nowMs),
      activeDurationMs: null,
      usage: null,
    } satisfies OrchestratorMcpDelegateTaskResult;
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId, _timeoutMs: number) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* readTask(scope, taskId);
      if (endsTaskWait(initial.result)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.result.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  event.type !== "subagent.updated" ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => readTask(scope, taskId)),
        Stream.filter(({ result }) => endsTaskWait(result)),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs))),
  );

  const refExists = (cwd: string, revision: string) =>
    gitDriver.resolveCommit({ cwd, revision }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const resolveScheduledTaskBaseRef = Effect.fn(
    "OrchestratorMcpService.resolveScheduledTaskBaseRef",
  )(function* (cwd: string) {
    const remoteName = yield* gitDriver
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    const conventional = ["main", "master"];
    if (remoteName !== null) {
      const remoteDefault = yield* gitDriver
        .resolveDefaultBranchName(cwd, remoteName)
        .pipe(Effect.orElseSucceed(() => null));
      // Fetch does not update a recorded HEAD, so it can outlive the branch it names.
      for (const branch of remoteDefault === null
        ? conventional
        : [remoteDefault, ...conventional]) {
        // Launch resolves a bare name through a local branch's upstream, or else assumes `origin`.
        if (yield* refExists(cwd, `refs/remotes/${remoteName}/${branch}`)) {
          return `${remoteName}/${branch}`;
        }
      }
    }
    // Local-only repositories, or a remote with neither a usable HEAD nor a conventional branch.
    for (const branch of conventional) {
      if (yield* refExists(cwd, `refs/heads/${branch}`)) return branch;
    }
    return "main";
  });

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    return {
      type: "worktree" as const,
      baseRef: yield* resolveScheduledTaskBaseRef(workspaceRoot),
      startFromOrigin: true,
    };
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    },
  );

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = Effect.fn("OrchestratorMcpService.summarizeScheduledTask")(
    function* (
      scope: McpInvocationScope,
      caller: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
        readonly limits: {
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        };
      },
      task: ScheduledTask,
    ) {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
      );
    },
  );

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = Effect.fn("OrchestratorMcpService.loadScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Effect.fn.Return<ScheduledTask, OrchestratorMcpFailure> {
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    for (const modes of yield* scheduledTaskRunModes(task)) {
      yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
    }
    return task;
  });

  const domainEvents = threadManagement.streamDomainEvents;
  if (Stream.isStream(domainEvents)) {
    yield* domainEvents.pipe(
      Stream.runForEach((event) => {
        if (event.type === "run.created" || event.type === "run.updated") {
          recentRunSelections.set(event.payload.id, event.payload.modelSelection);
          if (recentRunSelections.size > 512) {
            const oldest = recentRunSelections.keys().next().value;
            if (oldest !== undefined) recentRunSelections.delete(oldest);
          }
          return Effect.void;
        }
        if (
          event.type === "turn-item.updated" &&
          event.payload.type === "error" &&
          event.payload.status === "failed" &&
          event.payload.failure?.class === "usage_limit"
        ) {
          const failure = event.payload.failure;
          const runId = event.payload.runId;
          if (runId === null) return Effect.void;
          return Effect.gen(function* () {
            const cachedSelection = recentRunSelections.get(runId);
            const selection =
              cachedSelection ??
              (yield* threadManagement.getThreadRecords(event.threadId, ["runs"]).pipe(
                Effect.map(
                  (records) => records.runs.find((run) => run.id === runId)?.modelSelection,
                ),
                Effect.orElseSucceed(() => undefined),
              ));
            if (selection === undefined) return;
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            usageLimitBreaker.recordFailure({
              instanceId: selection.instanceId,
              model: selection.model,
              resetAt: failure.resetAt,
              nowMs,
            });
          });
        }
        if (
          event.type === "subagent.updated" &&
          event.payload.origin === "app_owned" &&
          delegatedTaskTerminalStatus(event.payload.status) !== undefined
        ) {
          return settleProjectedTask(event.payload).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestrator-mcp.task-settlement-failed", {
                taskId: event.payload.id,
                cause,
              }),
            ),
          );
        }
        return Effect.void;
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestrator-mcp.task-settlement-stream-failed", { cause }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  return OrchestratorMcpService.of({
    decideChecklistCapExtension: Effect.fn("OrchestratorMcpService.decideChecklistCapExtension")(
      function* (input) {
        const checkLead = Effect.gen(function* () {
          const shell = yield* threadManagement
            .getThreadShell(input.threadId)
            .pipe(Effect.mapError(threadManagementFailure));
          if (shell === null || shell.deletedAt != null) {
            return yield* failure(
              "thread_not_found",
              "The checklist lead thread no longer exists.",
            );
          }
          if (shell.archivedAt !== null) {
            return yield* failure("thread_not_sendable", "The checklist lead thread is archived.");
          }
        });
        if (input.decision === "approve") yield* checkLead;
        const team = yield* resolveTeamScopeResult(input.threadId, {
          knownTeamThreadId: input.threadId,
        }).pipe(Effect.mapError(delegationBudgetReadFailure));
        if (Option.isNone(team)) {
          return yield* failure("orchestration_error", "Unable to read the checklist cap request.");
        }
        const approved = yield* team.value
          .provide(
            decideChecklistCapExtension(input, (item) =>
              checklistBudgetUsage(input.threadId, team.value, item.id, "fix").pipe(
                Effect.map((usage) => checklistCapSlotUsage(item, usage)),
              ),
            ),
          )
          .pipe(
            Effect.mapError((error) =>
              isOrchestratorMcpFailure(error) ? error : delegationBudgetReadFailure(error),
            ),
          );
        if (approved === undefined) return;

        yield* checkLead;
        const { fixIncrement, reviewIncrement } = approved.grant;
        const unconfirmed =
          "The cap was approved, but the continuation could not be confirmed. Retry the continuation in Mission Control.";
        let delivery = approved;
        for (let attempt = 0; attempt < 2; attempt++) {
          const command = {
            type: "message.dispatch",
            ...checklistCapContinuationIds(
              delivery.threadId,
              delivery.continuationDeliveryId ?? delivery.requestId,
            ),
            threadId: approved.threadId,
            text: `Mission Control approved checklist item ${quoteChecklistItemId(approved.checklistItemId)} (request ${approved.requestId}) for ${fixIncrement} fix round(s) and ${reviewIncrement} review round(s). If the blocked work is still needed, retry it for this item through delegate_task. Existing blockers and dependencies still apply.`,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            requireActiveThread: true,
          } as const;
          const dispatched = yield* threadManagement.dispatch(command).pipe(Effect.result);
          if (dispatched._tag === "Failure") {
            const error = dispatched.failure;
            if (
              attempt === 0 &&
              error._tag === "OrchestratorDispatchError" &&
              error.checklistCapReceiptCollision === true
            ) {
              const replacement = yield* team.value
                .provide(replaceChecklistCapContinuationDelivery(team.value.scope, delivery))
                .pipe(Effect.mapError(delegationBudgetReadFailure));
              if (replacement === undefined) return;
              delivery = replacement;
              continue;
            }
            return yield* failure(
              "orchestration_error",
              `${unconfirmed} ${threadManagementFailure(error).message}`,
            );
          }
          const { storedEvents } = dispatched.success;
          const legacy = legacyChecklistCapContinuation(command);
          if (
            !hasChecklistCapContinuation(storedEvents, command) &&
            (legacy === undefined || !hasChecklistCapContinuation(storedEvents, legacy))
          ) {
            return yield* failure("orchestration_error", unconfirmed);
          }
          yield* team.value
            .provide(confirmChecklistCapContinuation(team.value.scope, delivery))
            .pipe(Effect.mapError(delegationBudgetReadFailure));
          return;
        }
      },
    ),
    requestChecklistCapExtension: Effect.fn("OrchestratorMcpService.requestChecklistCapExtension")(
      function* (scope, input) {
        const threadId = scope.thread?.threadId;
        if (!threadId || scope.thread?.subagent || !scope.capabilities.has("orchestration"))
          return yield* failure(
            "capability_denied",
            "Only the active lead may extend a checklist cap.",
          );
        const store = yield* resolveDelegationTeamScope(threadId, true);
        if (Option.isNone(store) || store.value.scope.teamThreadId !== threadId)
          return yield* failure(
            "capability_denied",
            "Only the active lead may extend a checklist cap.",
          );
        const team = store.value;
        return yield* withTeamDelegatedTaskRegistration(
          team.scope,
          Effect.gen(function* () {
            const readActiveLead = Effect.fn("OrchestratorMcpService.readActiveCapLead")(function* (
              expectedRunId?: RunId,
            ) {
              const shell = yield* threadManagement
                .getThreadShell(threadId)
                .pipe(Effect.mapError(threadManagementFailure));
              if (
                !isLiveCallerShell(shell, scope.thread?.providerInstanceId) ||
                !shell?.activeRunId ||
                shell.deletedAt != null ||
                isDelegatedAppThread(shell) ||
                (expectedRunId !== undefined && shell.activeRunId !== expectedRunId)
              ) {
                return yield* failure(
                  "parent_not_active",
                  "The calling lead no longer owns an active run.",
                );
              }
              const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
                runIds: [shell.activeRunId],
              });
              const run = runs.find((candidate) => candidate.id === shell.activeRunId);
              if (
                run === undefined ||
                !ThreadManagementService.isActiveRun(run) ||
                run.providerInstanceId !== scope.thread?.providerInstanceId ||
                run.modelSelection.instanceId !== run.providerInstanceId
              ) {
                return yield* failure(
                  "parent_not_active",
                  "The calling lead no longer owns an active run.",
                );
              }
              return { shell, run };
            });
            const initialLead = yield* readActiveLead();
            const runId = initialLead.run.id;
            const budget = yield* Effect.cached(
              checklistBudgetUsage(
                threadId,
                team,
                input.checklistItemId?.trim() ?? "",
                "extension",
              ),
            );
            return yield* team.provide(
              requestChecklistCapExtension(
                team.scope,
                input,
                (item, grant) =>
                  Effect.gen(function* () {
                    const { attempts, reviewCount, fixes, contexts, tasks } = yield* budget;
                    const limits = checklistDelegationLimits(item);
                    const exhausted =
                      (grant.reviewIncrement > 0 && reviewCount >= limits.review) ||
                      (grant.fixIncrement > 0 &&
                        fixes.count >= limits.fix &&
                        fixes.fixForReviewTaskId !== undefined);
                    const rounds = exhausted ? advancingReview(attempts) : undefined;
                    if (!rounds) return false;
                    yield* readActiveLead(runId);
                    const verified = yield* Effect.gen(function* () {
                      const records = yield* team.provide(
                        listTeamCompletionReceiptRecords(team.scope, { strict: true }),
                      );
                      for (const round of rounds) {
                        const review = round.taskId && contexts.get(round.taskId);
                        if (
                          !review ||
                          review.registrationState !== "bound" ||
                          !review.childThreadId ||
                          tasks.get(review.taskId)?.childThreadId !== review.childThreadId ||
                          review.handoffTaskIds?.length !== 1
                        )
                          return false;
                        const id = review.handoffTaskIds[0]!;
                        const implementation = contexts.get(id);
                        if (
                          round === rounds[1] &&
                          implementation?.fixForReviewTaskId !== rounds[0].taskId
                        )
                          return false;
                        const record = records.find((entry) => entry.receipt.taskId === id);
                        if (
                          !record ||
                          (yield* receiptFingerprint(
                            scope,
                            item,
                            record,
                            tasks.get(id),
                            implementation,
                          )) !== round.diffFingerprint
                        )
                          return false;
                        yield* team.provide(verifyTeamCompletionReceiptPatch(team.scope, record));
                      }
                      return true;
                    }).pipe(Effect.catchCause(() => Effect.succeed(false)));
                    yield* readActiveLead(runId);
                    return verified;
                  }),
                (item) => Effect.map(budget, (usage) => checklistCapSlotUsage(item, usage)),
                Effect.gen(function* () {
                  const providers =
                    initialLead.shell.runtimeMode === "full-access" ? yield* loadProviders : [];
                  const { shell, run } = yield* readActiveLead(runId);
                  const provider = providers.find(
                    (candidate) => candidate.instanceId === run.modelSelection.instanceId,
                  );
                  const ceiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
                  return (
                    provider !== undefined &&
                    (ceiling === undefined || ceiling === "full-access") &&
                    providerRuntimeMode(shell.runtimeMode, provider.supportedRuntimeModes) ===
                      "full-access" &&
                    shell.interactionMode === "default"
                  );
                }),
              ),
            );
          }),
        );
      },
    ),
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const projectId = yield* resolveProjectTarget(parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside an Egress Code thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      const modelSelection =
        parent?.thread.modelSelection ?? (yield* projectDefaultModelSelection(project));
      // Never end on a lone high surrogate, which renders as a broken character.
      const derivedTitle = (input.prompt.split("\n")[0]?.trim() ?? "")
        .slice(0, 80)
        .replace(/[\uD800-\uDBFF]$/, "");
      const title = input.title ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task");
      const upsertInput: ScheduledTaskUpsertInput = {
        title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId,
        threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
        threadMode: input.freshSession
          ? "fresh_session"
          : bindToCurrentThread
            ? "continue"
            : "new_thread",
        workspaceStrategy: yield* scheduledTaskWorkspaceStrategy(bindToCurrentThread, projectId),
        modelSelection,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        createdBy: "agent",
        creationSource: "mcp",
        // Scope the idempotency key by provider session so two callers
        // reusing the same clientRequestId cannot collide on one task row.
        ...(input.clientRequestId === undefined
          ? {}
          : {
              commandId: stableCommandId({
                scope,
                requestKey: input.clientRequestId,
                operation: "schedule-task",
              }),
            }),
      };
      const { task } = yield* scheduledTasks
        .upsert(upsertInput)
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(scope, { parent, limits }, task);
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent } = yield* loadCaller(scope, []);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        return {
          tasks: tasks
            .filter(
              (task) =>
                (projectId === undefined || task.projectId === projectId) &&
                (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
            )
            .map((task) => scheduledTaskSummary(task, false)),
        };
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside an Egress Code thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        // A save keeps a bound thread unless the task goes back to new threads, so this pair
        // would leave runs in the old thread.
        if (
          input.bindToCurrentThread === false &&
          input.freshSession === true &&
          existing.threadId !== null
        ) {
          return yield* failure(
            "invalid_request",
            "To move this task to a new thread with fresh sessions, first unbind it with bindToCurrentThread: false, then set freshSession: true in a second call.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        // Reset the workspace only when the binding flips, so unbinding cannot leave runs in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          title: input.title ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          threadMode:
            input.freshSession === undefined && input.bindToCurrentThread === undefined
              ? scheduledTaskThreadMode(existing)
              : (input.freshSession ??
                  (input.bindToCurrentThread !== false &&
                    scheduledTaskThreadMode(existing) === "fresh_session"))
                ? "fresh_session"
                : threadId === null &&
                    (input.bindToCurrentThread === false ||
                      scheduledTaskThreadMode(existing) === "new_thread")
                  ? "new_thread"
                  : "continue",
          workspaceStrategy,
          modelSelection: existing.modelSelection,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Asking for a secret requires an active run owned by this MCP provider session.",
        );
      }
      // A secret the user already pasted needs no card: it goes straight to a file.
      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: yield* requestKey(input.clientRequestId),
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file };
      }
      const runId = run.id;
      const nodeId = run.rootNodeId;
      const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
      const turnItemId = TurnItemId.make(
        `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
      );
      const record = (secretStatus: "pending" | "cancelled") =>
        threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `secret-${secretStatus}`,
            }),
            threadId: threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            ...(input.url === undefined ? {} : { url: input.url }),
            ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
            ...(input.delivery === "file" ? { delivery: "file" as const } : {}),
            secretStatus,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not record the secret request: ${errorMessage(error)}`,
              ),
            ),
          );
      yield* record("pending");
      // Only this call can hand the agent its ref, so the card must not
      // outlive it: a timeout, a failed wait or an aborted call closes it as
      // cancelled.
      const closeCard = record("cancelled").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a secret request card", { error: error.message }),
        ),
      );

      const answered = yield* Effect.gen(function* () {
        while (true) {
          const projection = yield* threadManagement
            .getThreadRecords(threadId, ["runs", "turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Unable to read the secret request: ${errorMessage(error)}`,
                ),
              ),
            );
          const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
          if (item?.type === "secret_request" && item.secretStatus !== "pending") {
            return item.secretStatus;
          }
          const current = projection.runs.find((candidate) => candidate.id === runId);
          if (
            current === undefined ||
            ThreadManagementService.isTerminalRunStatus(current.status)
          ) {
            yield* record("cancelled");
            return "cancelled" as const;
          }
          // A steering restart replaced the run's root, so this request belonged to
          // the superseded attempt: its card can never be answered into that attempt,
          // and the call must stop blocking the agent's turn.
          if (current.rootNodeId !== nodeId) {
            yield* record("cancelled");
            return "cancelled" as const;
          }
          yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
        }
      }).pipe(
        Effect.timeoutOption(
          Duration.millis(
            Math.min(
              input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
              MAX_SECRET_REQUEST_TIMEOUT_MS,
            ),
          ),
        ),
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : closeCard)),
      );
      if (Option.isNone(answered)) yield* closeCard;
      const status = Option.isSome(answered)
        ? answered.value
        : yield* threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "secret_request" &&
                  (item.secretStatus === "saved" || item.secretStatus === "declined")
                  ? item.secretStatus
                  : ("timed_out" as const);
              }),
              Effect.orElseSucceed(() => "timed_out" as const),
            );
      yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (input.delivery === "file") {
        const file = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, file };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId: threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const slot = yield* activeTeamSlot(scope, parent);
      const providers = yield* loadProviders;
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const inherited = parent?.thread.modelSelection;
      const searchTerms = input.search?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      const projectOverrides =
        parent === undefined
          ? undefined
          : settings.projectSettingsOverrides?.[parent.thread.projectId];
      const resolvedProjectCapabilitiesSettings = resolveProjectSettings(
        settings,
        parent?.thread.projectId ?? null,
      ).settings;
      const roleAssignments =
        parent?.thread.agentRoleAssignments ??
        resolvedProjectCapabilitiesSettings.agentRoleAssignments;
      const routineSelections = normalizeAgentRoles(
        parent?.thread.agentRoles ??
          resolvedProjectCapabilitiesSettings.agentRoles ??
          DEFAULT_AGENT_ROLES,
      ).flatMap((role) => (role.routineModelSelection ? [role.routineModelSelection] : []));
      const roster =
        slot != null && parent
          ? yield* selectedRoster(parent.thread, slot, settings, providers, [
              ...orchestrationCapableInstanceIds,
            ])
          : undefined;
      const teamSelections =
        slot === null
          ? []
          : roster
            ? roster.roles.flatMap((role) => {
                if (role.id === "orchestrator") return [];
                const assigned = ownRoleAssignment(roster.assignments, role.id);
                return assigned && roster.available(assigned) ? [assigned] : [];
              })
            : roleAssignments?.orchestrator !== undefined && Object.keys(roleAssignments).length > 1
              ? [...Object.values(roleAssignments), ...routineSelections]
              : undefined;
      const isTeamMode =
        slot !== undefined || (teamSelections !== undefined && searchTerms.length === 0);
      const cacheKey = serializeCapabilitiesCacheKey({
        projectId: parent?.thread.projectId ?? null,
        inheritedInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        searchTerms,
        isTeamMode,
        slot,
        teamSelections: teamSelections ?? null,
        capableIds: [...orchestrationCapableInstanceIds].toSorted(),
        favorites: settings.favorites ?? [],
        preferences: settings.providerModelPreferences ?? {},
        projectProviderInstances: projectOverrides?.providerInstances ?? null,
        globalProviderInstances: settings.providerInstances ?? null,
        providers: providers.map((p) => ({
          id: p.instanceId,
          driver: p.driver,
          displayName: p.displayName ?? null,
          enabled: p.enabled,
          status: p.status,
          installed: p.installed,
          available: isProviderAvailable(p),
          unavailableReason: p.unavailableReason ?? null,
          modes: p.supportedRuntimeModes ?? [],
          models: p.models.map((m) => ({
            slug: m.slug,
            name: m.name,
            isCustom: m.isCustom,
            isLegacy: m.isLegacy ?? false,
            options: m.capabilities?.optionDescriptors ?? [],
          })),
        })),
      });
      const cacheProjectKey = parent?.thread.projectId ?? null;
      let snapshot = capabilitiesSnapshotCache.get(cacheProjectKey);
      if (snapshot?.key !== cacheKey) {
        const teamModelsByInstance = new Map<string, Set<string>>();
        if (isTeamMode && teamSelections !== undefined) {
          for (const selection of teamSelections) {
            if (!selection) continue;
            let set = teamModelsByInstance.get(selection.instanceId);
            if (!set) {
              set = new Set();
              teamModelsByInstance.set(selection.instanceId, set);
            }
            if (selection.model) set.add(selection.model);
          }
          if (slot === undefined && roleAssignments?.inspector === undefined) {
            const flashPatterns = [
              /gemini.*flash/i,
              /gpt-6-luna|codex-spark|mini|flash/i,
              /haiku/i,
              /^composer-2$/i,
            ];
            let addedFlash = false;
            for (const pattern of flashPatterns) {
              if (addedFlash) break;
              for (const provider of providers) {
                if (!provider.enabled || !isProviderAvailable(provider)) continue;
                const matched = provider.models.find((m) => pattern.test(m.slug));
                if (matched) {
                  let set = teamModelsByInstance.get(provider.instanceId);
                  if (!set) {
                    set = new Set();
                    teamModelsByInstance.set(provider.instanceId, set);
                  }
                  set.add(matched.slug);
                  addedFlash = true;
                  break;
                }
              }
            }
          }
        }
        const computedProviders = providers.flatMap((provider) => {
          // Snapshots list instances any project enables; delegate_task checks the caller's project.
          const enabledForCaller =
            parent === undefined ||
            resolveProjectProviderInstanceEnabled(
              settings,
              parent.thread.projectId,
              provider.instanceId,
            );
          if (isTeamMode) {
            const assignedModels = teamModelsByInstance.get(provider.instanceId);
            // A pre-resolved roster lists only teammates that can actually be
            // delegated to: providers disabled globally or for this project are out.
            if (
              !assignedModels ||
              assignedModels.size === 0 ||
              !provider.enabled ||
              !enabledForCaller
            )
              return [];
            const constraints = providerConstraints(
              enabledForCaller ? provider : { ...provider, enabled: false },
              orchestrationCapableInstanceIds.has(provider.instanceId),
            );
            const resolvedIds = [
              ...new Set(
                [...assignedModels].map(
                  (modelSlug) => advertisedModel(provider, modelSlug)?.slug ?? modelSlug,
                ),
              ),
            ];
            const models = resolvedIds.filter((id) => {
              const text = [
                id,
                advertisedModel(provider, id)?.name,
                provider.instanceId,
                provider.driver,
                provider.displayName,
              ]
                .join(" ")
                .toLowerCase();
              return searchTerms.every((term) => text.includes(term));
            });
            if (models.length === 0) return [];
            return [
              {
                providerInstanceId: provider.instanceId,
                driverKind: provider.driver,
                displayName: provider.displayName ?? null,
                models: models.map((id) => ({ id })),
                canRunChildTask: constraints.length === 0,
                canRunCrossProviderChildTask: constraints.length === 0,
                constraints: [...constraints],
              },
            ];
          }
          const constraints = providerConstraints(
            enabledForCaller ? provider : { ...provider, enabled: false },
            orchestrationCapableInstanceIds.has(provider.instanceId),
          );
          const { listed, omitted } = listCapabilityModels({
            provider,
            preferences: settings.providerModelPreferences?.[provider.instanceId],
            searchTerms,
            isPinned: (model) =>
              model.isCustom ||
              (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
              (settings.favorites ?? []).some(
                (favorite) =>
                  favorite.provider === provider.instanceId && favorite.model === model.slug,
              ),
          });
          return [
            {
              providerInstanceId: provider.instanceId,
              driverKind: provider.driver,
              displayName: provider.displayName ?? null,
              models: listed.map((model) => {
                const options = model.capabilities?.optionDescriptors ?? [];
                return {
                  id: model.slug,
                  ...(model.name.toLowerCase() === model.slug.toLowerCase()
                    ? {}
                    : { label: model.name }),
                  ...(options.length === 0 ? {} : { options: options.map(capabilityModelOption) }),
                };
              }),
              ...(omitted === 0 ? {} : { omittedModels: omitted }),
              ...(provider.supportedRuntimeModes === undefined ||
              provider.supportedRuntimeModes.length === 0
                ? {}
                : { runtimeModes: [...provider.supportedRuntimeModes] }),
              canRunChildTask: constraints.length === 0,
              canRunCrossProviderChildTask: constraints.length === 0,
              constraints: [...constraints],
            },
          ];
        });
        snapshot = {
          key: cacheKey,
          providers: computedProviders,
        };
        capabilitiesSnapshotCache.set(cacheProjectKey, snapshot);
      }
      return {
        parentThreadId: parent?.thread.id ?? null,
        inheritedProviderInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        inheritedOptions:
          knownOptions(
            inherited?.options,
            providers
              .find((provider) => provider.instanceId === inherited?.instanceId)
              ?.models.find((model) => model.slug === inherited?.model)?.capabilities
              ?.optionDescriptors,
          ) ?? [],
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        providers: snapshot.providers,
        features: {
          appOwnedSubagents: true,
          asyncPolling: true,
          cancellation: true,
          batchThreadCreation: true,
          threadManagement: true,
          incrementalThreadRead: true,
          scheduledTasks: true,
          maxBatchThreads: 20,
        },
      };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (caller, req, access) {
      const { scope, parent } = yield* loadThreadCaller(caller, "delegate_task");
      const callerRole = yield* resolveCallerDelegatedRole(scope, threadManagement, parent.thread);
      const denial = restrictedDelegateTaskDenial(callerRole, req);
      if (denial !== undefined) return yield* denial;
      const environmentId = PeerForwarding.remoteTarget(scope, req.target?.environmentId);
      const key = yield* requestKey(req.clientRequestId);
      const commandId =
        environmentId === undefined
          ? stableCommandId({ scope, requestKey: key, operation: "delegate-task" })
          : RemoteDelegation.remoteDelegationCommandId(scope.requestNamespace, key);
      const isCommittedCommand = Effect.fn("OrchestratorMcpService.isCommittedCommand")(function* (
        checkCommandId: CommandId,
        checkTaskId: NodeId,
      ) {
        const receiptFound = yield* threadManagement
          .hasReceipt(checkCommandId)
          .pipe(Effect.catchCause(() => Effect.undefined));
        if (receiptFound === true) return true;
        // hasReceipt masks receipt-store read errors as false, so also check the task projection.
        const subagentFound = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, ["subagents"], {
            subagentIds: [checkTaskId],
          })
          .pipe(
            Effect.map(
              (records) =>
                Array.isArray(records.subagents) &&
                records.subagents.some((candidate) => candidate.id === checkTaskId),
            ),
            Effect.catchCause(() => Effect.undefined),
          );
        if (subagentFound === true) return true;
        return receiptFound === false && subagentFound === false ? false : undefined;
      });
      const requireCommitState = Effect.fn("OrchestratorMcpService.requireCommitState")(function* (
        checkCommandId: CommandId,
        checkTaskId: NodeId,
      ) {
        const committed = yield* isCommittedCommand(checkCommandId, checkTaskId);
        if (committed === undefined) {
          return yield* failure("orchestration_error", "Unable to verify delegated task state.");
        }
        return committed;
      });
      const plannedRequestTaskId = IdAllocator.derive.delegatedTaskNode({ commandId });
      const pendingRemoteRunId =
        environmentId !== undefined && req.clientRequestId !== undefined
          ? yield* remoteDelegation.pendingRunId(scope, commandId, req)
          : undefined;
      if (access === "pending-linked-admission" && pendingRemoteRunId === undefined) {
        return yield* failure(
          "parent_not_active",
          "The calling provider no longer owns an active thread run.",
        );
      }
      const acceptedRequest =
        req.clientRequestId === undefined
          ? false
          : pendingRemoteRunId !== undefined ||
            (yield* requireCommitState(commandId, plannedRequestTaskId));
      const replayingAcceptedTeammate = acceptedRequest && req.teammateId !== undefined;
      const slot = acceptedRequest ? undefined : yield* activeTeamSlot(scope, parent);
      if (slot === null)
        return yield* failure("capability_denied", "Single Agent is active for this run.");
      let loadedSettings: ServerSettingsData | undefined;
      let effectiveRoles: ReadonlyArray<AgentRole> | undefined;
      const ensureEffectiveRoles = Effect.fn("OrchestratorMcpService.ensureEffectiveRoles")(
        function* () {
          loadedSettings ??= yield* serverSettings.getSettings.pipe(
            Effect.mapError(() =>
              failure("orchestration_error", "Unable to read server settings."),
            ),
          );
          effectiveRoles ??= normalizeAgentRoles(
            parent.thread.agentRoles ??
              resolveProjectSettings(loadedSettings, parent.thread.projectId).settings.agentRoles ??
              DEFAULT_AGENT_ROLES,
          );
          return { settings: loadedSettings, roles: effectiveRoles };
        },
      );
      const resumeTask =
        !acceptedRequest && environmentId === undefined && req.resumeFromTaskId !== undefined
          ? (yield* readResumableSourceState(scope, callerRole, req.resumeFromTaskId)).sourceTask
          : undefined;
      const preloadedResumeBrief =
        resumeTask === undefined ? undefined : yield* readDelegatedTaskBrief(resumeTask.id);
      let selectedTeammate: AgentRole | undefined;
      if (!acceptedRequest && slot === undefined && req.teammateId !== undefined) {
        const { settings, roles } = yield* ensureEffectiveRoles();
        const teammateId = req.teammateId;
        selectedTeammate = roles.find((role) => role.id === teammateId);
        if (selectedTeammate === undefined) {
          const assignments =
            parent.thread.agentRoleAssignments ??
            resolveProjectSettings(settings, parent.thread.projectId).settings.agentRoleAssignments;
          if (ownRoleAssignment(assignments, teammateId) !== undefined) {
            selectedTeammate = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === teammateId);
          }
        }
      }
      let pinned: ModelSelection | undefined;
      if (slot !== undefined) {
        const { settings } = yield* ensureEffectiveRoles();
        const roster = yield* selectedRoster(
          parent.thread,
          slot,
          settings,
          yield* loadProviders,
          yield* providerAdapters.list(),
        );
        effectiveRoles = roster.roles;
        const teammateId =
          req.teammateId ??
          (preloadedResumeBrief?.teammateId !== undefined &&
          (req.role === undefined ||
            matchesInheritedResumeRole(req.role, preloadedResumeBrief.teammateId))
            ? preloadedResumeBrief.teammateId
            : undefined);
        const matches = roster.roles.filter(
          (role) =>
            role.id !== "orchestrator" &&
            (teammateId !== undefined
              ? role.id === teammateId
              : req.role !== undefined &&
                agentTeamTeammateLane(role.id) === req.role &&
                ownRoleAssignment(roster.assignments, role.id) !== undefined),
        );
        selectedTeammate = matches.length === 1 ? matches[0] : undefined;
        if (!selectedTeammate) {
          const candidateIds = matches.map((role) => role.id);
          return yield* failure(
            "invalid_request",
            candidateIds.length > 1
              ? `Name one configured teammate from the selected team (pass teammateId: ${candidateIds.join(", ")}).`
              : "Name one configured teammate from the selected team.",
          );
        }
        pinned = ownRoleAssignment(roster.assignments, selectedTeammate.id);
        if (!pinned || !roster.available(pinned))
          return yield* failure(
            "provider_unavailable",
            "This teammate's selected provider, model or options are unavailable.",
          );
      }
      if (
        !acceptedRequest &&
        req.teammateId !== undefined &&
        (selectedTeammate === undefined || selectedTeammate.id === "orchestrator")
      ) {
        return yield* failure("invalid_request", "teammateId must name a configured teammate.");
      }
      const selectedLane =
        selectedTeammate === undefined ? undefined : agentTeamTeammateLane(selectedTeammate.id);
      if (selectedLane !== undefined && req.role !== undefined && req.role !== selectedLane) {
        return yield* failure("invalid_request", "role must match the selected teammate's lane.");
      }
      const priorSpecialistRole =
        resumeTask?.assignedRole !== undefined
          ? resolveSpecialistRoleId(resumeTask.assignedRole)
          : preloadedResumeBrief?.teammateId !== undefined
            ? (preloadedResumeBrief.resolvedSpecialistRole ??
              resolveTeammateSpecialistRoleId(preloadedResumeBrief.teammateId))
            : resumeTask === undefined || isPlannerPrompt(resumeTask.prompt)
              ? undefined
              : (preloadedResumeBrief?.resolvedSpecialistRole ??
                resolveSpecialistRoleId(
                  delegatedRoleFromPrompt(resumeTask.prompt) ??
                    (yield* loadDelegatedTaskContext(scope.thread.threadId, resumeTask.id))
                      ?.ownerRole,
                  resumeTask.prompt,
                  resumeTask.title,
                ));
      const resumedPerformanceInspection = priorSpecialistRole === "performance-specialist";
      if (
        resumedPerformanceInspection &&
        selectedTeammate !== undefined &&
        selectedTeammate.id !== (preloadedResumeBrief?.teammateId ?? "performance-specialist")
      ) {
        return yield* failure(
          "invalid_request",
          "teammateId must match the resumed Performance Inspector.",
        );
      }
      const effectiveLane = resumedPerformanceInspection ? "inspector" : selectedLane;
      const normalizedRequest = pinned
        ? {
            ...req,
            target: {
              projectId: req.target?.projectId,
              environmentId: req.target?.environmentId,
              providerInstanceId: pinned.instanceId,
              model: pinned.model,
              options: pinned.options ?? [],
            },
          }
        : req;
      const input =
        effectiveLane === undefined
          ? normalizedRequest
          : { ...normalizedRequest, role: effectiveLane };
      const implicitTeammateId =
        acceptedRequest || selectedTeammate !== undefined
          ? undefined
          : resumedPerformanceInspection
            ? (preloadedResumeBrief?.teammateId ?? "performance-specialist")
            : implicitAgentTeamTeammateId(input.role);
      const implicitTeammate =
        implicitTeammateId === undefined
          ? undefined
          : (yield* ensureEffectiveRoles()).roles.find((role) => role.id === implicitTeammateId);
      const authoritativeTeammate = selectedTeammate ?? implicitTeammate;

      const inheritedResumeTeammateId =
        selectedTeammate === undefined &&
        preloadedResumeBrief?.teammateId !== undefined &&
        (resumedPerformanceInspection ||
          matchesInheritedResumeRole(req.role, preloadedResumeBrief.teammateId))
          ? preloadedResumeBrief.teammateId
          : undefined;
      const inheritedResumeLane =
        inheritedResumeTeammateId === undefined
          ? undefined
          : agentTeamTeammateLane(inheritedResumeTeammateId);
      const hasExplicitOrInheritedTeammate =
        authoritativeTeammate !== undefined || inheritedResumeTeammateId !== undefined;
      const hasExplicitCoderRole = input.role === "implementation";
      const roleHeaderTask =
        hasExplicitOrInheritedTeammate || hasExplicitCoderRole ? undefined : input.task;
      const roleHeaderTitle =
        hasExplicitOrInheritedTeammate || hasExplicitCoderRole ? undefined : input.title;
      const specialistRole = resumedPerformanceInspection
        ? priorSpecialistRole
        : authoritativeTeammate !== undefined
          ? resolveTeammateSpecialistRoleId(authoritativeTeammate.id)
          : inheritedResumeTeammateId !== undefined
            ? (preloadedResumeBrief?.resolvedSpecialistRole ??
              resolveTeammateSpecialistRoleId(inheritedResumeTeammateId))
            : resolveSpecialistRoleId(input.role, roleHeaderTask, roleHeaderTitle);
      const resolvedRoleHint =
        authoritativeTeammate !== undefined
          ? specialistRole === "implementer"
            ? input.role
            : (specialistRole ?? input.role)
          : inheritedResumeTeammateId !== undefined
            ? specialistRole === "implementer"
              ? inheritedResumeLane
              : (specialistRole ?? inheritedResumeLane)
            : input.role;
      const performanceInspection =
        input.role !== "planner" && specialistRole === "performance-specialist";
      const readOnlySpecialistModes =
        performanceInspection ||
        (input.role !== "planner" &&
          (specialistRole === "architect" || specialistRole === "researcher"))
          ? readOnlySpecialistDelegationModes(input, specialistRole)
          : undefined;
      if (
        !acceptedRequest &&
        callerRole === "planner" &&
        (input.role !== "inspector" || performanceInspection)
      ) {
        return yield* failure(
          "capability_denied",
          "Planner delegates can only delegate to a local leaf Inspector in the shared checkout.",
        );
      }
      const hasTargetSelector =
        input.target?.providerInstanceId !== undefined ||
        input.target?.driverKind !== undefined ||
        input.target?.model !== undefined;
      const configuredTeammateId =
        authoritativeTeammate?.id ?? (performanceInspection ? specialistRole : undefined);
      const strictTeammateBinding = selectedTeammate !== undefined || performanceInspection;
      const enforceBoundTarget =
        (strictTeammateBinding || input.role === "inspector") && hasTargetSelector;
      const performanceRole =
        performanceInspection && !acceptedRequest
          ? (yield* ensureEffectiveRoles()).roles.find(
              (role) => role.id === "performance-specialist",
            )
          : undefined;
      if (
        performanceInspection &&
        !acceptedRequest &&
        !resumedPerformanceInspection &&
        performanceRole === undefined
      ) {
        return yield* failure(
          "invalid_request",
          "Performance Inspector requires the configured performance-specialist teammate.",
        );
      }
      const roleDefinitionFor = (roles: ReadonlyArray<AgentRole>) =>
        performanceInspection
          ? performanceRole
          : (authoritativeTeammate ??
            (input.role !== "general" ? findDelegatedRole(roles, input.role) : undefined) ??
            findDelegatedRole(roles, specialistRole) ??
            (input.role === undefined || input.role === "general"
              ? findDelegatedRole(roles, "general")
              : undefined));
      const resolvedSpecialistRole =
        authoritativeTeammate === undefined ? undefined : specialistRole;
      const matchesRoleSelection = (
        candidate: ModelSelection | undefined,
        providers: ReadonlyArray<ServerProvider>,
        remoteProviders?: ReadonlyMap<ModelSelection["instanceId"], RemoteProviderCapability>,
      ): candidate is ModelSelection => {
        if (candidate === undefined) return false;
        const target = input.target;
        const localProvider =
          remoteProviders === undefined
            ? providers.find((entry) => entry.instanceId === candidate.instanceId)
            : undefined;
        const remoteProvider = remoteProviders?.get(candidate.instanceId);
        const driver = remoteProvider?.driverKind ?? localProvider?.driver;
        const modelMatches =
          target?.model === undefined ||
          (remoteProvider === undefined
            ? resolveRequestedRoleModel(localProvider, candidate.model) ===
              resolveRequestedRoleModel(localProvider, target.model)
            : resolveRemoteRequestedRoleModel(remoteProvider, candidate.model) ===
              resolveRemoteRequestedRoleModel(remoteProvider, target.model));
        return (
          (target?.providerInstanceId === undefined ||
            target.providerInstanceId === candidate.instanceId) &&
          (target?.driverKind === undefined || target.driverKind === driver) &&
          modelMatches
        );
      };
      const bindRoleTarget = (
        selection: ModelSelection,
        providers: ReadonlyArray<ServerProvider>,
      ) => {
        const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
        const model =
          input.target?.model === undefined
            ? resolveConfiguredRoleModel(provider, selection.model)
            : resolveRequestedRoleModel(provider, selection.model);
        return { ...input.target, providerInstanceId: selection.instanceId, model };
      };
      const teammateTargetFailure = failure(
        "invalid_request",
        "teammateId requires a configured provider and model that match target. Omit the target selectors or pass the teammate's configured selection.",
      );
      const reuseWorktreeFromTaskId = input.reuseWorktreeFromTaskId;
      if (
        reuseWorktreeFromTaskId !== undefined &&
        (input.isolation === "worktree" ||
          input.resumeFromTaskId !== undefined ||
          callerRole === "planner" ||
          input.role === "planner")
      ) {
        return yield* failure(
          "invalid_request",
          "reuseWorktreeFromTaskId requires a new local shared task.",
        );
      }
      const latestActiveParentRun = parent.runs
        .filter(ThreadManagementService.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      const activeOwnedParentRun =
        latestActiveParentRun !== undefined &&
        latestActiveParentRun.rootNodeId !== null &&
        latestActiveParentRun.providerInstanceId === scope.thread.providerInstanceId
          ? latestActiveParentRun
          : undefined;
      // A receipt belongs to this provider session even after its parent run has ended.
      const acceptedTask =
        acceptedRequest && !activeOwnedParentRun
          ? (yield* loadTasks(scope.thread.threadId, [plannedRequestTaskId])).find(
              (task) => task.id === plannedRequestTaskId,
            )
          : undefined;
      const replayRun =
        acceptedTask?.runId && acceptedTask.teamSlot
          ? (yield* loadThreadRecords(scope.thread.threadId, ["runs"], {
              runIds: [acceptedTask.runId],
            })).runs.find(
              (run) =>
                run.id === acceptedTask.runId &&
                run.providerInstanceId === scope.thread.providerInstanceId &&
                run.rootNodeId !== null,
            )
          : undefined;
      const dispatchParentRun = activeOwnedParentRun ?? replayRun;
      if (activeOwnedParentRun !== undefined) {
        pruneStaleReviewRetryState(scope.thread.threadId, activeOwnedParentRun.id);
      }
      const mayBeReviewDelegation =
        activeOwnedParentRun !== undefined &&
        (isReviewOrAuditDelegation({
          role: resolvedRoleHint,
          task: roleHeaderTask,
          title: roleHeaderTitle,
        }) ||
          input.resumeFromTaskId !== undefined);
      const reviewRetryInput = {
        role: resolvedRoleHint,
        task: roleHeaderTask,
        title: roleHeaderTitle,
        resumeFromTaskId: input.resumeFromTaskId,
        checklistItemId: input.checklistItemId,
      };
      const explicitTokenBudgetOverride = input.tokenBudget !== undefined;
      const resumeFromTaskId = input.resumeFromTaskId;
      const requestedChecklistItemId = input.checklistItemId?.trim() || undefined;
      const requestedOwnerRole = performanceInspection
        ? specialistRole
        : normalizeDelegatedOwnerRole(resolvedRoleHint, roleHeaderTask, roleHeaderTitle);
      const requestedHandoffTaskIds =
        input.handoffTaskIds === undefined || input.handoffTaskIds.length === 0
          ? undefined
          : ([...new Set(input.handoffTaskIds)] as ReadonlyArray<NodeId>);
      // Guidance only: settlement independently re-reads the selected receipt.
      const selectedCandidateReceiptId = (
        store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
        checklistItemId: string | undefined,
        ownerRole: string | undefined,
      ) =>
        Option.isNone(store) ||
        checklistItemId === undefined ||
        !isIndependentReviewerRole(ownerRole)
          ? Effect.undefined
          : store.value.provide(readTeamCandidateIndex(store.value.scope, checklistItemId)).pipe(
              Effect.map((index) => index?.selectedReceiptId ?? undefined),
              Effect.orElseSucceed(() => undefined),
            );
      const validateChecklistItem = Effect.fn(
        "OrchestratorMcpService.validateDelegatedChecklistItem",
      )(function* (
        store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
        options: {
          readonly checklistItemId: string | undefined;
          readonly claimToken: string;
          readonly expectedPreviousClaimToken?: string | undefined;
          readonly allowFailedReassign?: boolean | undefined;
          readonly isReviewAttachment?: boolean | undefined;
        },
      ) {
        if (options.checklistItemId === undefined || Option.isNone(store)) return;
        const checklist = yield* readDelegationChecklist(store.value);
        const item = checklist.items.find((candidate) => candidate.id === options.checklistItemId);
        if (item === undefined) {
          return yield* failure(
            "invalid_request",
            `Checklist item ${options.checklistItemId} does not exist.`,
          );
        }
        if (item.circuitBreakerTripped === true) {
          const summaryBlock =
            item.circuitBreakerSummary !== undefined && item.circuitBreakerSummary.trim().length > 0
              ? `\n${item.circuitBreakerSummary.trim()}`
              : "";
          return yield* failure(
            "invalid_request",
            `Checklist item ${options.checklistItemId} has its circuit breaker tripped. Escalate to Planner to revise text, acceptanceCriteria, verifyCmd, or files before retrying Coder.${summaryBlock}`,
          );
        }
        const unfinished =
          !options.isReviewAttachment &&
          item.dependsOn?.find(
            (id) =>
              checklist.items.find((candidate) => candidate.id === id)?.status !== "completed",
          );
        if (unfinished) {
          return yield* failure(
            "invalid_request",
            `Checklist item ${item.id} depends on ${unfinished}. Complete that item before dispatching this task.`,
          );
        }
        if (options.allowFailedReassign === true && item.status === "failed") {
          return;
        }
        if (options.isReviewAttachment === true) {
          if (item.status === "blocked") {
            return yield* failure(
              "invalid_request",
              `Checklist item ${options.checklistItemId} is blocked.`,
            );
          }
          if (item.status === "failed") {
            return yield* failure(
              "invalid_request",
              `Checklist item ${options.checklistItemId} is marked failed. Reassign it or resume the failed task via resumeFromTaskId.`,
            );
          }
          return;
        }
        if (
          item.status === "in_progress" &&
          (item.claim === undefined || item.claim === options.claimToken)
        ) {
          return;
        }
        if (
          options.expectedPreviousClaimToken !== undefined &&
          item.status === "in_progress" &&
          item.claim === options.expectedPreviousClaimToken
        ) {
          return;
        }
        if (item.status !== "pending") {
          return yield* failure(
            "invalid_request",
            item.status === "completed"
              ? `Checklist item ${options.checklistItemId} is already completed.`
              : item.status === "failed"
                ? `Checklist item ${options.checklistItemId} is marked failed. Reassign it or resume the failed task via resumeFromTaskId.`
                : item.status === "blocked"
                  ? `Checklist item ${options.checklistItemId} is blocked.`
                  : `Checklist item ${options.checklistItemId} is already in progress.`,
          );
        }
      });
      const preparePreDispatchTeamRegistration = Effect.fn(
        "OrchestratorMcpService.preparePreDispatchTeamRegistration",
      )(function* (
        store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
        registration: {
          readonly plannedTaskId: NodeId;
          readonly plannedChildThreadId: ThreadId | null;
          readonly commandId: string;
          readonly claimToken: string;
          readonly checklistItemId: string | undefined;
          readonly ownerRole: string | undefined;
          readonly isReviewAttachment?: boolean | undefined;
          readonly fixForReviewTaskId?: TeamDelegatedTaskContext["fixForReviewTaskId"];
          readonly reviewDiffFingerprint?: string | undefined;
          readonly recordToScratchpad: OrchestratorMcpDelegateTaskInput["recordToScratchpad"];
          readonly handoffTaskIds: ReadonlyArray<NodeId> | undefined;
          readonly resumedFromTaskId?: NodeId | undefined;
          readonly expectedPreviousClaimToken?: string | undefined;
          readonly allowFailedReassign?: boolean | undefined;
          readonly root?: string | undefined;
          readonly checkpointSharedRoot?: string | undefined;
          readonly baseSha: string | null;
          readonly receiptGitBaseline?: TeamDelegatedTaskContext["receiptGitBaseline"];
          readonly receiptWorktree?: TeamDelegatedTaskContext["receiptWorktree"];
        },
      ) {
        if (Option.isNone(store)) return;
        const isReviewAttach =
          registration.isReviewAttachment === true ||
          isReviewRoundRole(registration.ownerRole) ||
          registration.ownerRole?.trim().toLowerCase() === "audit";
        const normalizedRoot =
          registration.root === undefined
            ? undefined
            : normalizeProjectPathForDispatch(registration.root);
        const hasLifecycle =
          registration.checklistItemId !== undefined ||
          registration.recordToScratchpad !== undefined ||
          registration.resumedFromTaskId !== undefined ||
          (registration.handoffTaskIds !== undefined && registration.handoffTaskIds.length > 0);
        if (normalizedRoot === undefined && !hasLifecycle) return;
        yield* Effect.gen(function* () {
          if (registration.checklistItemId !== undefined && !isReviewAttach) {
            if (registration.allowFailedReassign === true) {
              const currentChecklist = yield* readDelegationChecklist(store.value);
              const currentItem = currentChecklist.items.find(
                (candidate) => candidate.id === registration.checklistItemId,
              );
              if (currentItem?.status === "failed") {
                yield* store.value
                  .provide(
                    reassignChecklistItem(store.value.scope, {
                      id: registration.checklistItemId,
                      owner: registration.ownerRole,
                      reason:
                        registration.resumedFromTaskId !== undefined
                          ? `Resumed from failed task ${registration.resumedFromTaskId}`
                          : "Reassigned failed checklist item for delegated retry",
                    }),
                  )
                  .pipe(
                    Effect.catchTags({
                      ScratchpadValidationError: (error) =>
                        failure("invalid_request", error.message),
                    }),
                  );
              }
            }
            yield* store.value.provide(
              claimChecklistItemForDelegation(store.value.scope, {
                id: registration.checklistItemId,
                claimToken: registration.claimToken,
                ...(registration.expectedPreviousClaimToken === undefined
                  ? {}
                  : { expectedPreviousClaimToken: registration.expectedPreviousClaimToken }),
              }),
            );
          }
          let effectiveBaseSha =
            registration.baseSha !== null && registration.baseSha.trim().length > 0
              ? registration.baseSha.trim()
              : null;
          if (registration.checklistItemId !== undefined) {
            if (!isFullHexSha(effectiveBaseSha) && normalizedRoot !== undefined) {
              const resolvedHead = yield* (isReviewAttach ? reviewGit : gitDriver)
                .resolveCommit({ cwd: normalizedRoot, revision: "HEAD" })
                .pipe(
                  Effect.map((resolved) => {
                    const trimmed = resolved.commitSha.trim();
                    return isFullHexSha(trimmed) ? trimmed : null;
                  }),
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterrupts(cause),
                    () => Effect.succeed(null),
                  ),
                  Effect.orDie,
                );
              if (resolvedHead !== null) {
                effectiveBaseSha = resolvedHead;
              }
            }
            if (!isReviewAttach && isFullHexSha(effectiveBaseSha)) {
              const pinnedChecklist = yield* store.value
                .provide(
                  mutateTeamChecklist(
                    store.value.scope,
                    {
                      action: "update_item",
                      id: registration.checklistItemId,
                      baseSha: effectiveBaseSha,
                    },
                    (item) => !isFullHexSha(item.baseSha),
                  ),
                )
                .pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterrupts(cause),
                    () => Effect.undefined,
                  ),
                  Effect.orDie,
                );
              const pinnedItem = pinnedChecklist?.items.find(
                (candidate) => candidate.id === registration.checklistItemId,
              );
              if (isFullHexSha(pinnedItem?.baseSha)) {
                effectiveBaseSha = pinnedItem.baseSha.trim();
              }
            } else {
              const existingChecklist = yield* store.value
                .provide(readTeamChecklist(store.value.scope))
                .pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterrupts(cause),
                    () => Effect.undefined,
                  ),
                  Effect.orDie,
                );
              const existingItem = existingChecklist?.items.find(
                (candidate) => candidate.id === registration.checklistItemId,
              );
              if (isFullHexSha(existingItem?.baseSha)) {
                effectiveBaseSha = existingItem.baseSha.trim();
              }
            }
          }
          const intentContext: TeamDelegatedTaskContext = {
            taskId: registration.plannedTaskId,
            childThreadId: registration.plannedChildThreadId,
            commandId: registration.commandId,
            ...(isReviewAttach ? {} : { claimToken: registration.claimToken }),
            registrationState: "intent",
            ...(registration.resumedFromTaskId === undefined
              ? {}
              : { resumedFromTaskId: registration.resumedFromTaskId }),
            checklistItemId: registration.checklistItemId,
            ownerRole: registration.ownerRole,
            fixForReviewTaskId: registration.fixForReviewTaskId,
            baseSha: effectiveBaseSha,
            ...(registration.receiptGitBaseline === undefined
              ? {}
              : { receiptGitBaseline: registration.receiptGitBaseline }),
            ...(registration.receiptWorktree === undefined
              ? {}
              : { receiptWorktree: registration.receiptWorktree }),
            ...(registration.reviewDiffFingerprint === undefined
              ? {}
              : { reviewDiffFingerprint: registration.reviewDiffFingerprint }),
            recordToScratchpad: registration.recordToScratchpad,
            ...(registration.handoffTaskIds === undefined ||
            registration.handoffTaskIds.length === 0
              ? {}
              : { handoffTaskIds: registration.handoffTaskIds }),
            root: normalizedRoot,
            ...(registration.checkpointSharedRoot === undefined
              ? {}
              : { checkpointSharedRoot: registration.checkpointSharedRoot }),
          };
          yield* store.value.provide(
            recordTeamDelegatedTaskContext(store.value.scope, intentContext),
          );
        }).pipe(
          Effect.onExitIf(Exit.isFailure, () =>
            rollbackUncommittedTeamRegistration(store, {
              plannedTaskId: registration.plannedTaskId,
              commandId: registration.commandId,
              claimToken: registration.claimToken,
              checklistItemId: registration.checklistItemId,
              isReviewAttachment: isReviewAttach,
            }),
          ),
        );
      });
      const rollbackUncommittedTeamRegistration = Effect.fn(
        "OrchestratorMcpService.rollbackUncommittedTeamRegistration",
      )(function* (
        store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
        registration: {
          readonly plannedTaskId: NodeId;
          readonly commandId: string;
          readonly claimToken: string;
          readonly checklistItemId: string | undefined;
          readonly isReviewAttachment?: boolean | undefined;
          readonly resumedFromTaskId?: NodeId | undefined;
        },
      ) {
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (registration.resumedFromTaskId !== undefined) {
              const tracked = resumedBySourceTaskId.get(registration.resumedFromTaskId);
              if (tracked?.commandId === registration.commandId) {
                resumedBySourceTaskId.delete(registration.resumedFromTaskId);
              }
            }
            if (Option.isNone(store)) return;
            yield* store.value
              .provide(
                removeUncommittedTeamDelegatedTaskIntent(store.value.scope, {
                  taskId: registration.plannedTaskId,
                  commandId: registration.commandId,
                }),
              )
              .pipe(Effect.ignore);
            if (!registration.isReviewAttachment && registration.checklistItemId !== undefined) {
              yield* store.value
                .provide(
                  releaseChecklistItemClaim(store.value.scope, {
                    id: registration.checklistItemId,
                    claimToken: registration.claimToken,
                  }),
                )
                .pipe(Effect.ignore);
            }
          }),
        );
      });
      const finalizePostDispatchTeamRegistration = Effect.fn(
        "OrchestratorMcpService.finalizePostDispatchTeamRegistration",
      )(function* (
        store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
        registration: {
          readonly accepted: boolean;
          readonly taskId: NodeId;
          readonly childThreadId: ThreadId | null;
          readonly plannedChildThreadId?: ThreadId | null | undefined;
          readonly commandId: string;
          readonly claimToken: string;
          readonly checklistItemId: string | undefined;
          readonly ownerRole: string | undefined;
          readonly isReviewAttachment?: boolean | undefined;
          readonly fixForReviewTaskId?: TeamDelegatedTaskContext["fixForReviewTaskId"];
          readonly reviewDiffFingerprint?: string | undefined;
          readonly recordToScratchpad: OrchestratorMcpDelegateTaskInput["recordToScratchpad"];
          readonly handoffTaskIds: ReadonlyArray<NodeId> | undefined;
          readonly resumedFromTaskId?: NodeId | undefined;
          readonly priorChildThreadId?: ThreadId | null | undefined;
          readonly root?: string | undefined;
          readonly checkpointSharedRoot?: string | undefined;
          readonly baseSha: string | null;
          readonly receiptGitBaseline?: TeamDelegatedTaskContext["receiptGitBaseline"];
          readonly receiptWorktree?: TeamDelegatedTaskContext["receiptWorktree"];
        },
      ) {
        if (registration.resumedFromTaskId !== undefined) {
          resumedBySourceTaskId.set(registration.resumedFromTaskId, {
            taskId: registration.taskId,
            commandId: registration.commandId,
          });
        }
        const normalizedRoot =
          registration.root === undefined
            ? undefined
            : normalizeProjectPathForDispatch(registration.root);
        const hasLifecycle =
          registration.checklistItemId !== undefined ||
          registration.recordToScratchpad !== undefined ||
          registration.resumedFromTaskId !== undefined ||
          (registration.handoffTaskIds !== undefined && registration.handoffTaskIds.length > 0);
        const isReviewAttachInit =
          registration.isReviewAttachment === true ||
          isReviewRoundRole(registration.ownerRole) ||
          registration.ownerRole?.trim().toLowerCase() === "audit";
        if (Option.isNone(store)) {
          if (normalizedRoot !== undefined || hasLifecycle) {
            delegatedTaskContextByTaskId.set(registration.taskId, {
              taskId: registration.taskId,
              childThreadId: registration.childThreadId,
              commandId: registration.commandId,
              ...(isReviewAttachInit ? {} : { claimToken: registration.claimToken }),
              registrationState: "bound",
              ...(registration.resumedFromTaskId === undefined
                ? {}
                : { resumedFromTaskId: registration.resumedFromTaskId }),
              ...(registration.checklistItemId === undefined
                ? {}
                : { checklistItemId: registration.checklistItemId }),
              ...(registration.ownerRole === undefined
                ? {}
                : { ownerRole: registration.ownerRole }),
              baseSha: registration.baseSha,
              ...(registration.reviewDiffFingerprint === undefined
                ? {}
                : { reviewDiffFingerprint: registration.reviewDiffFingerprint }),
              ...(registration.handoffTaskIds === undefined ||
              registration.handoffTaskIds.length === 0
                ? {}
                : { handoffTaskIds: registration.handoffTaskIds }),
              root: normalizedRoot,
              ...(registration.checkpointSharedRoot === undefined
                ? {}
                : { checkpointSharedRoot: registration.checkpointSharedRoot }),
            });
          }
          return;
        }
        if (registration.childThreadId !== null) {
          if (
            registration.plannedChildThreadId != null &&
            registration.plannedChildThreadId !== registration.childThreadId
          ) {
            yield* store.value
              .provide(
                transferTeamReservationsByOwner(store.value.scope, {
                  fromOwnerThreadId: registration.plannedChildThreadId,
                  toOwnerThreadId: registration.childThreadId,
                  checklistItemId: registration.checklistItemId,
                }),
              )
              .pipe(Effect.ignore);
          }
          if (
            registration.priorChildThreadId != null &&
            registration.priorChildThreadId !== registration.childThreadId
          ) {
            yield* store.value.provide(
              transferTeamReservationsByOwner(store.value.scope, {
                fromOwnerThreadId: registration.priorChildThreadId,
                toOwnerThreadId: registration.childThreadId,
                checklistItemId: registration.checklistItemId,
              }),
            );
          }
        }
        const existing = yield* store.value.provide(
          readTeamDelegatedTaskContext(
            store.value.scope,
            registration.taskId,
            registration.commandId,
          ),
        );
        const effectiveOwnerRole = existing?.ownerRole ?? registration.ownerRole;
        const isReviewAttach =
          isReviewAttachInit ||
          isReviewRoundRole(effectiveOwnerRole) ||
          effectiveOwnerRole?.trim().toLowerCase() === "audit";
        const effectiveClaimToken = isReviewAttach
          ? undefined
          : (existing?.claimToken ?? registration.claimToken);
        const mergedChecklistItemId = existing?.checklistItemId ?? registration.checklistItemId;
        if (
          !isReviewAttach &&
          effectiveClaimToken !== undefined &&
          registration.accepted &&
          mergedChecklistItemId !== undefined &&
          existing?.checklistSettledKey === undefined
        ) {
          const projectedTasks = yield* loadTasks(scope.thread.threadId, [
            registration.taskId,
          ]).pipe(Effect.orElseSucceed(() => []));
          const alreadyTerminal = projectedTasks.some(
            (candidate) =>
              candidate.id === registration.taskId &&
              delegatedTaskTerminalStatus(candidate.status) !== undefined,
          );
          if (!alreadyTerminal) {
            yield* store.value.provide(
              claimChecklistItemForDelegation(store.value.scope, {
                id: mergedChecklistItemId,
                claimToken: effectiveClaimToken,
                repairOnly: true,
              }),
            );
          }
        }
        const mergedRoot = existing?.root ?? normalizedRoot;
        const mergedResumedFrom = existing?.resumedFromTaskId ?? registration.resumedFromTaskId;
        const mergedHandoffTaskIds = existing?.handoffTaskIds ?? registration.handoffTaskIds;
        const mergedReviewDiffFingerprint =
          existing?.reviewDiffFingerprint ?? registration.reviewDiffFingerprint;
        if (
          existing === undefined &&
          mergedRoot === undefined &&
          mergedResumedFrom === undefined &&
          !hasLifecycle
        ) {
          return;
        }
        const receiptGitBaseline = existing?.receiptGitBaseline ?? registration.receiptGitBaseline;
        const receiptWorktree = existing?.receiptWorktree ?? registration.receiptWorktree;
        const boundContext: TeamDelegatedTaskContext = {
          taskId: registration.taskId,
          childThreadId: registration.childThreadId,
          commandId: registration.commandId,
          ...(effectiveClaimToken === undefined ? {} : { claimToken: effectiveClaimToken }),
          registrationState: "bound",
          ...(mergedResumedFrom === undefined ? {} : { resumedFromTaskId: mergedResumedFrom }),
          checklistItemId: mergedChecklistItemId,
          ownerRole: effectiveOwnerRole,
          fixForReviewTaskId:
            existing?.fixForReviewTaskId === undefined
              ? registration.fixForReviewTaskId
              : existing.fixForReviewTaskId,
          baseSha: existing?.baseSha ?? registration.baseSha,
          ...(receiptGitBaseline === undefined ? {} : { receiptGitBaseline }),
          ...(receiptWorktree === undefined ? {} : { receiptWorktree }),
          ...(mergedReviewDiffFingerprint === undefined
            ? {}
            : { reviewDiffFingerprint: mergedReviewDiffFingerprint }),
          recordToScratchpad: existing?.recordToScratchpad ?? registration.recordToScratchpad,
          ...(mergedHandoffTaskIds === undefined || mergedHandoffTaskIds.length === 0
            ? {}
            : { handoffTaskIds: mergedHandoffTaskIds }),
          root: mergedRoot,
          ...(existing?.checkpointSharedRoot !== undefined ||
          registration.checkpointSharedRoot !== undefined
            ? {
                checkpointSharedRoot:
                  existing?.checkpointSharedRoot ?? registration.checkpointSharedRoot,
              }
            : {}),
          checklistSettledKey: existing?.checklistSettledKey,
          scratchpadRecordedKey: existing?.scratchpadRecordedKey,
        };
        if (
          existing === undefined ||
          existing.registrationState !== "bound" ||
          existing.taskId !== registration.taskId ||
          existing.childThreadId !== registration.childThreadId
        ) {
          yield* store.value.provide(
            recordTeamDelegatedTaskContext(store.value.scope, boundContext),
          );
        }
        delegatedTaskContextByTaskId.set(registration.taskId, boundContext);
      });
      if (
        input.isolation === "worktree" &&
        (input.role === "review" ||
          isIndependentReviewerRole(
            hasExplicitOrInheritedTeammate ? resolvedRoleHint : input.role,
            roleHeaderTask,
            roleHeaderTitle,
          ))
      ) {
        return yield* rejectReviewerWorktreeIsolation();
      }
      if (input.target !== undefined && environmentId !== undefined) {
        const remoteParentRunId = pendingRemoteRunId ?? dispatchParentRun?.id;
        if (!remoteParentRunId)
          return yield* failure(
            "parent_not_active",
            "Delegated tasks require an active run owned by this MCP provider session.",
          );
        const remoteCommandId = commandId;
        const remoteKey = key;
        const isRetryOfAcceptedRemote = acceptedRequest;
        if (resumeFromTaskId !== undefined || reuseWorktreeFromTaskId !== undefined) {
          return yield* failure(
            "invalid_request",
            "Resuming a task or reusing a worktree across remote environments is not supported.",
          );
        }
        let target = { ...input.target, environmentId };
        let remoteRoleBrief: string | undefined;
        let remoteRoleId: string | undefined;
        if (pinned && selectedTeammate) {
          const forwarding = Option.orElse(
            yield* Effect.serviceOption(PeerForwarding.PeerForwarding),
            () => layerPeerForwarding,
          );
          if (Option.isNone(forwarding))
            return yield* failure(
              "provider_unavailable",
              "Unable to verify the selected teammate in the linked environment.",
            );
          const remote = yield* forwarding.value.call(
            scope,
            RemoteTeammateCapabilities,
            environmentId,
            { search: pinned.model },
          );
          const provider = remote.providers.find(
            (row) => row.providerInstanceId === pinned.instanceId,
          );
          const model = provider?.models.find((row) => row.id === pinned.model);
          if (
            !provider?.canRunChildTask ||
            !model ||
            !(pinned.options ?? []).every((option) =>
              model.options?.some(
                (descriptor) =>
                  descriptor.id === option.id && descriptor.values.includes(option.value),
              ),
            )
          )
            return yield* failure(
              "provider_unavailable",
              "The selected teammate's model or options are unavailable in the linked environment.",
            );
          remoteRoleBrief = selectedTeammate.prompt;
          remoteRoleId = selectedTeammate.id;
        } else if (!acceptedRequest) {
          const { settings, roles } = yield* ensureEffectiveRoles();
          const remoteRole = roleDefinitionFor(roles);
          remoteRoleId = remoteRole?.id;
          const assignments =
            parent.thread.agentRoleAssignments ??
            resolveProjectSettings(settings, parent.thread.projectId).settings.agentRoleAssignments;
          const roleAlias =
            input.role === "implementation"
              ? "coder"
              : input.role === "design"
                ? "designer"
                : input.role === "review"
                  ? "reviewer"
                  : input.role;
          const specialistSelection =
            specialistRole === undefined
              ? undefined
              : ownRoleAssignment(assignments, specialistRole);
          const assigned =
            configuredTeammateId !== undefined
              ? ownRoleAssignment(assignments, configuredTeammateId)
              : ((input.role !== undefined && input.role !== "general"
                  ? ownRoleAssignment(assignments, input.role)
                  : undefined) ??
                (roleAlias !== undefined && roleAlias !== "general"
                  ? ownRoleAssignment(assignments, roleAlias)
                  : undefined) ??
                (remoteRole !== undefined && remoteRole.id !== "general"
                  ? ownRoleAssignment(assignments, remoteRole.id)
                  : undefined) ??
                specialistSelection ??
                (input.role === undefined || input.role === "general"
                  ? ownRoleAssignment(assignments, "general")
                  : undefined));
          const routine = remoteRole?.routineModelSelection ?? undefined;
          const fallback = remoteRole?.fallbackModelSelection ?? undefined;
          const tierSelection = input.tier === "routine" ? (routine ?? assigned) : assigned;
          const rawCandidates = strictTeammateBinding
            ? input.tier === "routine"
              ? [routine, assigned, fallback]
              : [assigned, routine, fallback]
            : hasTargetSelector
              ? [tierSelection, assigned, routine, fallback]
              : [tierSelection];
          const hasCandidateSelection = rawCandidates.some((selection) => selection !== undefined);
          if (strictTeammateBinding && !hasCandidateSelection) {
            return yield* teammateTargetFailure;
          }
          if (
            hasCandidateSelection ||
            (authoritativeTeammate !== undefined && target.options !== undefined)
          ) {
            const providers = yield* loadProviders;
            const forwarding = Option.orElse(
              yield* Effect.serviceOption(PeerForwarding.PeerForwarding),
              () => layerPeerForwarding,
            );
            const remoteProviders = Option.isSome(forwarding)
              ? new Map(
                  (yield* forwarding.value.call(
                    scope,
                    RemoteTeammateCapabilities,
                    environmentId,
                    {},
                  )).providers.map((provider) => [provider.providerInstanceId, provider]),
                )
              : undefined;
            const billingSources: ProviderBillingMetadataSources =
              remoteProviders !== undefined
                ? { providerMap: remoteProviders }
                : { providers, settings };
            const allowRemoteRoutine = (
              primary: ModelSelection | undefined,
              candidate: ModelSelection | undefined,
            ): ModelSelection | undefined => {
              if (candidate === undefined) return undefined;
              if (input.target?.providerInstanceId === candidate.instanceId) return candidate;
              if (primary === undefined) {
                return canAutomaticallySelectProvider(candidate, billingSources)
                  ? candidate
                  : undefined;
              }
              if (candidate.instanceId === primary.instanceId) {
                return input.tier === "routine" ||
                  canAutomaticallySubstituteProvider(primary, candidate, billingSources)
                  ? candidate
                  : undefined;
              }
              return canAutomaticallySubstituteProvider(primary, candidate, billingSources)
                ? candidate
                : undefined;
            };
            const allowRemoteFallback = (
              primary: ModelSelection | undefined,
              candidate: ModelSelection | undefined,
            ): ModelSelection | undefined => {
              if (candidate === undefined) return undefined;
              if (input.target?.providerInstanceId === candidate.instanceId) return candidate;
              return canAutomaticallySubstituteProvider(primary, candidate, billingSources)
                ? candidate
                : undefined;
            };
            const safeRemoteRoutine = allowRemoteRoutine(assigned, routine);
            if (
              input.tier === "routine" &&
              routine !== undefined &&
              safeRemoteRoutine === undefined &&
              input.target?.providerInstanceId === undefined
            ) {
              return yield* failure(
                "target_required",
                `Routine tier for role "${input.role ?? "general"}" targets provider ${routine.instanceId}, which crosses an explicit-billing boundary. Pass target.providerInstanceId and target.model explicitly.`,
              );
            }
            const effectiveTierSelection =
              input.tier === "routine" ? (safeRemoteRoutine ?? assigned) : assigned;
            const primaryRemoteSelection = effectiveTierSelection ?? assigned;
            const safeRemoteFallback = allowRemoteFallback(primaryRemoteSelection, fallback);
            const assignedRemoteCandidate =
              effectiveTierSelection === undefined ||
              assigned === undefined ||
              effectiveTierSelection === assigned ||
              input.target?.providerInstanceId === assigned.instanceId ||
              canAutomaticallySubstituteProvider(effectiveTierSelection, assigned, billingSources)
                ? assigned
                : undefined;
            const candidates = strictTeammateBinding
              ? input.tier === "routine"
                ? [safeRemoteRoutine, assignedRemoteCandidate, safeRemoteFallback]
                : [assigned, safeRemoteRoutine, safeRemoteFallback]
              : hasTargetSelector
                ? [
                    effectiveTierSelection,
                    assignedRemoteCandidate,
                    safeRemoteRoutine,
                    safeRemoteFallback,
                  ]
                : [effectiveTierSelection];
            const matched = candidates.find((selection): selection is ModelSelection =>
              matchesRoleSelection(selection, providers, remoteProviders),
            );
            if (strictTeammateBinding && matched === undefined) return yield* teammateTargetFailure;
            const nativeDefaultMatch =
              matched !== undefined || strictTeammateBinding || input.target?.model === undefined
                ? undefined
                : candidates.find((selection): selection is ModelSelection => {
                    if (selection === undefined) return false;
                    const localProvider =
                      remoteProviders === undefined
                        ? providers.find((entry) => entry.instanceId === selection.instanceId)
                        : undefined;
                    const remoteProvider = remoteProviders?.get(selection.instanceId);
                    const driver = remoteProvider?.driverKind ?? localProvider?.driver;
                    if (driver === undefined || !isAcpDriver(driver)) return false;
                    const requestedModel = input.target!.model!;
                    const isDefaultSentinel =
                      localProvider !== undefined
                        ? isAcpNativeDefaultSentinel(localProvider, requestedModel)
                        : requestedModel === "default" ||
                          requestedModel === "auto" ||
                          (driver === "acpRegistry" && requestedModel === "devin-default");
                    return (
                      isDefaultSentinel &&
                      (input.target?.providerInstanceId === undefined ||
                        input.target.providerInstanceId === selection.instanceId) &&
                      (input.target?.driverKind === undefined || input.target.driverKind === driver)
                    );
                  });
            const resolvedSelection = matched ?? nativeDefaultMatch;
            const inheritedSelection = parent.thread.modelSelection;
            const failInvalidCapabilityOptions = (
              instanceId: string,
              model: string,
              selections: ReadonlyArray<ProviderOptionSelection>,
              capabilityOptions: ReadonlyArray<OrchestratorMcpModelOption> | undefined,
            ) => {
              const invalid = invalidCapabilityOptionSelections(selections, capabilityOptions);
              return invalid.length > 0
                ? Effect.fail(
                    failure(
                      "invalid_request",
                      `Model ${model} on provider ${instanceId} rejected options: ${invalid.join(" ")}`,
                    ),
                  )
                : Effect.void;
            };
            if (resolvedSelection !== undefined) {
              const remoteProvider = remoteProviders?.get(resolvedSelection.instanceId);
              const localProvider =
                remoteProviders === undefined
                  ? providers.find(
                      (provider) => provider.instanceId === resolvedSelection.instanceId,
                    )
                  : undefined;
              const modelInput =
                matched === undefined ? input.target!.model! : resolvedSelection.model;
              const resolvedModel =
                input.target?.model === undefined
                  ? remoteProvider === undefined
                    ? resolveConfiguredRoleModel(localProvider, modelInput)
                    : resolveRemoteConfiguredRoleModel(remoteProvider, modelInput)
                  : remoteProvider === undefined
                    ? resolveRequestedRoleModel(localProvider, modelInput)
                    : resolveRemoteRequestedRoleModel(remoteProvider, modelInput);
              const capabilityOptions = remoteProvider?.models.find(
                (model) => model.id === resolvedModel,
              )?.options;
              const descriptors = capabilityOptionDescriptors(capabilityOptions);
              const normalizedDefaultRoleOptions =
                resolvedSelection.options === undefined || resolvedSelection.options.length === 0
                  ? undefined
                  : sanitizeModelSelectionOptions(
                      {
                        ...resolvedSelection,
                        options: normalizeProviderOptionSelections(
                          descriptors,
                          resolvedSelection.options,
                        ),
                      },
                      descriptors?.map((descriptor) => descriptor.id),
                    ).options;
              const normalizedExplicitOptions = normalizeProviderOptionSelections(
                descriptors,
                target.options,
              );
              const requestedOptions = mergeOptionSelections(
                normalizedDefaultRoleOptions,
                normalizedExplicitOptions,
              );
              const inheritedModel =
                resolvedSelection.instanceId !== inheritedSelection.instanceId
                  ? undefined
                  : remoteProvider === undefined
                    ? resolveRequestedRoleModel(localProvider, inheritedSelection.model)
                    : resolveRemoteRequestedRoleModel(remoteProvider, inheritedSelection.model);
              const inheritedOptions =
                resolvedSelection.instanceId === inheritedSelection.instanceId &&
                resolvedModel === inheritedModel
                  ? knownOptions(
                      normalizeProviderOptionSelections(descriptors, inheritedSelection.options),
                      descriptors,
                    )
                  : undefined;
              const resolvedOptions = mergeOptionSelections(inheritedOptions, requestedOptions);
              if (normalizedExplicitOptions !== undefined) {
                yield* failInvalidCapabilityOptions(
                  resolvedSelection.instanceId,
                  resolvedModel,
                  normalizedExplicitOptions,
                  capabilityOptions,
                );
              }
              if (resolvedOptions !== undefined) {
                yield* failInvalidCapabilityOptions(
                  resolvedSelection.instanceId,
                  resolvedModel,
                  resolvedOptions,
                  capabilityOptions,
                );
              }
              target = {
                ...target,
                providerInstanceId: resolvedSelection.instanceId,
                model: resolvedModel,
                ...(resolvedOptions === undefined ? {} : { options: resolvedOptions }),
              };
            } else if (target.options !== undefined) {
              const driverProviders =
                remoteProviders === undefined ||
                target.driverKind === undefined ||
                isExplicitBillingProviderDriver(target.driverKind)
                  ? []
                  : [...remoteProviders.values()].filter(
                      (provider) =>
                        provider.driverKind === target.driverKind && provider.canRunChildTask,
                    );
              const overrideInstanceId =
                target.providerInstanceId ??
                (target.driverKind !== undefined
                  ? (
                      driverProviders.find(
                        (provider) => provider.providerInstanceId === inheritedSelection.instanceId,
                      ) ?? driverProviders[0]
                    )?.providerInstanceId
                  : inheritedSelection.instanceId);
              const overrideProvider =
                overrideInstanceId === undefined
                  ? undefined
                  : remoteProviders?.get(overrideInstanceId);
              const overrideModel =
                overrideProvider === undefined
                  ? target.model
                  : target.model !== undefined
                    ? resolveRemoteRequestedRoleModel(overrideProvider, target.model)
                    : overrideProvider.providerInstanceId === inheritedSelection.instanceId
                      ? resolveRemoteRequestedRoleModel(overrideProvider, inheritedSelection.model)
                      : undefined;
              const capabilityOptions =
                overrideModel === undefined
                  ? undefined
                  : overrideProvider?.models.find((model) => model.id === overrideModel)?.options;
              const descriptors = capabilityOptionDescriptors(capabilityOptions);
              const normalizedExplicitOptions = normalizeProviderOptionSelections(
                descriptors,
                target.options,
              );
              if (normalizedExplicitOptions !== undefined) {
                yield* failInvalidCapabilityOptions(
                  overrideInstanceId ?? inheritedSelection.instanceId,
                  overrideModel ?? inheritedSelection.model,
                  normalizedExplicitOptions,
                  capabilityOptions,
                );
              }
              target = {
                ...target,
                ...(normalizedExplicitOptions === undefined
                  ? {}
                  : { options: normalizedExplicitOptions }),
              };
            }
          }
          if (
            remoteRole !== undefined &&
            (selectedTeammate !== undefined ||
              ownRoleAssignment(assignments, remoteRole.id) !== undefined ||
              remoteRole.prompt !==
                DEFAULT_AGENT_ROLES.find((role) => role.id === remoteRole.id)?.prompt)
          ) {
            remoteRoleBrief = remoteRole.prompt;
          }
        }
        const remoteNeedsTeamLifecycle =
          requestedChecklistItemId !== undefined || input.recordToScratchpad !== undefined;
        // The task's child runs as an ordinary thread there; this thread keeps the task.
        const plannedRemoteTaskId = plannedRequestTaskId;
        const store =
          remoteNeedsTeamLifecycle || requestedHandoffTaskIds !== undefined
            ? yield* resolveDelegationTeamScope(
                scope.thread.threadId,
                !isRetryOfAcceptedRemote &&
                  (requestedChecklistItemId !== undefined || requestedHandoffTaskIds !== undefined),
              )
            : Option.none();
        if (remoteNeedsTeamLifecycle && Option.isNone(store)) {
          return yield* failure(
            "invalid_request",
            "checklistItemId and recordToScratchpad require a configured team scratchpad store.",
          );
        }
        const remoteIndependentReviewer = isIndependentReviewerRole(
          resolvedRoleHint,
          roleHeaderTask,
          roleHeaderTitle,
        );
        const remoteHandoff = isRetryOfAcceptedRemote
          ? undefined
          : yield* loadHandoffContext(scope, input.handoffTaskIds, {
              checklistItemId: requestedChecklistItemId,
              dispatchTask: input.task,
              independentReviewer: remoteIndependentReviewer,
              parentThread: parent.thread,
            });
        const handoffContext = remoteHandoff?.text;
        const remoteTokenBudget =
          input.tokenBudget !== undefined
            ? yield* validateAndNormalizeTokenBudget(input.tokenBudget)
            : yield* serverSettings.getSettings.pipe(
                Effect.map(
                  (settings) =>
                    resolveRoleTokenBudget(settings, requestedOwnerRole, {
                      projectId: parent.thread.projectId,
                      prompt: roleHeaderTask,
                      title: roleHeaderTitle,
                      tier: input.tier,
                    }) ??
                    defaultDelegatedTokenBudget({ role: requestedOwnerRole, tier: input.tier }),
                ),
                Effect.mapError(() =>
                  failure("orchestration_error", "Unable to read server settings."),
                ),
              );
        const remoteIsReviewAttachment =
          isReviewRoundRole(resolvedRoleHint, roleHeaderTask, roleHeaderTitle) ||
          requestedOwnerRole?.trim().toLowerCase() === "audit";
        const remoteBudgetClassification = classifyChecklistReview({
          ownerRole: requestedOwnerRole,
          task: roleHeaderTask,
          title: roleHeaderTitle,
        });
        const resolveRemoteBudgetItemId = () =>
          resolveDelegationBudgetItemId(scope.thread.threadId, store, {
            checklistItemId: requestedChecklistItemId,
            handoffTaskIds: requestedHandoffTaskIds,
            classification: remoteBudgetClassification,
          });
        const rollbackRemoteRegistration: RemoteDelegation.AdmissionRollback = Effect.fn(
          "OrchestratorMcpService.rollbackRemoteRegistration",
        )(function* ({ teamThreadId, claimedChecklistItemId }) {
          const cleanupFailure = () =>
            failure("orchestration_error", "Unable to clean up the refused linked registration.");
          const originalStore = yield* resolveTeamScopeResult(scope.thread.threadId, {
            knownTeamThreadId: teamThreadId,
          }).pipe(Effect.mapError(cleanupFailure));
          if (Option.isNone(originalStore)) return yield* cleanupFailure();
          yield* originalStore.value
            .provide(
              removeUncommittedTeamDelegatedTaskIntent(originalStore.value.scope, {
                taskId: plannedRemoteTaskId,
                commandId: remoteCommandId,
              }),
            )
            .pipe(Effect.mapError(cleanupFailure));
          if (claimedChecklistItemId === undefined) return;
          const released = yield* originalStore.value
            .provide(
              releaseChecklistItemClaim(originalStore.value.scope, {
                id: claimedChecklistItemId,
                claimToken: remoteCommandId,
              }),
            )
            .pipe(Effect.mapError(cleanupFailure));
          if (
            released.items.some(
              (item) =>
                item.id === claimedChecklistItemId &&
                item.status === "in_progress" &&
                item.claim === remoteCommandId,
            )
          ) {
            return yield* cleanupFailure();
          }
        });
        const remoteAdmission = (checkRetry: CheckReviewRetry | undefined) => {
          const dispatch = Effect.gen(function* () {
            // Another request may have reached the peer while this one resolved its target.
            const replayPending =
              pendingRemoteRunId !== undefined ||
              (!isRetryOfAcceptedRemote &&
                input.clientRequestId !== undefined &&
                (yield* remoteDelegation.pendingRunId(
                  scope,
                  remoteCommandId,
                  req,
                  rollbackRemoteRegistration,
                )) !== undefined);
            const acceptedRemote =
              replayPending ||
              isRetryOfAcceptedRemote ||
              (input.clientRequestId !== undefined &&
                (yield* requireCommitState(remoteCommandId, plannedRemoteTaskId)));
            let fixForReviewTaskId: TeamDelegatedTaskContext["fixForReviewTaskId"];
            if (!acceptedRemote) {
              const budgetItemId = yield* resolveRemoteBudgetItemId();
              if (checkRetry) yield* checkRetry(budgetItemId);
              fixForReviewTaskId = yield* enforceChecklistDelegationBudget(
                scope.thread.threadId,
                store,
                {
                  checklistItemId: budgetItemId,
                  classification: remoteBudgetClassification,
                },
              );
              yield* validateChecklistItem(store, {
                checklistItemId: budgetItemId,
                claimToken: remoteCommandId,
                isReviewAttachment:
                  remoteIsReviewAttachment || requestedChecklistItemId === undefined,
              });
            }
            const remoteTeammateId =
              authoritativeTeammate?.id ??
              (remoteRoleId !== undefined && input.role !== undefined && remoteRoleId === input.role
                ? remoteRoleId
                : undefined);
            const remoteCandidateReceiptId = yield* selectedCandidateReceiptId(
              store,
              requestedChecklistItemId,
              requestedOwnerRole,
            );
            const remoteTaskSections = [
              ...(remoteCandidateReceiptId === undefined
                ? []
                : [candidateReviewerVerdictGuidance(remoteCandidateReceiptId)]),
              ...(handoffContext === undefined ? [] : [formatHandoffContext(handoffContext)]),
              input.task,
            ];
            // RemoteDelegation builds the child prompt locally before forwarding the launch.
            const remoteInput = {
              ...input,
              ...(remoteTeammateId === undefined ? {} : { teammateId: remoteTeammateId }),
              ...readOnlySpecialistModes,
              ...(remoteTokenBudget === undefined ? {} : { tokenBudget: remoteTokenBudget }),
              ...(input.clientRequestId === undefined ? { clientRequestId: remoteKey } : {}),
              task: remoteTaskSections.join("\n\n"),
              target,
              configuredRoleBrief: remoteRoleBrief,
              resolvedSpecialistRole:
                readOnlySpecialistModes !== undefined ? specialistRole : resolvedSpecialistRole,
            };
            const registration = {
              plannedTaskId: plannedRemoteTaskId,
              plannedChildThreadId: null,
              commandId: remoteCommandId,
              claimToken: remoteCommandId,
              checklistItemId: requestedChecklistItemId,
              ownerRole: requestedOwnerRole,
              isReviewAttachment: remoteIsReviewAttachment,
              fixForReviewTaskId,
              recordToScratchpad: input.recordToScratchpad,
              handoffTaskIds: requestedHandoffTaskIds,
              baseSha: null,
            };
            const taskId = yield* Effect.gen(function* () {
              if (
                acceptedRemote &&
                !replayPending &&
                (input.teammateId !== undefined ||
                  (yield* readDelegatedTaskBrief(plannedRemoteTaskId))?.teammateId !== undefined)
              )
                return plannedRemoteTaskId;
              return (yield* remoteDelegation
                .delegate(scope, remoteInput, req, replayPending, {
                  prepare: preparePreDispatchTeamRegistration(store, registration).pipe(
                    Effect.mapError((cause) =>
                      cause._tag === "OrchestratorMcpFailure"
                        ? cause
                        : failure("orchestration_error", cause.message),
                    ),
                  ),
                  registration:
                    Option.isNone(store) ||
                    (!remoteNeedsTeamLifecycle && (requestedHandoffTaskIds?.length ?? 0) === 0)
                      ? undefined
                      : {
                          teamThreadId: store.value.scope.teamThreadId,
                          claimedChecklistItemId:
                            remoteIsReviewAttachment ||
                            isReviewRoundRole(registration.ownerRole) ||
                            registration.ownerRole?.trim().toLowerCase() === "audit"
                              ? undefined
                              : registration.checklistItemId,
                        },
                  rollback: rollbackRemoteRegistration,
                  materialize: (brief) => persistDelegatedTaskBrief(plannedRemoteTaskId, brief),
                })
                .pipe(
                  Effect.provideService(AuthenticatedDelegation, {
                    commandId: remoteCommandId,
                    threadId: scope.thread.threadId,
                    runId: remoteParentRunId,
                    providerInstanceId: scope.thread.providerInstanceId,
                    slot,
                  }),
                )).taskId;
            });
            yield* finalizePostDispatchTeamRegistration(store, {
              accepted: acceptedRemote,
              taskId,
              childThreadId: null,
              commandId: remoteCommandId,
              claimToken: remoteCommandId,
              checklistItemId: requestedChecklistItemId,
              ownerRole: requestedOwnerRole,
              isReviewAttachment: remoteIsReviewAttachment,
              fixForReviewTaskId,
              recordToScratchpad: input.recordToScratchpad,
              handoffTaskIds:
                acceptedRemote && !remoteNeedsTeamLifecycle && Option.isSome(store)
                  ? undefined
                  : requestedHandoffTaskIds,
              baseSha: null,
            });
            if (!acceptedRemote) {
              const remotePromptText =
                handoffContext === undefined
                  ? input.task
                  : `${formatHandoffContext(handoffContext)}\n\n${input.task}`;
              yield* recordMcpToolTelemetry(scope.thread.threadId, "delegate_task");
              yield* recordDelegationCommTelemetry(
                scope.thread.threadId,
                Buffer.byteLength(remotePromptText, "utf8"),
              );
            }
            return taskId;
          });
          return delegationRequestLock.withLock(
            remoteCommandId,
            Option.isSome(store)
              ? withTeamDelegatedTaskRegistration(store.value.scope, dispatch)
              : dispatch,
          );
        };
        const taskId =
          activeOwnedParentRun !== undefined && mayBeReviewDelegation
            ? yield* withReviewRetryAdmissionGuard(
                scope.thread.threadId,
                activeOwnedParentRun.id,
                reviewRetryInput,
                {
                  isAccepted: () =>
                    input.clientRequestId === undefined
                      ? Effect.succeed(false)
                      : requireCommitState(remoteCommandId, plannedRemoteTaskId),
                  extractTaskId: (id) => id,
                },
                remoteAdmission,
              )
            : yield* remoteAdmission(undefined);
        return yield* input.mode === "wait"
          ? awaitTask(scope, taskId, taskId, input.timeoutMs)
          : deliverDelegatedTask(scope, taskId);
      }
      const admitLocalDelegation = Effect.fn("OrchestratorMcpService.admitLocalDelegation")(
        function* (checkRetry: CheckReviewRetry | undefined) {
          const validatedTokenBudgetOverride = yield* validateAndNormalizeTokenBudget(
            input.tokenBudget,
          );
          const leafInspectorRefusal = leafInspectorDelegationRefused(input);
          if (leafInspectorRefusal !== undefined) {
            return yield* failure("invalid_request", leafInspectorRefusal);
          }
          if (
            input.target?.projectId !== undefined &&
            input.target.projectId !== parent.thread.projectId
          ) {
            return yield* failure(
              "invalid_request",
              "A local task runs in this thread's project. Omit target.projectId, or pass target.environmentId to run it in that environment's project.",
            );
          }
          const providers = yield* loadProviders;
          const reviewerModes =
            !performanceInspection &&
            (input.role === "review" ||
              specialistRole === "reviewer" ||
              specialistRole === "security-reviewer")
              ? reviewerDelegationModes(input)
              : undefined;
          const readOnlyClampedModes = reviewerModes ?? readOnlySpecialistModes;
          let delegateInput =
            input.role === "planner" && !performanceInspection
              ? { ...input, ...plannerDelegationModes(input) }
              : readOnlyClampedModes !== undefined
                ? {
                    ...input,
                    runtimeMode: readOnlyClampedModes.runtimeMode,
                    interactionMode: readOnlyClampedModes.interactionMode,
                  }
                : input;
          let defaultRoleSelection: ModelSelection | undefined;
          let configuredRoleBrief: string | undefined;
          let resolvedRoleId: string | undefined;
          if (pinned && selectedTeammate) {
            configuredRoleBrief = selectedTeammate.prompt;
            resolvedRoleId = selectedTeammate.id;
            if (input.role === "inspector" && !performanceInspection)
              delegateInput = { ...delegateInput, ...leafInspectorDelegationModes() };
          } else if (
            !acceptedRequest &&
            (selectedTeammate !== undefined ||
              input.resumeFromTaskId === undefined ||
              input.role !== undefined)
          ) {
            const { settings, roles } = yield* ensureEffectiveRoles();
            const resolvedProjectSettings = resolveProjectSettings(
              settings,
              parent.thread.projectId,
            ).settings;
            const assignments =
              parent.thread.agentRoleAssignments ?? resolvedProjectSettings.agentRoleAssignments;
            const roleAliases = { implementation: "coder", design: "designer", review: "reviewer" };
            const role = input.role;
            const alias =
              role === "implementation" || role === "design" || role === "review"
                ? roleAliases[role]
                : role;
            const roleDefinition = roleDefinitionFor(roles);
            resolvedRoleId = roleDefinition?.id;
            configuredRoleBrief = roleDefinition?.prompt;
            const specialistSelection =
              specialistRole === undefined
                ? undefined
                : ownRoleAssignment(assignments, specialistRole);
            const assignedSelection =
              configuredTeammateId !== undefined
                ? ownRoleAssignment(assignments, configuredTeammateId)
                : ((role !== undefined && role !== "general"
                    ? ownRoleAssignment(assignments, role)
                    : undefined) ??
                  (alias !== undefined && alias !== "general"
                    ? ownRoleAssignment(assignments, alias)
                    : undefined) ??
                  specialistSelection ??
                  (role === undefined || role === "general"
                    ? ownRoleAssignment(assignments, "general")
                    : undefined));
            const routineSelection = roleDefinition?.routineModelSelection ?? undefined;
            const fallbackSelection = roleDefinition?.fallbackModelSelection ?? undefined;
            const requestedTier: OrchestratorMcpTaskTier | undefined = input.tier;
            if (
              !strictTeammateBinding &&
              role === "inspector" &&
              assignedSelection === undefined &&
              routineSelection === undefined
            ) {
              return yield* failure(
                "invalid_request",
                "No Inspector teammate is configured. Assign Inspector in agent team settings or pass target with the Inspector provider and model.",
              );
            }
            const billingSources: ProviderBillingMetadataSources = { providers, settings };
            const allowLocalRoutine = (
              primary: ModelSelection | undefined,
              candidate: ModelSelection | undefined,
            ): ModelSelection | undefined => {
              if (candidate === undefined) return undefined;
              if (input.target?.providerInstanceId === candidate.instanceId) return candidate;
              if (primary === undefined) {
                return canAutomaticallySelectProvider(candidate, billingSources)
                  ? candidate
                  : undefined;
              }
              if (candidate.instanceId === primary.instanceId) {
                return requestedTier === "routine" ||
                  canAutomaticallySubstituteProvider(primary, candidate, billingSources)
                  ? candidate
                  : undefined;
              }
              return canAutomaticallySubstituteProvider(primary, candidate, billingSources)
                ? candidate
                : undefined;
            };
            const allowLocalFallback = (
              primary: ModelSelection | undefined,
              candidate: ModelSelection | undefined,
            ): ModelSelection | undefined => {
              if (candidate === undefined) return undefined;
              if (input.target?.providerInstanceId === candidate.instanceId) return candidate;
              return canAutomaticallySubstituteProvider(primary, candidate, billingSources)
                ? candidate
                : undefined;
            };
            const safeRoutineSelection = allowLocalRoutine(assignedSelection, routineSelection);
            if (
              requestedTier === "routine" &&
              routineSelection !== undefined &&
              safeRoutineSelection === undefined &&
              input.target?.providerInstanceId === undefined
            ) {
              return yield* failure(
                "target_required",
                `Routine tier for role "${role ?? "general"}" targets provider ${routineSelection.instanceId}, which crosses an explicit-billing boundary. Pass target.providerInstanceId and target.model explicitly.`,
              );
            }
            const tierSelection =
              requestedTier === "routine"
                ? (safeRoutineSelection ?? assignedSelection)
                : assignedSelection;
            const primaryRoleSelection = tierSelection ?? assignedSelection;
            const safeFallbackSelection = allowLocalFallback(
              primaryRoleSelection,
              fallbackSelection,
            );
            const assignedLocalCandidate =
              tierSelection === undefined ||
              assignedSelection === undefined ||
              tierSelection === assignedSelection ||
              input.target?.providerInstanceId === assignedSelection.instanceId ||
              canAutomaticallySubstituteProvider(tierSelection, assignedSelection, billingSources)
                ? assignedSelection
                : undefined;
            const roleCandidateSelections =
              hasTargetSelector || role === "inspector" || strictTeammateBinding
                ? [
                    tierSelection,
                    assignedLocalCandidate,
                    safeRoutineSelection,
                    safeFallbackSelection,
                  ]
                : [tierSelection];
            const selectedRoleTarget = roleCandidateSelections.find(
              (selection): selection is ModelSelection =>
                matchesRoleSelection(selection, providers),
            );
            if (strictTeammateBinding && selectedRoleTarget === undefined) {
              return yield* teammateTargetFailure;
            }
            if (role === "inspector" && selectedRoleTarget === undefined) {
              return yield* failure(
                "invalid_request",
                'role "inspector" must target the configured Inspector teammate. Omit target or pass its providerInstanceId and model.',
              );
            }
            const requestedModel = input.target?.model;
            if (
              selectedRoleTarget === undefined &&
              !enforceBoundTarget &&
              requestedModel !== undefined
            ) {
              // Implicit roles still supply options when the caller selects the provider's native default.
              defaultRoleSelection = roleCandidateSelections.find((selection) => {
                if (selection === undefined) return false;
                const provider = providers.find(
                  (entry) => entry.instanceId === selection.instanceId,
                );
                return (
                  provider !== undefined &&
                  isAcpNativeDefaultSentinel(provider, requestedModel) &&
                  (input.target?.providerInstanceId === undefined ||
                    input.target.providerInstanceId === selection.instanceId) &&
                  (input.target?.driverKind === undefined ||
                    input.target.driverKind === provider.driver)
                );
              });
              if (defaultRoleSelection !== undefined) {
                delegateInput = {
                  ...delegateInput,
                  target: {
                    ...input.target,
                    providerInstanceId: defaultRoleSelection.instanceId,
                  },
                };
              }
            }
            if (selectedRoleTarget !== undefined) {
              defaultRoleSelection = selectedRoleTarget;
              delegateInput = {
                ...delegateInput,
                ...(role === "inspector" && !performanceInspection
                  ? leafInspectorDelegationModes()
                  : {}),
                target: bindRoleTarget(selectedRoleTarget, providers),
              };
            }
          }
          const parentRun = dispatchParentRun;
          if (
            parentRun === undefined ||
            parentRun.rootNodeId === null ||
            parentRun.providerInstanceId !== scope.thread.providerInstanceId
          ) {
            return yield* failure(
              "parent_not_active",
              "Delegated tasks require an active run owned by this MCP provider session.",
            );
          }
          const parentNodeId = parentRun.rootNodeId;
          const isRetryOfAcceptedDelegation =
            acceptedRequest ||
            (input.clientRequestId === undefined &&
              (yield* requireCommitState(commandId, plannedRequestTaskId)));
          const store = yield* resolveDelegationTeamScope(
            scope.thread.threadId,
            !isRetryOfAcceptedDelegation &&
              (requestedChecklistItemId !== undefined ||
                requestedHandoffTaskIds !== undefined ||
                resumeFromTaskId !== undefined ||
                reuseWorktreeFromTaskId !== undefined),
          );
          const independentReviewer = isIndependentReviewerRole(
            hasExplicitOrInheritedTeammate ? resolvedRoleHint : delegateInput.role,
            roleHeaderTask,
            roleHeaderTitle,
          );
          const receivingCheckpointSharedRoot = isRetryOfAcceptedDelegation
            ? undefined
            : yield* resolveFreshPrimarySharedCheckpointRoot({
                parentThread: parent.thread,
                taskText: delegateInput.task,
                isolation: delegateInput.isolation,
                resumed: resumeFromTaskId !== undefined,
                reusedWorktree: reuseWorktreeFromTaskId !== undefined,
              });
          const handoff = isRetryOfAcceptedDelegation
            ? undefined
            : yield* loadHandoffContext(scope, delegateInput.handoffTaskIds, {
                independentReviewer,
                checklistItemId: requestedChecklistItemId,
                dispatchTask: delegateInput.task,
                checkpointSharedRoot: receivingCheckpointSharedRoot,
                parentThread: parent.thread,
              });
          const handoffContext = handoff?.text;
          const dispatchDelegatedTask = Effect.gen(function* () {
            const plannedTaskId = plannedRequestTaskId;
            const plannedChildThreadId = IdAllocator.derive.delegatedTaskThread({ commandId });
            const accepted =
              isRetryOfAcceptedDelegation || (yield* requireCommitState(commandId, plannedTaskId));
            const existingContext =
              accepted && Option.isSome(store)
                ? yield* store.value.provide(
                    readTeamDelegatedTaskContext(store.value.scope, plannedTaskId, commandId),
                  )
                : undefined;
            const resumeSource =
              resumeFromTaskId === undefined || accepted
                ? undefined
                : yield* resolveResumableSourceTask(
                    scope,
                    parent.thread,
                    callerRole,
                    resumeFromTaskId,
                    store,
                  );
            if (
              resumeSource !== undefined &&
              requestedChecklistItemId !== undefined &&
              resumeSource.priorContext?.checklistItemId !== undefined &&
              requestedChecklistItemId !== resumeSource.priorContext.checklistItemId
            ) {
              return yield* failure(
                "invalid_request",
                `Cannot change checklistItemId when resuming task ${resumeSource.sourceTask.id} (expected ${resumeSource.priorContext.checklistItemId}).`,
              );
            }
            const effectiveChecklistItemId =
              requestedChecklistItemId ??
              existingContext?.checklistItemId ??
              resumeSource?.priorContext?.checklistItemId;
            const effectiveRecordToScratchpad =
              input.recordToScratchpad ??
              existingContext?.recordToScratchpad ??
              resumeSource?.priorContext?.recordToScratchpad;
            const effectiveOwnerRole =
              requestedOwnerRole ??
              existingContext?.ownerRole ??
              resumeSource?.priorContext?.ownerRole;
            const earlyPriorResumeRole =
              resumeSource?.priorContext?.ownerRole ??
              (resumeSource !== undefined
                ? delegatedRoleFromPrompt(resumeSource.sourceTask.prompt)
                : undefined);
            const effectiveDelegationRole =
              delegateInput.role !== undefined && delegateInput.role !== "general"
                ? delegateInput.role
                : (earlyPriorResumeRole ?? specialistRole ?? effectiveOwnerRole);
            const isReviewerDelegation =
              independentReviewer || isIndependentReviewerRole(effectiveDelegationRole);
            if (!accepted && delegateInput.isolation === "worktree" && isReviewerDelegation) {
              return yield* rejectReviewerWorktreeIsolation();
            }
            const inspectLinkedWorktreeSurvival = Effect.fn(
              "OrchestratorMcpService.inspectLinkedWorktreeSurvival",
            )(function* (workspaceRoot: string, priorWorktreePath: string) {
              const callFs = yield* Effect.serviceOption(FileSystem.FileSystem);
              const callPath = yield* Effect.serviceOption(Path.Path);
              const fsOpt = Option.orElse(callFs, () => layerFileSystem);
              const pathOpt = Option.orElse(callPath, () => layerPath);
              return yield* inspectPriorWorktreeSurvival(gitDriver, {
                workspaceRoot,
                priorWorktreePath,
                fileSystem: Option.getOrUndefined(fsOpt),
                path: Option.getOrUndefined(pathOpt),
              }).pipe(
                Effect.mapError((error) =>
                  failure(
                    error.code === "worktree_path_conflict"
                      ? "invalid_request"
                      : "orchestration_error",
                    error.detail,
                  ),
                ),
              );
            });
            const hasReceiptWorktreeContext =
              resumeSource?.priorContext?.receiptWorktree !== undefined ||
              resumeSource?.priorContext?.receiptGitBaseline !== undefined;
            let priorWorktreeSurvives = false;
            if (
              !accepted &&
              !hasReceiptWorktreeContext &&
              delegateInput.isolation !== "shared" &&
              resumeSource?.hasPriorIsolatedWorktree &&
              resumeSource.priorWorktreePath !== null
            ) {
              const project = yield* requireProject(parent.thread.projectId);
              const inspection = yield* inspectLinkedWorktreeSurvival(
                project.workspaceRoot,
                resumeSource.priorWorktreePath,
              );
              priorWorktreeSurvives = inspection.survives;
            }
            const needsFreshWorktree =
              !accepted &&
              !priorWorktreeSurvives &&
              !(hasReceiptWorktreeContext && resumeSource?.priorWorktreePath !== null) &&
              (delegateInput.isolation === "worktree" ||
                (resumeSource?.hasPriorIsolatedWorktree === true &&
                  delegateInput.isolation !== "shared"));
            if (needsFreshWorktree && isReviewerDelegation) {
              return yield* rejectReviewerWorktreeIsolation();
            }
            const isReviewAttachment =
              isReviewRoundRole(
                hasExplicitOrInheritedTeammate ? resolvedRoleHint : delegateInput.role,
                roleHeaderTask,
                roleHeaderTitle,
              ) ||
              isReviewRoundRole(effectiveOwnerRole) ||
              effectiveOwnerRole?.trim().toLowerCase() === "audit";
            const dispatchGit = isReviewAttachment ? reviewGit : gitDriver;
            const mergedHandoffIds = [
              ...new Set([
                ...(existingContext?.handoffTaskIds ?? []),
                ...(resumeSource?.priorContext?.handoffTaskIds ?? []),
                ...(requestedHandoffTaskIds ?? []),
              ]),
            ];
            const effectiveHandoffTaskIds =
              mergedHandoffIds.length === 0
                ? undefined
                : (mergedHandoffIds as ReadonlyArray<NodeId>);
            const needsTeamLifecycle =
              effectiveChecklistItemId !== undefined || effectiveRecordToScratchpad !== undefined;
            if (needsTeamLifecycle && Option.isNone(store)) {
              return yield* failure(
                "invalid_request",
                "checklistItemId and recordToScratchpad require a configured team scratchpad store.",
              );
            }
            if (resumeSource !== undefined && !accepted) {
              const inMemoryDuplicate = resumedBySourceTaskId.get(resumeSource.sourceTask.id);
              if (inMemoryDuplicate !== undefined && inMemoryDuplicate.commandId !== commandId) {
                return yield* failure(
                  "invalid_request",
                  `Delegated task ${resumeSource.sourceTask.id} has already been resumed by task ${inMemoryDuplicate.taskId}.`,
                );
              }
              const projectedDuplicate = resumeSource.parentSubagents.find(
                (candidate) =>
                  candidate.resumedFromTaskId === resumeSource.sourceTask.id &&
                  candidate.id !== plannedTaskId,
              );
              if (projectedDuplicate !== undefined) {
                return yield* failure(
                  "invalid_request",
                  `Delegated task ${resumeSource.sourceTask.id} has already been resumed by task ${projectedDuplicate.id}.`,
                );
              }
              if (Option.isSome(store)) {
                const persistedDuplicate = yield* store.value.provide(
                  findTeamDelegatedTaskContextByResumedFrom(
                    store.value.scope,
                    resumeSource.sourceTask.id,
                    { taskId: plannedTaskId, commandId },
                  ),
                );
                if (persistedDuplicate !== undefined) {
                  return yield* failure(
                    "invalid_request",
                    `Delegated task ${resumeSource.sourceTask.id} has already been resumed by task ${persistedDuplicate.taskId}.`,
                  );
                }
              }
            }
            const priorClaimToken = resumeSource?.priorContext?.claimToken;
            const priorChildThreadId = resumeSource?.sourceChildThreadId ?? null;
            let reviewItemId: string | undefined;
            let fixForReviewTaskId: TeamDelegatedTaskContext["fixForReviewTaskId"];
            let effectiveUsageSaver: UsageSaverSettings | undefined;
            let validatedContextWindowTokens: number | null | undefined;
            if (!accepted) {
              const { settings } = yield* ensureEffectiveRoles();
              const resolvedProjectSettings = resolveProjectSettings(
                settings,
                parent.thread.projectId,
              ).settings;
              const orchestrationPolicy =
                resolvedProjectSettings.adaptiveExecution?.orchestrationPolicy ??
                settings.adaptiveExecution?.orchestrationPolicy ??
                DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY;
              effectiveUsageSaver =
                resolvedProjectSettings.usageSaver ??
                settings.usageSaver ??
                settings.adaptiveExecution?.usageSaver ??
                DEFAULT_USAGE_SAVER_SETTINGS;
              const usageSaverProfile = resolveUsageSaverProfile(effectiveUsageSaver);
              const effectiveMaxParallelAgents = Math.max(
                1,
                Math.min(
                  orchestrationPolicy.maxParallelAgents,
                  usageSaverProfile.maxParallelAgentsCap,
                ),
              );
              const { subagents: parentSubagents } = yield* loadThreadRecords(
                scope.thread.threadId,
                ["subagents"],
              );
              const peerAppOwnedSubagents = parentSubagents.filter(
                (candidate) =>
                  candidate.origin === "app_owned" &&
                  candidate.threadId === scope.thread.threadId &&
                  candidate.id !== plannedTaskId &&
                  candidate.id !== resumeSource?.sourceTask.id,
              );
              const activePeerSubagents = peerAppOwnedSubagents.filter((candidate) =>
                isOrchestrationV2WorkActive(candidate.status),
              );
              const classification = classifyChecklistReview({
                ownerRole: effectiveOwnerRole,
                task: roleHeaderTask,
                title: roleHeaderTitle,
              });
              const budgetItemId = yield* resolveDelegationBudgetItemId(
                scope.thread.threadId,
                store,
                {
                  checklistItemId: effectiveChecklistItemId,
                  handoffTaskIds: effectiveHandoffTaskIds,
                  classification,
                  subagents: parentSubagents,
                },
              );
              reviewItemId = budgetItemId;
              fixForReviewTaskId = yield* enforceChecklistDelegationBudget(
                scope.thread.threadId,
                store,
                {
                  checklistItemId: budgetItemId,
                  classification,
                  subagents: parentSubagents,
                },
              );
              if (effectiveChecklistItemId !== undefined && !isReviewAttachment) {
                const checklistSnapshot = Option.isSome(store)
                  ? yield* readDelegationChecklist(store.value)
                  : undefined;
                const currentChecklistItem = checklistSnapshot?.items.find(
                  (candidate) => candidate.id === effectiveChecklistItemId,
                );
                const itemClaimedOrUnknown =
                  currentChecklistItem === undefined ||
                  currentChecklistItem.status === "in_progress";
                if (itemClaimedOrUnknown) {
                  for (const activeCandidate of activePeerSubagents) {
                    const activeContext = yield* readDelegatedTaskContextUnlocked(
                      store,
                      activeCandidate.id,
                    ).pipe(Effect.catchCause(() => Effect.undefined));
                    if (activeContext?.checklistItemId === effectiveChecklistItemId) {
                      return yield* failure(
                        "invalid_request",
                        `Checklist item ${effectiveChecklistItemId} is already in progress on active task ${activeCandidate.id}. Wait for it to finish or cancel it before reassigning.`,
                      );
                    }
                  }
                }
              }
              if (activePeerSubagents.length >= effectiveMaxParallelAgents) {
                return yield* failure(
                  "invalid_request",
                  `Maximum parallel delegated agents (${effectiveMaxParallelAgents}) are already active on this thread. Wait for an active task to finish or cancel one before delegating another.`,
                );
              }
              if (
                budgetItemId === undefined &&
                isReviewRoundRole(
                  hasExplicitOrInheritedTeammate ? resolvedRoleHint : delegateInput.role,
                  roleHeaderTask,
                  roleHeaderTitle,
                )
              ) {
                let priorReviewRounds = 0;
                for (const candidate of peerAppOwnedSubagents) {
                  if (
                    candidate.status !== "completed" &&
                    !isOrchestrationV2WorkActive(candidate.status)
                  ) {
                    continue;
                  }
                  const candidateContext = yield* readDelegatedTaskContextUnlocked(
                    store,
                    candidate.id,
                  ).pipe(Effect.catchCause(() => Effect.undefined));
                  const candidateBrief = yield* readDelegatedTaskBrief(candidate.id);
                  const candidateIdentity = historicalTaskIdentity(
                    candidateBrief,
                    candidateContext?.ownerRole,
                    candidate,
                  );
                  const candidateIsReview = isReviewRoundRole(
                    candidateIdentity.role,
                    candidateIdentity.prompt,
                    candidateIdentity.title,
                  );
                  if (candidateIsReview) priorReviewRounds += 1;
                }
                if (priorReviewRounds >= orchestrationPolicy.maxReviewRounds) {
                  return yield* failure(
                    "invalid_request",
                    `Maximum review rounds (${orchestrationPolicy.maxReviewRounds}) reached. Escalate remaining issues to the orchestrator or user instead of starting another review loop.`,
                  );
                }
              }
              yield* validateChecklistItem(store, {
                checklistItemId: budgetItemId,
                claimToken: commandId,
                expectedPreviousClaimToken: priorClaimToken,
                allowFailedReassign: resumeSource !== undefined,
                // An inferred budget item does not assign the task to the checklist.
                isReviewAttachment: isReviewAttachment || effectiveChecklistItemId === undefined,
              });
            }
            // Receipt replay reuses the committed command, even if its provider is no longer listed.
            let target: ResolvedTarget = accepted
              ? { modelSelection: parent.thread.modelSelection, supportedRuntimeModes: undefined }
              : pinned
                ? {
                    modelSelection: pinned,
                    supportedRuntimeModes: providers.find(
                      (provider) => provider.instanceId === pinned.instanceId,
                    )?.supportedRuntimeModes,
                  }
                : yield* resolveTargetRechecking({
                    parent,
                    target: delegateInput.target,
                    providers,
                    defaultRoleSelection,
                    priorSelection: resumeSource?.priorModelSelection,
                    skipProjectEnablementFilter: accepted,
                  });
            if (!accepted) {
              const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
              const resolvedProvider = providers.find(
                (provider) => provider.instanceId === target.modelSelection.instanceId,
              );
              const exhaustedWindow = exhaustedUsageWindow(
                resolvedProvider,
                nowMs,
                target.modelSelection.model,
              );
              const activeFailure = usageLimitBreaker.getActiveFailure({
                instanceId: target.modelSelection.instanceId,
                model: target.modelSelection.model,
                quotaBucket: exhaustedWindow?.id,
                provider: resolvedProvider,
                nowMs,
              });
              if (exhaustedWindow !== undefined || activeFailure !== undefined) {
                if (pinned)
                  return yield* failure(
                    "provider_unavailable",
                    "The selected teammate is usage-limited.",
                  );
                const { settings, roles } = yield* ensureEffectiveRoles();
                const delegationRole =
                  authoritativeTeammate ??
                  (performanceInspection
                    ? performanceRole
                    : inheritedResumeTeammateId !== undefined
                      ? roles.find((role) => role.id === inheritedResumeTeammateId)
                      : resolveDelegationFallbackRole(roles, input.role, input.task));
                const fallbackCandidate = resolveEligibleRoleFallbackSelection({
                  role: delegationRole,
                  limitedSelection: target.modelSelection,
                  providers,
                  settings,
                  projectId: parent.thread.projectId,
                  nowMs,
                  breaker: usageLimitBreaker,
                });
                let appliedFallback = false;
                if (
                  fallbackCandidate !== null &&
                  (!enforceBoundTarget ||
                    matchesRoleSelection(fallbackCandidate.selection, providers))
                ) {
                  const orchestrationCapableInstanceIds =
                    yield* loadOrchestrationCapableInstanceIds();
                  if (
                    orchestrationCapableInstanceIds.has(fallbackCandidate.provider.instanceId) &&
                    providerConstraints(fallbackCandidate.provider, true).length === 0
                  ) {
                    const advertisedFallback = advertisedModel(
                      fallbackCandidate.provider,
                      fallbackCandidate.selection.model,
                    );
                    const fallbackDescriptors = advertisedFallback?.capabilities?.optionDescriptors;
                    const fallbackOptions = normalizeProviderOptionSelections(
                      fallbackDescriptors,
                      fallbackCandidate.selection.options,
                    );
                    const explicitOptions = input.target?.options;
                    const explicitFallbackOptions =
                      explicitOptions !== undefined &&
                      (explicitOptions.length === 0 ||
                        enforceBoundTarget ||
                        fallbackCandidate.selection.instanceId === target.modelSelection.instanceId)
                        ? normalizeProviderOptionSelections(fallbackDescriptors, explicitOptions)
                        : undefined;
                    if (explicitFallbackOptions !== undefined) {
                      const invalid = invalidOptionSelections(
                        explicitFallbackOptions,
                        fallbackDescriptors,
                      );
                      if (invalid.length > 0) {
                        return yield* failure(
                          "invalid_request",
                          `Model ${fallbackCandidate.selection.model} on provider ${fallbackCandidate.selection.instanceId} rejected options: ${invalid.join(" ")}`,
                        );
                      }
                    }
                    const options = mergeOptionSelections(fallbackOptions, explicitFallbackOptions);
                    if (options !== undefined) {
                      const invalid = invalidOptionSelections(options, fallbackDescriptors);
                      if (invalid.length > 0) {
                        return yield* failure(
                          "invalid_request",
                          `Model ${fallbackCandidate.selection.model} on provider ${fallbackCandidate.selection.instanceId} rejected options: ${invalid.join(" ")}`,
                        );
                      }
                    }
                    target = {
                      modelSelection: {
                        instanceId: fallbackCandidate.selection.instanceId,
                        model: fallbackCandidate.selection.model,
                        ...(options === undefined ? {} : { options }),
                      },
                      supportedRuntimeModes: fallbackCandidate.provider.supportedRuntimeModes,
                    };
                    appliedFallback = true;
                  }
                }
                if (!appliedFallback && enforceBoundTarget) {
                  return yield* failure(
                    "provider_unavailable",
                    `Provider ${target.modelSelection.instanceId} model ${target.modelSelection.model} is usage-limited and no eligible fallback satisfies the requested target.`,
                  );
                }
              }
              if (providerAdapters.getValidatedCapabilities !== undefined) {
                const validated = yield* providerAdapters
                  .getValidatedCapabilities(target.modelSelection.instanceId, {
                    modelSlug: target.modelSelection.model,
                    ...(parent.thread.worktreePath !== null
                      ? { cwd: parent.thread.worktreePath }
                      : {}),
                  })
                  .pipe(Effect.orElseSucceed(() => undefined));
                if (validated !== undefined) {
                  if (validated.validatedAtRuntime && !validated.isSessionReady) {
                    const reasons = validated.degradationReasons.filter(
                      (reason) => reason.length > 0,
                    );
                    return yield* failure(
                      "provider_unavailable",
                      reasons.length > 0
                        ? `Provider ${target.modelSelection.instanceId} is not ready for delegated execution: ${reasons.join("; ")}`
                        : `Provider ${target.modelSelection.instanceId} is not ready for delegated execution.`,
                    );
                  }
                  validatedContextWindowTokens =
                    validated.effectiveContextWindowTokens ??
                    validated.capabilities.adaptiveExecution.defaultContextWindowTokens;
                }
              }
            }
            const priorBrief = resumeSource === undefined ? undefined : preloadedResumeBrief;
            const sourceEvidence = resumeSource && delegatedRoleEvidence(resumeSource.sourceTask);
            const priorResumeRole =
              resumeSource?.sourceTask.assignedRole ??
              resumeSource?.priorContext?.ownerRole ??
              sourceEvidence?.role;
            const priorTeammateLane =
              priorBrief?.teammateId === undefined
                ? undefined
                : agentTeamTeammateLane(priorBrief.teammateId);

            const dispatchModes =
              accepted && input.teammateId !== undefined
                ? { runtimeMode: "inherit" as const, interactionMode: "inherit" as const }
                : resumedPerformanceInspection
                  ? readOnlySpecialistDelegationModes(delegateInput, "performance-specialist")
                  : delegateInput;
            const runtimeMode = yield* resolveRuntimeMode(
              parent.thread.runtimeMode,
              dispatchModes.runtimeMode,
              target,
              reviewerModes?.clampRuntimeMode && !resumedPerformanceInspection
                ? { clampToCeiling: true }
                : undefined,
            );
            const resumeModeRole =
              resumeSource?.sourceTask.assignedRole ??
              (priorBrief?.teammateId === undefined
                ? priorResumeRole
                : (priorSpecialistRole ?? priorTeammateLane));
            const legacyPrompt = sourceEvidence?.prompt;
            const isReadOnlyLineageResume =
              resumeSource !== undefined &&
              (isLeafInspectorTask(resumeSource.sourceTask) ||
                (legacyPrompt !== undefined && isPlannerPrompt(legacyPrompt)) ||
                (isReadOnlyDelegatedRole(
                  resumeModeRole,
                  priorBrief?.teammateId === undefined ? legacyPrompt : undefined,
                ) &&
                  !isReviewRoundRole(resumeModeRole)));
            const routineRole =
              delegateInput.role !== undefined && delegateInput.role !== "general"
                ? delegateInput.role
                : (priorResumeRole ?? specialistRole ?? effectiveOwnerRole);
            // Explicit non-general roles and read-only lineages outrank header-inferred specialist roles.
            const routineDefaultMode =
              readOnlySpecialistModes !== undefined ||
              isReadOnlyLineageResume ||
              resumedPerformanceInspection
                ? undefined
                : routineDelegatedInteractionMode({
                    role: routineRole,
                    tier: delegateInput.tier,
                    interactionMode: input.interactionMode,
                  });
            const interactionMode =
              routineDefaultMode ??
              (yield* resolveInteractionMode(
                parent.thread.interactionMode,
                dispatchModes.interactionMode,
                reviewerModes?.clampInteractionMode && !resumedPerformanceInspection
                  ? { clampToCeiling: true }
                  : undefined,
              ));
            const isExplicitWritableRole =
              delegateInput.role === "implementation" ||
              delegateInput.role === "design" ||
              delegateInput.role === "test";
            const isReadOnlyChild =
              !isExplicitWritableRole &&
              (delegateInput.role === "inspector" ||
                delegateInput.role === "planner" ||
                delegateInput.role === "research" ||
                delegateInput.role === "review" ||
                readOnlyClampedModes !== undefined ||
                isReadOnlyDelegatedRole(resolvedRoleHint, roleHeaderTask, roleHeaderTitle) ||
                (resumeSource !== undefined &&
                  delegateInput.role === undefined &&
                  isReadOnlyDelegatedRole(resumeModeRole, undefined)));
            const resolveStackedDependencyBase = Effect.fn(
              "OrchestratorMcpService.resolveStackedDependencyBase",
            )(function* (projectWorkspaceRoot: string) {
              if (mergedHandoffIds.length === 0) return undefined;
              const handoffTasks = yield* loadTasks(scope.thread.threadId, mergedHandoffIds);
              const tasksById = new Map(handoffTasks.map((task) => [task.id, task]));
              let durableReceipts: ReadonlyArray<CompletionReceiptSummary> | undefined;
              const parentEffectiveRoot = normalizeProjectPathForDispatch(
                parent.thread.worktreePath?.trim() || projectWorkspaceRoot,
              );
              const findDurableReceipt = Effect.fn("OrchestratorMcpService.findDurableReceipt")(
                function* (taskId: NodeId) {
                  if (Option.isNone(store)) {
                    return completionReceiptCacheByTaskId.get(taskId)?.receipt;
                  }
                  durableReceipts ??= yield* store.value
                    .provide(listTeamCompletionReceipts(store.value.scope))
                    .pipe(Effect.mapError(delegationBudgetReadFailure));
                  return (
                    durableReceipts.findLast((candidate) => candidate.taskId === taskId) ??
                    completionReceiptCacheByTaskId.get(taskId)?.receipt
                  );
                },
              );
              const extractDurableReceiptBase = (receipt: CompletionReceiptSummary | undefined) => {
                const durableHeadSha = receipt?.headSha?.trim() ?? "";
                const durableRoot = receipt?.root?.trim() ?? "";
                if (
                  durableHeadSha.length > 0 &&
                  /^[0-9a-f]{40,64}$/i.test(durableHeadSha) &&
                  durableRoot.length > 0
                ) {
                  return {
                    explicitBaseRef: durableHeadSha,
                    explicitBaseCwd: undefined as string | undefined,
                    requireExactCommitId: true,
                  } as const;
                }
                return undefined;
              };
              // Prefer the latest handoff task's verified completion receipt headSha; fall back to live isolated worktree HEAD only when no receipt exists.
              for (let index = mergedHandoffIds.length - 1; index >= 0; index -= 1) {
                const handoffId = mergedHandoffIds[index]!;
                const handoffTask = tasksById.get(handoffId);
                const receiptTaskId = handoffTask?.id ?? handoffId;
                const durableReceipt = yield* findDurableReceipt(receiptTaskId);
                const isReadOnlyHandoff =
                  handoffTask !== undefined
                    ? usesReadOnlyStandingPreamble(
                        handoffTask.assignedRole ?? durableReceipt?.ownerRole,
                        handoffTask.assignedRole === undefined ? handoffTask.prompt : undefined,
                        handoffTask.assignedRole === undefined ? handoffTask.title : undefined,
                      )
                    : usesReadOnlyStandingPreamble(durableReceipt?.ownerRole);
                if (durableReceipt !== undefined) {
                  if (durableReceipt.taskId !== receiptTaskId) {
                    return yield* failure(
                      "invalid_request",
                      `Cannot resolve dependency base for handoff task ${receiptTaskId}: recorded completion receipt taskId "${durableReceipt.taskId}" does not match handoff task.`,
                    );
                  }
                  const expectedChildThreadId = handoffTask?.childThreadId?.trim() || null;
                  const receiptChildThreadId = durableReceipt.childThreadId?.trim() || null;
                  if (
                    expectedChildThreadId !== null &&
                    receiptChildThreadId !== expectedChildThreadId
                  ) {
                    return yield* failure(
                      "invalid_request",
                      `Cannot resolve dependency base for handoff task ${receiptTaskId}: recorded completion receipt childThreadId ${durableReceipt.childThreadId === null ? "null" : `"${durableReceipt.childThreadId}"`} does not match handoff child thread "${expectedChildThreadId}".`,
                    );
                  }
                  const recordedHeadSha = durableReceipt.headSha?.trim() ?? "";
                  if (recordedHeadSha.length > 0 && !/^[0-9a-f]{40,64}$/i.test(recordedHeadSha)) {
                    return yield* failure(
                      "invalid_request",
                      `Cannot resolve dependency base for handoff task ${receiptTaskId}: recorded receipt headSha "${durableReceipt.headSha}" is not a valid commit object ID.`,
                    );
                  }
                  const durableRoot = durableReceipt.root?.trim() ?? "";
                  const receiptOnSharedParent =
                    durableRoot.length === 0 ||
                    normalizeProjectPathForDispatch(durableRoot) === parentEffectiveRoot;
                  if (
                    isReadOnlyHandoff &&
                    receiptOnSharedParent &&
                    durableReceipt.files.length === 0
                  ) {
                    continue;
                  }
                  const durableBase = extractDurableReceiptBase(durableReceipt);
                  if (durableBase !== undefined) {
                    return durableBase;
                  }
                  return yield* failure(
                    "invalid_request",
                    `Cannot resolve dependency base for handoff task ${receiptTaskId}: recorded completion receipt has no verified commit headSha.`,
                  );
                }
                if (
                  handoffTask === undefined ||
                  handoffTask.childThreadId === null ||
                  handoffTask.childThreadId === undefined
                ) {
                  return yield* failure(
                    "invalid_request",
                    `Cannot resolve dependency base for handoff task ${handoffId}: child thread is absent and no verified durable worktree base was recorded.`,
                  );
                }
                const childShell = yield* threadManagement
                  .getThreadShell(handoffTask.childThreadId)
                  .pipe(Effect.mapError(threadManagementFailure));
                if (childShell === null) {
                  return yield* failure(
                    "invalid_request",
                    `Cannot resolve dependency base for handoff task ${handoffTask.id}: child thread ${handoffTask.childThreadId} shell is missing and no verified durable worktree base was recorded.`,
                  );
                }
                const childWorktreePath = childShell.worktreePath?.trim() ?? "";
                const sharesParentRoot =
                  childWorktreePath.length === 0 ||
                  normalizeProjectPathForDispatch(childWorktreePath) === parentEffectiveRoot;
                if (!sharesParentRoot) {
                  const inspection = yield* inspectLinkedWorktreeSurvival(
                    projectWorkspaceRoot,
                    childWorktreePath,
                  );
                  if (!inspection.survives) {
                    return yield* failure(
                      "invalid_request",
                      `Cannot resolve dependency base for handoff task ${handoffTask.id}: dependency worktree "${childWorktreePath}" no longer survives and no verified durable receipt commit was recorded.`,
                    );
                  }
                  return {
                    explicitBaseRef: "HEAD",
                    explicitBaseCwd: childWorktreePath,
                    requireExactCommitId: false,
                  } as const;
                }
                if (isReadOnlyHandoff) {
                  continue;
                }
                return yield* failure(
                  "invalid_request",
                  `Cannot resolve dependency base for handoff task ${handoffTask.id}: child thread ${handoffTask.childThreadId} shares the parent workspace root and no verified durable receipt commit was recorded.`,
                );
              }
              return undefined;
            });
            const resolveWorktreeStrategy = Effect.fn(
              "OrchestratorMcpService.resolveWorktreeStrategy",
            )(function* (explicitOverride?: {
              readonly explicitBaseRef: string;
              readonly explicitBaseCwd?: string | undefined;
              readonly requireExactCommitId?: boolean | undefined;
            }) {
              const project = yield* requireProject(parent.thread.projectId);
              const explicitBase =
                explicitOverride ?? (yield* resolveStackedDependencyBase(project.workspaceRoot));
              const resolvedBase = yield* resolveDelegatedWorktreeBase(gitDriver, {
                cwd: project.workspaceRoot,
                ...(explicitBase === undefined
                  ? {}
                  : {
                      explicitBaseRef: explicitBase.explicitBaseRef,
                      ...(explicitBase.explicitBaseCwd === undefined
                        ? {}
                        : { explicitBaseCwd: explicitBase.explicitBaseCwd }),
                      ...(explicitBase.requireExactCommitId === undefined
                        ? {}
                        : { requireExactCommitId: explicitBase.requireExactCommitId }),
                    }),
              }).pipe(Effect.mapError((error) => failure("invalid_request", error.detail)));
              return { project, resolvedBase } as const;
            });
            let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
            let pinnedLessonRootBinding: OrchestrationV2Run["lessonRootBinding"];
            let capturedRoot: string | undefined;
            let capturedBaseSha: string | null = null;
            let receiptWorktree = resumeSource?.priorContext?.receiptWorktree;
            let receiptGitBaseline = resumeSource?.priorContext?.receiptGitBaseline;
            if (reuseWorktreeFromTaskId !== undefined && !accepted) {
              const source = yield* resolveReusableTaskWorktree(
                parent.thread,
                reuseWorktreeFromTaskId,
                store,
                dispatchGit.execute,
              );
              receiptWorktree = source.receiptWorktree;
              capturedRoot = receiptWorktree.root;
              workspaceStrategy = {
                type: "existing_worktree",
                worktreePath: receiptWorktree.root,
                ...(source.branch == null ? {} : { branch: source.branch }),
              };
              if (
                resumeSource === undefined &&
                source.lessonRootBinding?.projectId === parent.thread.projectId
              ) {
                const pathService = Option.orElse(
                  yield* Effect.serviceOption(Path.Path),
                  () => layerPath,
                );
                const sep = Option.getOrUndefined(pathService)?.sep;
                if (
                  sep !== undefined &&
                  exactLessonRootPath(source.lessonRootBinding.root, sep) ===
                    exactLessonRootPath(workspaceStrategy.worktreePath, sep)
                ) {
                  pinnedLessonRootBinding = source.lessonRootBinding;
                }
              }
              const base = yield* dispatchGit
                .resolveCommit({ cwd: capturedRoot, revision: "HEAD" })
                .pipe(
                  Effect.mapError(() =>
                    failure("invalid_request", "Unable to resolve the reused checkout commit."),
                  ),
                );
              capturedBaseSha = base.commitSha.trim() || null;
            } else if (resumeSource !== undefined && !accepted) {
              if (
                (receiptWorktree !== undefined ||
                  receiptGitBaseline !== undefined ||
                  (priorWorktreeSurvives && delegateInput.isolation !== "shared")) &&
                resumeSource.priorWorktreePath !== null
              ) {
                workspaceStrategy = {
                  type: "existing_worktree",
                  worktreePath: resumeSource.priorWorktreePath,
                  ...(resumeSource.priorBranch !== null
                    ? { branch: resumeSource.priorBranch }
                    : {}),
                };
                capturedRoot = resumeSource.priorWorktreePath;
                if (receiptWorktree !== undefined || receiptGitBaseline !== undefined) {
                  const unavailableWorktree = failure(
                    "invalid_request",
                    "The resumed Git worktree no longer matches its receipt baseline.",
                  );
                  const isResumedReadOnly =
                    receiptGitBaseline?.state === "read_only" &&
                    receiptWorktree !== undefined &&
                    isReadOnlyChild;
                  if (
                    Option.isNone(store) ||
                    resumeSource.history === undefined ||
                    (!isResumedReadOnly && receiptGitBaseline?.state !== "captured")
                  ) {
                    return yield* unavailableWorktree;
                  }
                  const identity = yield* (
                    receiptWorktree === undefined
                      ? resolveDelegatedTaskGitWorktree(dispatchGit.execute, capturedRoot)
                      : verifyDelegatedTaskExistingWorktree(
                          dispatchGit.execute,
                          capturedRoot,
                          receiptWorktree,
                        )
                  ).pipe(Effect.mapError(() => unavailableWorktree));
                  if (
                    !isResumedReadOnly &&
                    receiptGitBaseline?.state === "captured" &&
                    (identity.directoryIdentity !== receiptGitBaseline.directoryIdentity ||
                      !sameGitReceiptDirectory(identity.root, receiptGitBaseline.root) ||
                      !sameGitReceiptDirectory(identity.gitDir, receiptGitBaseline.gitDir) ||
                      !sameGitReceiptDirectory(identity.commonDir, receiptGitBaseline.commonDir))
                  )
                    return yield* unavailableWorktree;

                  yield* sealManagedCheckoutOwners(
                    store.value,
                    identity,
                    resumeSource.history,
                    { ...resumeSource.sourceTask, status: resumeSource.sourceStatus },
                    { id: parent.thread.id, subagents: resumeSource.parentSubagents },
                    { access: isResumedReadOnly ? "read" : "write" },
                  );
                  receiptWorktree ??= { ...identity, kind: "inherited" };
                } else if (resumeSource.originalBaseSha !== null) {
                  const resolvedBase = yield* resolveDelegatedWorktreeBase(gitDriver, {
                    cwd: resumeSource.priorWorktreePath,
                    explicitBaseRef: resumeSource.originalBaseSha,
                    requireExactCommitId: true,
                  }).pipe(Effect.mapError((error) => failure("invalid_request", error.detail)));
                  capturedBaseSha = resolvedBase.baseSha || null;
                }
              } else if (needsFreshWorktree) {
                receiptGitBaseline = { state: "pending" };
                receiptWorktree = undefined;
                const recordedBaseSha = resumeSource.originalBaseSha?.trim() ?? "";
                if (recordedBaseSha.length === 0) {
                  return yield* failure(
                    "invalid_request",
                    `Cannot resume delegated task ${resumeSource.sourceTask.id} into a new worktree without a verified recorded baseSha.`,
                  );
                }
                const { project, resolvedBase } = yield* resolveWorktreeStrategy({
                  explicitBaseRef: recordedBaseSha,
                  requireExactCommitId: true,
                });
                if (parent.thread.worktreePath !== null) {
                  const base = yield* dispatchGit
                    .resolveCommit({
                      cwd: parent.thread.worktreePath,
                      revision: "HEAD",
                    })
                    .pipe(
                      Effect.mapError(() =>
                        failure("invalid_request", "Unable to resolve the parent checkout commit."),
                      ),
                    );
                  yield* dispatchGit
                    .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
                    .pipe(
                      Effect.mapError(() =>
                        failure(
                          "invalid_request",
                          `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                        ),
                      ),
                    );
                }
                capturedRoot = project.workspaceRoot;
                capturedBaseSha = resolvedBase.baseSha || null;
                workspaceStrategy = {
                  type: "worktree",
                  baseRef: resolvedBase.baseRef,
                  startFromOrigin: resolvedBase.startFromOrigin,
                };
              } else {
                capturedRoot =
                  (resumeSource.hasPriorIsolatedWorktree ? undefined : resumeSource.priorRoot) ??
                  (yield* resolveDelegatedTaskTargetRoot(parent.thread, delegateInput.task));
              }
              if (capturedBaseSha === null) {
                if (resumeSource.originalBaseSha !== null) {
                  capturedBaseSha = resumeSource.originalBaseSha;
                } else if (capturedRoot !== undefined) {
                  capturedBaseSha = yield* dispatchGit
                    .resolveCommit({ cwd: capturedRoot, revision: "HEAD" })
                    .pipe(
                      Effect.map((resolved) => {
                        const trimmed = resolved.commitSha.trim();
                        return trimmed.length > 0 ? trimmed : null;
                      }),
                      Effect.catchCause(() => Effect.succeed(null)),
                    );
                }
              }
            } else if (needsFreshWorktree) {
              const { project, resolvedBase } = yield* resolveWorktreeStrategy();
              if (parent.thread.worktreePath !== null && mergedHandoffIds.length === 0) {
                const base = yield* dispatchGit
                  .resolveCommit({
                    cwd: parent.thread.worktreePath,
                    revision: "HEAD",
                  })
                  .pipe(
                    Effect.mapError(() =>
                      failure("invalid_request", "Unable to resolve the parent checkout commit."),
                    ),
                  );
                yield* dispatchGit
                  .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
                  .pipe(
                    Effect.mapError(() =>
                      failure(
                        "invalid_request",
                        `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                      ),
                    ),
                  );
              }
              capturedRoot = project.workspaceRoot;
              capturedBaseSha = resolvedBase.baseSha || null;
              workspaceStrategy = {
                type: "worktree",
                baseRef: resolvedBase.baseRef,
                startFromOrigin: resolvedBase.startFromOrigin,
              };
            } else if (!accepted || existingContext === undefined) {
              capturedRoot =
                delegateInput.isolation === "worktree"
                  ? (parent.thread.worktreePath ??
                    Option.getOrUndefined(
                      yield* projects
                        .getById(parent.thread.projectId)
                        .pipe(Effect.catchCause(() => Effect.succeedNone)),
                    )?.workspaceRoot)
                  : yield* resolveDelegatedTaskTargetRoot(parent.thread, delegateInput.task);
              if (capturedRoot !== undefined) {
                capturedBaseSha = yield* dispatchGit
                  .resolveCommit({ cwd: capturedRoot, revision: "HEAD" })
                  .pipe(
                    Effect.map((resolved) => {
                      const trimmed = resolved.commitSha.trim();
                      return trimmed.length > 0 ? trimmed : null;
                    }),
                    Effect.catchCause(() => Effect.succeed(null)),
                  );
              }
            }
            if (
              !accepted &&
              resumeSource === undefined &&
              reuseWorktreeFromTaskId === undefined &&
              workspaceStrategy === undefined &&
              parent.thread.worktreePath != null &&
              Option.isSome(store)
            ) {
              const project = yield* requireProject(parent.thread.projectId);
              const settings = yield* serverSettings.getSettings.pipe(
                Effect.mapError(() =>
                  failure("orchestration_error", "Unable to read server settings."),
                ),
              );
              const roots = resolveProjectSettings(settings, parent.thread.projectId, project)
                .settings.additionalWorkspaceRoots;
              const parentWorktreePath = parent.thread.worktreePath;
              const projectRoots = [project.workspaceRoot, ...roots];
              const parentDirectory = yield* readGitReceiptDirectoryIdentity(
                parentWorktreePath,
              ).pipe(
                Effect.mapError(() =>
                  failure("invalid_request", "Unable to resolve the inherited Git worktree."),
                ),
              );
              const projectRootIdentities: Array<{
                readonly root: string;
                readonly directoryIdentity: string;
              }> = [];
              let matchesConfiguredProjectRoot = false;
              for (const candidate of projectRoots) {
                const resolved = yield* readGitReceiptDirectoryIdentity(candidate).pipe(
                  Effect.mapError(() =>
                    failure("orchestration_error", "Unable to resolve a project workspace root."),
                  ),
                );
                projectRootIdentities.push(resolved);
                if (
                  sameGitReceiptDirectory(resolved.root, parentDirectory.root) &&
                  resolved.directoryIdentity === parentDirectory.directoryIdentity
                ) {
                  matchesConfiguredProjectRoot = true;
                  break;
                }
              }
              if (!matchesConfiguredProjectRoot) {
                const identity = yield* resolveDelegatedTaskGitWorktree(
                  dispatchGit.execute,
                  parentWorktreePath,
                ).pipe(
                  Effect.mapError(() =>
                    failure("invalid_request", "Unable to resolve the inherited Git worktree."),
                  ),
                );
                const [identityRootId, identityGitId, identityCommonId] =
                  identity.directoryIdentity.split("/");
                const isLinkedWorktree =
                  !sameGitReceiptDirectory(identity.gitDir, identity.commonDir) ||
                  !identityGitId ||
                  !identityCommonId ||
                  identityGitId !== identityCommonId;
                const distinctFromProjectRoots =
                  isLinkedWorktree &&
                  !projectRootIdentities.some(
                    (resolved) =>
                      sameGitReceiptDirectory(resolved.root, identity.root) &&
                      resolved.directoryIdentity === identityRootId,
                  );
                if (distinctFromProjectRoots) {
                  if (
                    capturedRoot !== undefined &&
                    !(yield* matchesGitReceiptRootDirectory(capturedRoot, identity))
                  ) {
                    capturedBaseSha = yield* dispatchGit
                      .resolveCommit({ cwd: identity.root, revision: "HEAD" })
                      .pipe(
                        Effect.map(({ commitSha }) => commitSha.trim() || null),
                        Effect.catchCause(() => Effect.succeed(null)),
                      );
                  }
                  if (capturedBaseSha === null) {
                    return yield* failure(
                      "orchestration_error",
                      "Unable to resolve the inherited Git worktree baseline commit.",
                    );
                  }
                  const history = yield* store.value
                    .provide(readTeamDelegatedTaskBudgetHistory(store.value.scope))
                    .pipe(
                      Effect.mapError(() =>
                        failure("invalid_request", "Unable to read inherited worktree ownership."),
                      ),
                    );
                  const { subagents } = yield* loadThreadRecords(parent.thread.id, ["subagents"]);
                  yield* sealManagedCheckoutOwners(
                    store.value,
                    identity,
                    history,
                    undefined,
                    { id: parent.thread.id, subagents },
                    { access: isReadOnlyChild ? "read" : "write" },
                  );
                  receiptWorktree = { ...identity, kind: "inherited" };
                  if (isReadOnlyChild) {
                    receiptGitBaseline = { state: "read_only" };
                  }
                  capturedRoot = identity.root;
                  workspaceStrategy = {
                    type: "existing_worktree",
                    worktreePath: parentWorktreePath,
                    ...(parent.thread.branch == null ? {} : { branch: parent.thread.branch }),
                  };
                }
              }
            }
            if (
              !accepted &&
              resumeSource === undefined &&
              receiptGitBaseline === undefined &&
              Option.isSome(store) &&
              (workspaceStrategy?.type === "worktree" || receiptWorktree !== undefined)
            ) {
              receiptGitBaseline = { state: "pending" };
            }
            if (workspaceStrategy?.type === "worktree") {
              workspaceStrategy = {
                ...workspaceStrategy,
                branch: buildDelegatedWorktreeBranchName(delegateInput),
              };
            }
            const recoveryContext =
              resumeSource === undefined || accepted
                ? undefined
                : yield* loadRecoveryContext({
                    scope,
                    resumeSource,
                    effectiveChecklistItemId,
                    recoveryRoot: capturedRoot,
                    originalBaseSha: capturedBaseSha,
                    worktreeReused: workspaceStrategy?.type === "existing_worktree",
                    effectiveHandoffTaskIds,
                    explicitHandoffTaskIds: delegateInput.handoffTaskIds,
                    store,
                  });
            const rootContext =
              accepted || workspaceStrategy?.type === "worktree"
                ? undefined
                : yield* loadChildRootContext(parent.thread, delegateInput.task, {
                    resumed: resumeSource !== undefined,
                    pinnedRoot:
                      workspaceStrategy?.type === "existing_worktree"
                        ? (resumeSource?.literalWorktreePath ?? workspaceStrategy.worktreePath)
                        : undefined,
                    pinnedLessonRootBinding,
                    activeChecklistItemId: effectiveChecklistItemId,
                    model: target.modelSelection.model,
                    role: delegateInput.role ?? effectiveOwnerRole,
                    delegatedRole: specialistRole ?? delegateInput.role ?? effectiveOwnerRole,
                    teamScope: Option.isSome(store) ? store.value.scope : undefined,
                    usageSaver: effectiveUsageSaver,
                    contextWindowTokens: validatedContextWindowTokens,
                  });
            // Share one Turn-1 context budget across the recovery, workspace, and
            // handoff blocks so a resumed task cannot stack all three at full size.
            const {
              formattedRecoveryContext,
              preinjectedRootContext: boundedPreinjectedRootContext,
              handoffContext: boundedHandoffContext,
              selectedSimMemory: boundedSelectedSimMemory,
            } = boundTurn1ContextBlocks({
              recoveryContext,
              preinjectedRootContext: rootContext?.text,
              selectedSimMemorySpans: rootContext?.selectedSimMemorySpans,
              handoffContext,
            });
            const promptDelegateInput =
              formattedRecoveryContext === undefined
                ? delegateInput
                : {
                    ...delegateInput,
                    task: `${formattedRecoveryContext}\n\n${delegateInput.task}`,
                  };
            let resolvedTokenBudget: SubagentTokenBudget | undefined;
            if (replayingAcceptedTeammate) {
              resolvedTokenBudget = undefined;
            } else if (explicitTokenBudgetOverride) {
              resolvedTokenBudget = validatedTokenBudgetOverride;
            } else if (resumeSource?.sourceTask.tokenBudget !== undefined) {
              resolvedTokenBudget = resumeSource.sourceTask.tokenBudget;
            } else {
              if (loadedSettings === undefined) {
                loadedSettings = yield* serverSettings.getSettings.pipe(
                  Effect.mapError(() =>
                    failure("orchestration_error", "Unable to read server settings."),
                  ),
                );
              }
              const tokenBudgetRole = hasExplicitOrInheritedTeammate
                ? (specialistRole ?? resolvedRoleHint ?? effectiveOwnerRole)
                : (specialistRole ?? delegateInput.role ?? effectiveOwnerRole);
              resolvedTokenBudget =
                resolveRoleTokenBudget(loadedSettings, tokenBudgetRole, {
                  projectId: parent.thread.projectId,
                  prompt: roleHeaderTask,
                  title: roleHeaderTitle,
                  tier: delegateInput.tier,
                }) ??
                defaultDelegatedTokenBudget({
                  role: tokenBudgetRole,
                  tier: delegateInput.tier,
                });
            }
            const resolvedTeammateId =
              authoritativeTeammate?.id ??
              (resolvedRoleId !== undefined &&
              input.role !== undefined &&
              resolvedRoleId === input.role
                ? resolvedRoleId
                : undefined);
            const inheritsPriorBrief =
              resumeSource !== undefined &&
              (resumedPerformanceInspection ||
                (selectedTeammate !== undefined
                  ? selectedTeammate.id === priorBrief?.teammateId
                  : input.role === undefined ||
                    (priorBrief?.teammateId !== undefined
                      ? resolvedRoleId === priorBrief.teammateId
                      : normalizeDelegatedOwnerRole(input.role) ===
                        normalizeDelegatedOwnerRole(priorResumeRole))));
            const inheritedBrief = inheritsPriorBrief ? priorBrief : undefined;
            const usePriorBriefRecord =
              resumedPerformanceInspection || inheritedBrief !== undefined;
            const taskBrief: DelegatedTaskBrief = {
              configuredRoleBrief: usePriorBriefRecord
                ? inheritedBrief?.configuredRoleBrief
                : configuredRoleBrief,
              teammateId: usePriorBriefRecord ? inheritedBrief?.teammateId : resolvedTeammateId,
              resolvedSpecialistRole:
                resumedPerformanceInspection || performanceInspection
                  ? "performance-specialist"
                  : usePriorBriefRecord
                    ? inheritedBrief?.resolvedSpecialistRole
                    : resolvedSpecialistRole,
            };
            const inheritedReadOnlyRole =
              input.role === undefined &&
              (priorResumeRole === "inspector" || priorResumeRole === "planner")
                ? priorResumeRole
                : undefined;
            const candidateTargetReceiptId = yield* selectedCandidateReceiptId(
              store,
              effectiveChecklistItemId,
              effectiveOwnerRole,
            );
            const localLaunch = localTaskLaunch(
              {
                ...promptDelegateInput,
                teammateId: taskBrief.teammateId,
                role: resumedPerformanceInspection
                  ? "inspector"
                  : (inheritedReadOnlyRole ?? promptDelegateInput.role),
                resolvedSpecialistRole: taskBrief.resolvedSpecialistRole,
              },
              {
                preinjectedRootContext: boundedPreinjectedRootContext,
                handoffContext: boundedHandoffContext,
                roles: effectiveRoles,
                configuredRoleBrief: taskBrief.configuredRoleBrief,
                candidateTargetReceiptId,
              },
            );
            const evidence = handoff?.evidence;
            let effectiveReviewDiffFingerprint =
              !accepted &&
              isReviewAttachment &&
              evidence &&
              !resumeSource &&
              !reuseWorktreeFromTaskId &&
              !workspaceStrategy &&
              capturedRoot === evidence.dispatchRoot &&
              capturedBaseSha === evidence.dispatchBase &&
              reviewItemId === evidence.item.id &&
              effectiveHandoffTaskIds?.length === 1 &&
              effectiveHandoffTaskIds[0] === evidence.taskId &&
              boundedHandoffContext?.includes(evidence.diffCall) &&
              localLaunch.childMessage.includes(evidence.diffCall)
                ? evidence.fingerprint
                : undefined;
            if (effectiveReviewDiffFingerprint && evidence && Option.isSome(store)) {
              const checklist = yield* readDelegationChecklist(store.value);
              const current = checklist.items.find((item) => item.id === evidence.item.id);
              if (
                !current ||
                current.root !== evidence.item.root ||
                current.baseSha !== evidence.item.baseSha ||
                current.files?.length !== evidence.item.files?.length ||
                current.files?.some((file, index) => file !== evidence.item.files?.[index])
              ) {
                effectiveReviewDiffFingerprint = undefined;
              }
            }
            if (!accepted && checkRetry)
              yield* checkRetry(reviewItemId, effectiveReviewDiffFingerprint);
            const checkpointSharedRoot = accepted
              ? undefined
              : yield* resolveFreshPrimarySharedCheckpointRoot({
                  parentThread: parent.thread,
                  taskText: delegateInput.task,
                  isolation: delegateInput.isolation,
                  resumed: resumeFromTaskId !== undefined,
                  reusedWorktree: reuseWorktreeFromTaskId !== undefined,
                  hasWorktreeStrategy: workspaceStrategy !== undefined,
                  capturedRoot,
                });
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                if (!accepted) {
                  if (resumeFromTaskId !== undefined) {
                    resumedBySourceTaskId.set(resumeFromTaskId, {
                      taskId: plannedTaskId,
                      commandId,
                    });
                  }
                  yield* preparePreDispatchTeamRegistration(store, {
                    plannedTaskId,
                    plannedChildThreadId,
                    commandId,
                    claimToken: commandId,
                    checklistItemId: effectiveChecklistItemId,
                    ownerRole: effectiveOwnerRole,
                    isReviewAttachment,
                    fixForReviewTaskId,
                    ...(effectiveReviewDiffFingerprint === undefined
                      ? {}
                      : { reviewDiffFingerprint: effectiveReviewDiffFingerprint }),
                    recordToScratchpad: effectiveRecordToScratchpad,
                    handoffTaskIds: effectiveHandoffTaskIds,
                    resumedFromTaskId: resumeFromTaskId,
                    expectedPreviousClaimToken: priorClaimToken,
                    allowFailedReassign: resumeSource !== undefined,
                    root: capturedRoot,
                    ...(checkpointSharedRoot === undefined ? {} : { checkpointSharedRoot }),
                    baseSha: capturedBaseSha,
                    receiptGitBaseline,
                    receiptWorktree,
                  }).pipe(
                    Effect.onExitIf(Exit.isFailure, () =>
                      Effect.sync(() => {
                        if (resumeFromTaskId !== undefined) {
                          const tracked = resumedBySourceTaskId.get(resumeFromTaskId);
                          if (tracked?.commandId === commandId) {
                            resumedBySourceTaskId.delete(resumeFromTaskId);
                          }
                        }
                      }),
                    ),
                  );
                  yield* persistDelegatedTaskBrief(plannedTaskId, taskBrief).pipe(
                    Effect.onExitIf(Exit.isFailure, () =>
                      removeDelegatedTaskBrief(plannedTaskId).pipe(
                        Effect.ignore,
                        Effect.andThen(
                          rollbackUncommittedTeamRegistration(store, {
                            plannedTaskId,
                            commandId,
                            claimToken: commandId,
                            checklistItemId: effectiveChecklistItemId,
                            isReviewAttachment,
                            resumedFromTaskId: resumeFromTaskId,
                          }),
                        ),
                      ),
                    ),
                  );
                }
                if (!accepted) {
                  yield* provideSimSelectionStorage(
                    persistDelegatedSimSelection({
                      taskId: plannedTaskId,
                      childThreadId: plannedChildThreadId,
                      records: boundedSelectedSimMemory,
                    }),
                  );
                  recordThreadMarketplaceScope(plannedChildThreadId, {
                    subagent: true,
                    role: localLaunch.assignedRole,
                  });
                }
                // A new child's first run can start as soon as dispatch commits.
                const initialChildRunId = IdAllocator.derive.run({
                  threadId: plannedChildThreadId,
                  ordinal: 1,
                });
                const preinjectedLessons = rootContext?.preinjectedLessons;
                let plannedLessonSeedHandle: PreinjectedLessons | undefined;
                if (
                  !accepted &&
                  preinjectedLessons !== undefined &&
                  localLaunch.childMessage.includes(preinjectedLessons.block)
                ) {
                  plannedLessonSeedHandle = yield* provideSimSelectionStorage(
                    persistPendingPreinjectedLessonSeedHandle(
                      plannedChildThreadId,
                      initialChildRunId,
                      preinjectedLessons,
                    ),
                  );
                  if (plannedLessonSeedHandle === undefined) {
                    yield* provideSimSelectionStorage(
                      rememberPendingPreinjectedLessonSeed(
                        plannedChildThreadId,
                        initialChildRunId,
                        preinjectedLessons,
                      ),
                    );
                  }
                }
                // ThreadManagementService.dispatch is the chokepoint for this command
                // type's own enablement check, using the same command id and its
                // receipt-replay exemption, so no separate assert runs here.
                const dispatched = yield* threadManagement
                  .dispatch({
                    type: "delegated_task.request",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId,
                    parentThreadId: scope.thread.threadId,
                    parentRunId: parentRun.id,
                    parentNodeId,
                    task: req.task,
                    ...(delegateInput.title === undefined ? {} : { title: delegateInput.title }),
                    modelSelection: target.modelSelection,
                    runtimeMode,
                    interactionMode,
                    ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
                    // Async delegations wake the parent on every child terminal; wait
                    // delegations deliver through the blocking tool call until `awaitTask`
                    // gives up the wait (timeout, cancelled call) and upgrades the wake.
                    completionWake: delegateInput.mode === "wait" ? "settled_only" : "always",
                    ...(resumeFromTaskId === undefined
                      ? {}
                      : { resumedFromTaskId: resumeFromTaskId }),
                    ...(resolvedTokenBudget === undefined
                      ? {}
                      : { tokenBudget: resolvedTokenBudget }),
                  })
                  .pipe(
                    Effect.provideService(AuthenticatedDelegation, {
                      commandId,
                      threadId: scope.thread.threadId,
                      runId: parentRun.id,
                      providerInstanceId: scope.thread.providerInstanceId,
                      slot,
                      localLaunch,
                    }),
                    Effect.onExitIf(Exit.isFailure, () =>
                      Effect.gen(function* () {
                        if (accepted) return;
                        if ((yield* isCommittedCommand(commandId, plannedTaskId)) === false) {
                          if (plannedLessonSeedHandle !== undefined) {
                            yield* provideSimSelectionStorage(
                              consumePersistedPendingPreinjectedLessonSeed(
                                plannedChildThreadId,
                                initialChildRunId,
                                plannedLessonSeedHandle,
                              ),
                            );
                          } else if (preinjectedLessons !== undefined) {
                            yield* provideSimSelectionStorage(
                              consumePendingPreinjectedLessonSeed(
                                plannedChildThreadId,
                                initialChildRunId,
                                preinjectedLessons,
                              ),
                            );
                          }
                          clearThreadMarketplaceScope(plannedChildThreadId);
                          yield* removeDelegatedTaskBrief(plannedTaskId).pipe(Effect.ignore);
                          yield* provideSimSelectionStorage(
                            removeDelegatedSimSelection(plannedTaskId),
                          );
                          yield* rollbackUncommittedTeamRegistration(store, {
                            plannedTaskId,
                            commandId,
                            claimToken: commandId,
                            checklistItemId: effectiveChecklistItemId,
                            isReviewAttachment,
                            resumedFromTaskId: resumeFromTaskId,
                          });
                        }
                      }),
                    ),
                    Effect.mapError((error) =>
                      error._tag === "OrchestratorDispatchError" &&
                      error.staleReason === "team_changed"
                        ? failure("parent_not_active", error.message)
                        : error._tag === "ThreadManagementProviderInstanceDisabledError"
                          ? threadManagementFailure(error)
                          : failure(
                              "orchestration_error",
                              `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                            ),
                    ),
                  );
                const taskEvent = dispatched.storedEvents.find(
                  (stored) =>
                    stored.event.type === "subagent.updated" &&
                    stored.event.payload.origin === "app_owned",
                );
                if (taskEvent?.event.type !== "subagent.updated") {
                  return yield* failure(
                    "orchestration_error",
                    "Delegated task command did not produce a task projection.",
                  );
                }
                const taskId = taskEvent.event.payload.id;
                const childThreadId = taskEvent.event.payload.childThreadId;
                if (
                  !accepted &&
                  (taskId !== plannedTaskId || childThreadId !== plannedChildThreadId)
                ) {
                  if (childThreadId !== null) {
                    yield* provideSimSelectionStorage(
                      persistDelegatedSimSelection({
                        taskId,
                        childThreadId,
                        records: boundedSelectedSimMemory,
                      }),
                    );
                  }
                  if (childThreadId === null || taskId !== plannedTaskId) {
                    yield* provideSimSelectionStorage(removeDelegatedSimSelection(plannedTaskId));
                  }
                }
                const committedRole =
                  taskEvent.event.payload.assignedRole ?? localLaunch.assignedRole;
                if (!accepted && childThreadId !== plannedChildThreadId) {
                  clearThreadMarketplaceScope(plannedChildThreadId);
                }
                if (childThreadId !== null) {
                  recordThreadMarketplaceScope(childThreadId, {
                    subagent: true,
                    role: committedRole,
                  });
                }
                const committedSourceId = taskEvent.event.payload.resumedFromTaskId;
                const reservationOwner =
                  accepted &&
                  existingContext?.registrationState === "intent" &&
                  committedSourceId !== undefined
                    ? (yield* loadTasks(scope.thread.threadId, [committedSourceId])).find(
                        (task) => task.id === committedSourceId,
                      )?.childThreadId
                    : priorChildThreadId;
                yield* finalizePostDispatchTeamRegistration(store, {
                  accepted,
                  taskId,
                  childThreadId,
                  plannedChildThreadId,
                  commandId,
                  claimToken: commandId,
                  checklistItemId: effectiveChecklistItemId,
                  ownerRole: effectiveOwnerRole,
                  isReviewAttachment,
                  fixForReviewTaskId,
                  ...(effectiveReviewDiffFingerprint === undefined
                    ? {}
                    : { reviewDiffFingerprint: effectiveReviewDiffFingerprint }),
                  recordToScratchpad: effectiveRecordToScratchpad,
                  handoffTaskIds: effectiveHandoffTaskIds,
                  resumedFromTaskId: resumeFromTaskId,
                  priorChildThreadId: reservationOwner,
                  root: capturedRoot,
                  ...(checkpointSharedRoot === undefined ? {} : { checkpointSharedRoot }),
                  baseSha: capturedBaseSha,
                  receiptGitBaseline,
                  receiptWorktree,
                });
                const childRunEvent = dispatched.storedEvents.find(
                  ({ event }) => event.type === "run.created" && event.threadId === childThreadId,
                )?.event;
                if (childThreadId === null) {
                  if (plannedLessonSeedHandle !== undefined) {
                    yield* provideSimSelectionStorage(
                      consumePersistedPendingPreinjectedLessonSeed(
                        plannedChildThreadId,
                        initialChildRunId,
                        plannedLessonSeedHandle,
                      ),
                    );
                  } else if (!accepted && preinjectedLessons !== undefined) {
                    yield* provideSimSelectionStorage(
                      consumePendingPreinjectedLessonSeed(
                        plannedChildThreadId,
                        initialChildRunId,
                        preinjectedLessons,
                      ),
                    );
                  }
                } else if (
                  childRunEvent?.type === "run.created" &&
                  (childThreadId !== plannedChildThreadId ||
                    childRunEvent.payload.id !== initialChildRunId)
                ) {
                  const keys = {
                    fromThreadId: plannedChildThreadId,
                    fromRunId: initialChildRunId,
                    toThreadId: childThreadId,
                    toRunId: childRunEvent.payload.id,
                  };
                  if (accepted) {
                    yield* provideSimSelectionStorage(
                      rekeyPendingPreinjectedLessonSeed({ ...keys, mode: "replay" }),
                    );
                  } else if (
                    preinjectedLessons !== undefined &&
                    localLaunch.childMessage.includes(preinjectedLessons.block)
                  ) {
                    yield* provideSimSelectionStorage(
                      rekeyPendingPreinjectedLessonSeed({
                        ...keys,
                        mode: "fresh",
                        lessons: preinjectedLessons,
                        expectedFrom: plannedLessonSeedHandle,
                      }),
                    );
                  }
                }
                if (!accepted) {
                  const agentId = childThreadId ?? undefined;
                  yield* recordMcpToolTelemetry(scope.thread.threadId, "delegate_task", agentId);
                  yield* recordDelegationCommTelemetry(
                    scope.thread.threadId,
                    Buffer.byteLength(localLaunch.childMessage, "utf8"),
                    {
                      agentId,
                      contextInjectionBytes:
                        boundedPreinjectedRootContext !== undefined
                          ? Buffer.byteLength(boundedPreinjectedRootContext, "utf8")
                          : undefined,
                    },
                  );
                  if (resumeFromTaskId !== undefined) {
                    yield* recordRecoveryTelemetry(
                      scope.thread.threadId,
                      `resumed_from:${resumeFromTaskId}`,
                      agentId,
                    );
                  }
                }
                return { dispatched, taskId, childThreadId };
              }),
            );
          });
          const teamRegisteredDispatch = delegationRequestLock.withLock(
            commandId,
            Option.isSome(store)
              ? withTeamDelegatedTaskRegistration(store.value.scope, dispatchDelegatedTask)
              : dispatchDelegatedTask,
          );
          const registeredDispatch =
            resumeFromTaskId === undefined
              ? teamRegisteredDispatch
              : resumeAdmissionLock.withLock(
                  `${scope.thread.threadId}:${resumeFromTaskId}`,
                  teamRegisteredDispatch,
                );
          const admitted =
            delegateInput.role === "inspector" && !isRetryOfAcceptedDelegation
              ? yield* Effect.acquireUseRelease(
                  acquireLeafInspectorDispatchSlot(scope.thread.threadId),
                  (acquired) =>
                    acquired
                      ? registeredDispatch
                      : Effect.fail(
                          failure(
                            "invalid_request",
                            leafInspectorLimitMessage(maxActiveLeafInspectors),
                          ),
                        ),
                  (acquired) =>
                    acquired
                      ? releaseLeafInspectorDispatchSlot(scope.thread.threadId)
                      : Effect.void,
                )
              : yield* registeredDispatch;
          return {
            ...admitted,
            delegateInput,
          };
        },
      );
      const {
        dispatched: result,
        taskId,
        childThreadId,
        delegateInput,
      } = activeOwnedParentRun !== undefined && mayBeReviewDelegation
        ? yield* withReviewRetryAdmissionGuard(
            scope.thread.threadId,
            activeOwnedParentRun.id,
            reviewRetryInput,
            {
              isAccepted: () =>
                input.clientRequestId === undefined
                  ? Effect.succeed(false)
                  : requireCommitState(commandId, plannedRequestTaskId),
              extractTaskId: (admitted) => admitted.taskId,
            },
            admitLocalDelegation,
          )
        : yield* admitLocalDelegation(undefined);
      const childRunEvent = result.storedEvents.find(
        (stored) => stored.event.type === "run.created" && stored.event.threadId === childThreadId,
      );
      if (
        childThreadId !== null &&
        childRunEvent?.event.type === "run.created" &&
        childRunEvent.event.payload.workspacePreparation !== undefined
      ) {
        yield* threadLaunch
          .prepareRun({
            commandId,
            threadId: childThreadId,
            runId: childRunEvent.event.payload.id,
          })
          .pipe(
            Effect.onInterrupt(() =>
              releaseChildThreadReservations(scope.thread.threadId, childThreadId).pipe(
                Effect.asVoid,
              ),
            ),
          );
      }

      return yield* delegateInput.mode === "wait"
        ? awaitTask(scope, taskId, key, delegateInput.timeoutMs)
        : deliverDelegatedTask(scope, taskId);
    }),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (
      callerScope,
      taskId,
      includeFullTranscript = false,
    ) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      yield* recordMcpToolTelemetry(scope.thread.threadId, "task_status");
      const observation = yield* readTask(scope, taskId, {
        suppressDeliveredResult: !includeFullTranscript,
        controlTool: "task_status",
      });
      const { result, summaryRunId } = observation;
      const inlineCapBytes = callerInlineCapBytes({
        providerInstanceId: scope.thread.providerInstanceId,
        providers: yield* loadProviders,
      });
      const present = includeFullTranscript
        ? (summary: string | null) => summary
        : compactTaskStatusSummary;
      return yield* deliverTask(scope, observation, "task-status-acknowledge", () =>
        prepareTaskResult(
          {
            ...result,
            summary: present(result.summary),
            latestTerminalSummary:
              result.latestTerminalSummary === result.summary
                ? null
                : present(result.latestTerminalSummary),
          },
          summaryRunId,
          inlineCapBytes,
        ),
      );
    }),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      yield* recordMcpToolTelemetry(scope.thread.threadId, "task_cancel");
      const { result: current } = yield* readTask(scope, input.taskId, {
        controlTool: "task_cancel",
      });
      const childThreadId = current.childThreadId;
      const settleCancellation = Effect.gen(function* () {
        const context = yield* loadDelegatedTaskContext(scope.thread.threadId, input.taskId);
        if (context?.checklistItemId === undefined && context?.recordToScratchpad === undefined)
          return;
        const tasks = yield* loadTasks(scope.thread.threadId, [input.taskId]);
        const task = tasks.find((candidate) => candidate.id === input.taskId);
        if (task !== undefined) yield* settleProjectedTask(task);
      });
      if (childThreadId === null) {
        // The task runs in a linked environment: its thread there is stopped through the link.
        const subagents = yield* loadTasks(scope.thread.threadId, [input.taskId]);
        const remoteTask = subagents.find(
          (task) =>
            task.id === input.taskId &&
            task.origin === "app_owned" &&
            task.remoteChild !== undefined,
        );
        if (remoteTask === undefined) {
          return yield* failure(
            "task_not_found",
            `Delegated task ${input.taskId} does not belong to thread ${scope.thread.threadId}.`,
          );
        }
        const cancelled = yield* remoteDelegation.cancel(scope, remoteTask, input);
        yield* settleCancellation;
        return cancelled;
      }
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
      // Cancelling stops the child and every task under it, each a write to a
      // thread its user may have raised above the parent's modes since it was
      // delegated. All of them are checked before anything is stopped.
      const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<void, OrchestratorMcpFailure> {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null && shell.deletedAt === null) {
          yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
          yield* resolveInteractionMode(
            parentProjection.thread.interactionMode,
            shell.interactionMode,
          );
        }
        const childThreadIds = yield* threadManagement
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        for (const childThreadId of childThreadIds) {
          yield* assertStoppable(childThreadId);
        }
      });
      yield* assertStoppable(childThreadId);
      const parentTask = (yield* loadTasks(scope.thread.threadId, [input.taskId])).find(
        (task) => task.id === input.taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId: input.taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs"])
          .pipe(Effect.mapError(threadManagementFailure));
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (run.delegatedTaskId !== input.taskId && run.id !== current.childRunId)
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove that task's queued turn, including a previously held one.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [input.taskId] },
        );
        return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      const ensureReleaseReservations = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.ensuring(
            releaseChildThreadReservations(scope.thread.threadId, childThreadId).pipe(
              Effect.asVoid,
            ),
          ),
        );
      if (isTerminalTaskStatus(current.status)) {
        const terminalStatus = current.status;
        // The child can still run work for another turn, so it is stopped either way.
        return yield* ensureReleaseReservations(
          Effect.gen(function* () {
            yield* stopWithinLimit;
            const cancelled = yield* cancelOrphan;
            if (cancelled) yield* settleCancellation;
            yield* disposeCompletionDelivery;
            return {
              taskId: input.taskId,
              status: cancelled ? "cancelled" : terminalStatus,
            } satisfies OrchestratorMcpTaskCancelResult;
          }),
        );
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"]);
      const currentChildRun = child.runs.find((run) => run.id === current.childRunId);
      const hasInterruptibleChildRun =
        current.workState === "waiting_for_children" ||
        ThreadManagementService.latestActiveRun(child) !== undefined ||
        child.runs.some(
          (run) =>
            run.status === "queued" &&
            (run.delegatedTaskId === input.taskId || run.id === current.childRunId),
        );
      const pendingFailoverOrRestart = hasInterruptibleChildRun
        ? false
        : yield* Effect.suspend(() =>
            threadManagement.delegatedTaskResultPending(
              childThreadId,
              currentChildRun?.delegatedTaskId,
            ),
          ).pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (!hasInterruptibleChildRun && !pendingFailoverOrRestart) {
        if (yield* cancelOrphan) {
          yield* ensureReleaseReservations(settleCancellation);
          return { taskId: input.taskId, status: "cancelled" };
        }
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${input.taskId} has no interruptible child run.`,
        );
      }
      return yield* ensureReleaseReservations(
        Effect.gen(function* () {
          yield* stopWithinLimit;
          yield* settleCancellation;
          yield* disposeCompletionDelivery.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
                taskId: input.taskId,
                cause,
              }),
            ),
          );
          return {
            taskId: input.taskId,
            status: "cancel_requested" as const,
          };
        }),
      );
    }),
    createThreads: Effect.fn("OrchestratorMcpService.createThreads")(
      function* (callerScope, input) {
        const { scope, parent } = yield* loadThreadCaller(callerScope, "create_threads");
        const parentRun = ThreadManagementService.latestActiveRun(parent);
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Thread creation requires an active run owned by this MCP provider session.",
          );
        }
        const parentNodeId = parentRun.rootNodeId;
        const providers = yield* loadProviders;
        const key = yield* requestKey(input.clientRequestId);
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const commandId = stableCommandId({
                scope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              const threadId = stableThreadId({
                scope,
                requestKey: key,
                index,
              });
              const isRetryOfAcceptedCreation = yield* threadManagement.hasReceipt(commandId);
              const committedThread = isRetryOfAcceptedCreation
                ? yield* threadManagement
                    .getThreadShell(threadId)
                    .pipe(Effect.mapError(threadManagementFailure))
                : null;
              const target = yield* resolveTargetRechecking({
                parent,
                target:
                  committedThread === null
                    ? request.target
                    : {
                        ...request.target,
                        providerInstanceId: committedThread.modelSelection.instanceId,
                      },
                providers,
                skipProjectEnablementFilter: isRetryOfAcceptedCreation,
              });
              const runtimeMode = yield* resolveRuntimeMode(
                parent.thread.runtimeMode,
                request.runtimeMode,
                target,
              );
              const interactionMode = yield* resolveInteractionMode(
                parent.thread.interactionMode,
                request.interactionMode,
              );
              yield* assertTargetEnabledForProject(parent, commandId, target);
              const title = threadTitle({
                parentTitle: parent.thread.title,
                prompt: request.prompt,
                title: request.title,
                index,
              });
              const initialMessage =
                request.prompt === undefined
                  ? undefined
                  : {
                      senderThreadId: scope.thread.threadId,
                      messageId: stableMessageId({
                        scope,
                        requestKey: key,
                        index,
                      }),
                      text: request.prompt,
                      attachments: [],
                    };
              const created = yield* threadManagement
                .dispatch({
                  type: "thread.create",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  threadId,
                  projectId: parent.thread.projectId,
                  title,
                  modelSelection: target.modelSelection,
                  runtimeMode,
                  interactionMode,
                  branch: parent.thread.branch,
                  worktreePath: parent.thread.worktreePath,
                  ...(parent.thread.linkOrigin === undefined
                    ? {}
                    : { linkOrigin: parent.thread.linkOrigin }),
                  ...(initialMessage === undefined ? {} : { initialMessage }),
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to create thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              // A receipt can appear after target resolution; use the committed thread's selection.
              const resolvedModelSelection = (yield* threadManagement
                .getThreadRecords(threadId, [])
                .pipe(Effect.mapError(threadManagementFailure))).thread.modelSelection;
              // A replayed creation that carried no prompt has no run yet.
              if (
                initialMessage !== undefined &&
                !created.storedEvents.some(({ event }) => event.type === "run.created")
              ) {
                const currentParent = (yield* loadThreadRecords(scope.thread.threadId, [])).thread;
                const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
                yield* threadManagement
                  .dispatch({
                    ...initialMessage,
                    type: "message.dispatch",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: stableCommandId({
                      scope,
                      requestKey: key,
                      operation: "dispatch-thread",
                      index,
                    }),
                    threadId,
                    modelSelection: resolvedModelSelection,
                    dispatchMode: { type: "start_immediately" },
                  })
                  .pipe(
                    Effect.provideService(DispatchModeLimit, {
                      runtimeMode: currentParent.runtimeMode,
                      interactionMode: currentParent.interactionMode,
                      refused,
                    }),
                    Effect.mapError((error) =>
                      error._tag === "ThreadManagementProviderInstanceDisabledError"
                        ? threadManagementFailure(error)
                        : failure(
                            "orchestration_error",
                            `Unable to start thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                          ),
                    ),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? error
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's.`,
                              ),
                        ),
                      ),
                    ),
                  );
              }
              const projection = yield* loadThreadRecords(threadId, ["runs"]);
              const run = projection.runs.at(-1);
              yield* threadManagement
                .dispatch({
                  type: "thread.created.record",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "record-created-thread",
                    index,
                  }),
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  targetThreadId: threadId,
                  targetRunId: run?.id ?? null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to record thread ${index + 1} in the parent timeline: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              return {
                threadId,
                link: formatThreadLink(
                  { environmentId: scope.environmentId, threadId },
                  projection.thread.title,
                ),
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource: projection.thread.creationSource,
                providerInstanceId: resolvedModelSelection.instanceId,
                model: resolvedModelSelection.model,
              } satisfies OrchestratorMcpCreatedThread;
            }),
          { concurrency: 1 },
        );
        return { threads: created };
      },
    ),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId = input.allProjects
        ? null
        : yield* resolveProjectTarget(
            parent,
            input.projectId,
            "Pass projectId, or allProjects: true for every project. This MCP client is not running inside an Egress Code thread.",
          );
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      const projectThreads = yield* threadManagement
        .listProjectThreads({
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents !== false,
        })
        .pipe(Effect.mapError(listFailure));
      const nowMs = yield* Clock.currentTimeMillis;
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const titleContains = input.titleContains?.toLocaleLowerCase();
      const candidates = projectThreads
        .filter(
          (thread) =>
            input.settled === undefined || threadSettlement(thread).settled === input.settled,
        )
        .filter(
          (thread) =>
            titleContains === undefined || thread.title.toLocaleLowerCase().includes(titleContains),
        )
        // Only a snooze that ends later can hold, so the rest skip building a shell.
        .filter(
          (thread) =>
            input.snoozed !== true ||
            (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs),
        );
      // Shells are the costly part, so build them only for the threads the page needs.
      const shellsOf = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed([])
          : threadManagement
              .getShellSnapshot({ location: "active", threadIds: threads.map(({ id }) => id) })
              .pipe(
                Effect.map((snapshot) => {
                  const shellsById = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
                  return threads.flatMap(({ id }) => shellsById.get(id) ?? []);
                }),
                Effect.mapError(listFailure),
              );
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      let page: ReadonlyArray<OrchestrationV2ThreadShell>;
      let total: number;
      if (statuses === null && input.snoozed === undefined) {
        total = candidates.length;
        page = yield* shellsOf(candidates.slice(cursor, cursor + limit));
      } else {
        // Status and snooze state are derived from the shell.
        const filtered = (yield* shellsOf(candidates))
          .filter((thread) => statuses === null || statuses.has(listedThreadStatus(thread)))
          .filter(
            (thread) => input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed,
          );
        total = filtered.length;
        page = filtered.slice(cursor, cursor + limit);
      }
      const nextCursor = cursor + limit < total ? cursor + limit : null;
      return {
        projectId,
        currentThreadId: parent?.thread.id ?? null,
        threads: page.map((shell) => listItemFromShell(scope, shell, nowMs)),
        nextCursor,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
      const { parent, target, shell, runCount, restrictToCallerThread } = yield* loadReadableThread(
        scope,
        input.threadId,
        runLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const reportKey =
        scope.thread === undefined && input.resultRunId !== undefined
          ? new ReportKey({ threadId: input.threadId, runId: input.resultRunId })
          : undefined;
      if (reportKey !== undefined && !input.textOffset) {
        yield* Cache.invalidate(completedReports, reportKey);
      }
      const report =
        reportKey === undefined ? undefined : yield* Cache.get(completedReports, reportKey);
      // Client callers (the CLI, older linked environments) page forward from a cursorless read.
      const newestFirst =
        input.beforePosition !== undefined ||
        (input.afterPosition === undefined && scope.thread !== undefined);
      const rawTimeline =
        report !== undefined
          ? { totalItems: report.itemCount, items: [], hasMore: false, hasEarlier: false }
          : yield* threadManagement
              .getTimelinePage(input.threadId, {
                ...(input.afterPosition === undefined
                  ? {}
                  : { afterPosition: input.afterPosition }),
                ...(newestFirst
                  ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
                  : {}),
                limit,
                view,
                ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
              })
              .pipe(Effect.mapError(threadManagementFailure));
      if (
        restrictToCallerThread &&
        scope.thread !== undefined &&
        input.itemId !== undefined &&
        rawTimeline.items.some((row) => row.sourceThreadId !== scope.thread?.threadId)
      ) {
        return yield* failure("capability_denied", INDEPENDENT_REVIEWER_THREAD_READ_DENIED);
      }
      const timeline =
        restrictToCallerThread && scope.thread !== undefined
          ? {
              ...rawTimeline,
              items: rawTimeline.items.filter(
                (row) => row.sourceThreadId === scope.thread?.threadId,
              ),
            }
          : rawTimeline;
      const nowMs = yield* Clock.currentTimeMillis;
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        nowMs,
        report === undefined &&
          input.afterPosition === undefined &&
          input.beforePosition === undefined &&
          input.itemId === undefined,
      );
      let recentRuns = target.runs
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .slice(0, runLimit)
        .map((run) => threadRun(target, run, nowMs));
      if (report !== undefined) {
        const offset = input.textOffset ?? 0;
        const page = (chars: number) => {
          const end = textPageEnd(report.text, offset, chars);
          return {
            thread,
            recentRuns: recentRuns.slice(0, 1),
            runResult: {
              text: report.text.slice(offset, end),
              messageId: report.messageId,
              turnItemId: report.turnItemId,
              executedModel: report.executedModel,
              nextTextOffset: end < report.text.length ? end : null,
            },
            items: [],
            nextPosition: null,
            hasMore: false,
          };
        };
        const fits = (chars: number) => linkedReadBytes(page(chars)) <= LINKED_READ_PAYLOAD_BYTES;
        const chars = Math.min(maxChars, Math.max(1, report.text.length - offset));
        if (fits(chars)) return page(chars);
        const fittingChars = longestFitting(1, chars - 1, fits);
        if (fittingChars === 0)
          return yield* failure(
            "orchestration_error",
            "The linked report metadata exceeds the thread read budget.",
          );
        return page(fittingChars);
      }
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadManagementFailure),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const linked = scope.client?.linked === true;
      if (linked) {
        const fits = (count: number) =>
          linkedReadBytes({ thread, recentRuns: recentRuns.slice(0, count), items: [] }) <=
          LINKED_READ_PAYLOAD_BYTES / 2;
        if (!fits(recentRuns.length))
          recentRuns = recentRuns.slice(0, longestFitting(1, recentRuns.length, fits));
      }
      const { items, start } = timelineItemsWithinBudget(
        { thread, recentRuns, nextPosition: null, hasMore: false, earlierPosition: null },
        timeline.items.map((row) => ({
          row,
          maxChars,
          messagesByThreadId,
          ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
        })),
        newestFirst,
        linked,
      );
      const response = {
        thread,
        recentRuns,
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
      } satisfies OrchestratorMcpThreadReadResult;
      if (linked && linkedReadBytes(response) > LINKED_READ_PAYLOAD_BYTES) {
        return yield* failure(
          "orchestration_error",
          "The activity metadata exceeds the thread read budget.",
        );
      }
      if (!isThreadReadResult(response)) {
        return yield* failure("orchestration_error", "Unable to prepare a valid thread read page.");
      }
      const page = timeline.items.slice(start, start + items.length);
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === target.thread.id).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      if (parent !== undefined && scope.thread !== undefined && tasks.length > 0 && !readPastEnd) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
          const resultRunIds = resultRunId === undefined ? [] : [resultRunId];
          const resultRecords = yield* threadManagement
            .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: subagentResultTurnItemTypes,
              turnItemOrdinalTypes: subagentReportToolTypes,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            pageIncludesTerminalTaskResult({
              parentThreadId: parent.thread.id,
              items,
              task,
              target: { ...target, ...resultRecords },
            })
          ) {
            const caller = scope as McpThreadInvocationScope;
            const observation = yield* readTask(caller, task.id);
            yield* deliverTask(caller, observation, "thread-read-acknowledge", () =>
              Effect.succeed(response),
            );
          }
        }
      }
      return response;
    }),
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);

      const mode = input.mode ?? "auto";
      const key = yield* requestKey(input.clientRequestId);
      const messageId = stableOperationMessageId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const result = yield* threadManagement
        .sendToThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-send",
          }),
          threadId: input.threadId,
          ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
          // A linked environment's agent has no thread here; the link names it.
          ...(parent === undefined && scope.client?.senderThread !== undefined
            ? { linkedSender: scope.client.senderThread }
            : {}),
          messageId,
          text: input.message,
          attachments: [],
          mode,
          ...(input.freshContext ? { freshContext: true } : {}),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      return {
        threadId: input.threadId,
        link: threadLinkFor(scope, input.threadId, target.thread.title),
        messageId,
        runId: result.run.id,
        ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
        status: result.run.status,
        delivery: result.delivery,
      } satisfies OrchestratorMcpThreadSendResult;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      const acpWaitCapMs =
        scope.thread === undefined
          ? undefined
          : acpCallerWaitCapMs(yield* loadProviders, scope.thread.providerInstanceId);
      const result = yield* threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          timeoutMs: Math.min(
            maxWaitTimeoutMs,
            acpWaitCapMs ?? maxWaitTimeoutMs,
            Math.max(1, input.timeoutMs ?? ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS),
          ),
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const status = result.run === null ? "idle" : runOutcome(result.run);
      const taskId = result.run?.delegatedTaskId;
      const ownedTask =
        result.timedOut &&
        status !== "waiting" &&
        parent !== undefined &&
        taskId !== undefined &&
        (yield* loadTasks(parent.thread.id, [taskId])).some(
          (task) =>
            task.id === taskId &&
            task.origin === "app_owned" &&
            task.threadId === parent.thread.id &&
            task.childThreadId === input.threadId &&
            task.completionDelivery?.state !== "disposed",
        );
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"])
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      const wakesCaller =
        ownedTask && !childRequests.some((request) => request.status === "pending");
      return {
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status,
        timedOut: result.timedOut,
        ...(scope.thread === undefined &&
        input.untilDelegatedWorkSettled === true &&
        !result.timedOut
          ? { supportsRunResult: true as const }
          : {}),
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: { runId: result.resultRun.id, status: runOutcome(result.resultRun) },
            }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);
      const key = yield* requestKey(input.clientRequestId);
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const stopped = yield* threadManagement
          .dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            reason,
          })
          .pipe(Effect.catch(stopFailed));
        // A retry with the same clientRequestId repeats only the stops that failed.
        yield* threadManagement
          .stopDelegatedTasks({ threadId: input.threadId, commandId, reason })
          .pipe(Effect.catch(stopFailed));
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const result = yield* threadManagement
        .interruptThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-interrupt",
          }),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          reason: agentStopReason(input.reason),
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
> = Layer.effect(OrchestratorMcpService, make);
