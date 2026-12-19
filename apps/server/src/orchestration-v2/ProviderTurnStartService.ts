import { modelSelectionsEqual } from "@egresscode/shared/model";
import { projectComposerContextForProvider } from "@egresscode/shared/composerContextReferences";
import {
  type AdaptiveCapability,
  type AdaptiveExecutionDecision,
  CommandId,
  type CompletionReceiptSummary,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_AGENT_ROLES,
  DEFAULT_USAGE_SAVER_SETTINGS,
  type UsageSaverSettings,
  type ExecutionModeTransition,
  type ExecutionTelemetrySnapshot,
  latestProviderTurnForAttempt,
  normalizeAgentRoles,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RunAttemptRetryAttachmentPolicy,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadScratchpad,
  type OrchestrationV2ThreadScratchpadItem,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type ProviderDriverKind,
  ProviderInstanceId,
  type TaskSignalProfile,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  parseGoalCommand,
  RunId,
  RunAttemptId,
  NodeId,
  ThreadId,
} from "@egresscode/contracts";
import {
  constrainSoloExecutionDecision,
  evaluateAdaptiveExecution,
  evaluateInFlightTransition,
  extractTaskSignalProfile,
  HYSTERESIS_RISK_MARGIN,
  resolveAdaptiveContextByteBudget,
  resolveAdaptiveContextCeilingBytes,
  resolveSoloBaselineCapabilities,
  resolveSoloExecutionSettings,
  isSlashCommandPrompt,
  sanitizeRationaleSummary,
} from "@egresscode/provider-core/adaptiveRouter";
import {
  formatSessionCheckoutLine,
  SESSION_CHECKOUT_DEFAULT_MAX_BYTES,
  type AdaptiveInstructionOptions,
} from "@egresscode/provider-core/server/orchestrationInstructions";
import {
  hasAgentTeamLeadPreamble,
  initialAgentTeamRequest,
} from "@egresscode/shared/agentTeamSend";
import {
  delegatedRoleFromPrompt,
  normalizeDelegatedRole,
} from "@egresscode/shared/delegatedPrompt";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { normalizeProjectPathForComparison } from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { MAX_LINEAGE_DEPTH, utf8ByteLength } from "@egresscode/shared/scratchpad";
import { formatThreadLink } from "@egresscode/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { exactLessonRootPath } from "../mcp/projectLessonStorage.ts";
import type { SimMemoryInjectedRef } from "../persistence/SimMemoryRepository.ts";
import { readDelegatedSimSelection } from "../simMemory/delegatedSimSelectionStore.ts";
import { effectiveDelegatedTaskId } from "../simMemory/simRunOutcomeHelpers.ts";
import * as SimMemoryService from "../simMemory/SimMemoryService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  boundRunWorkspaceRoot,
  consumePersistedPendingPreinjectedLessonSeed,
  createDelegatedRootContextLoader,
  DELEGATED_ROOT_CONTEXT_MAX_BYTES,
  earliestWorkspacePreparedRun,
  inferSimMemoryDomain,
  loadPreinjectedRootContextWithSelection,
  type PreinjectedLessons,
  type PreinjectedRootContextSelection,
  readPendingPreinjectedLessonSeed,
  reconstructPreinjectedLessonsFromPrompt,
  resolveWorkspaceTargetRoot,
} from "../mcp/delegatedRootContext.ts";
import {
  delegatedRoleEvidence,
  findDelegatedRole,
  hasPreinjectedWorkspaceContextTag,
  HOST_ENVIRONMENT_GUIDANCE,
  isIndependentReviewerRole,
  isIndependentReviewerTask,
  isLeafInspectorPrompt,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_TEAM_GUIDANCE,
  reconcilePreinjectedStandingPreamble,
} from "../mcp/delegatedTaskModes.ts";
import {
  hasHostEnvironmentTag,
  HostEnvironmentProbe,
} from "../environment/HostEnvironmentProbe.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { acpCallerInlineCapBytes, callerInlineCapBytes } from "../mcp/acpCallers.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { isLessonRole } from "../mcp/toolkits/lesson/tools.ts";
import { resolveWorkspaceRunState, WorkspaceRunState } from "../mcp/WorkspaceRunState.ts";
import {
  buildLocalTaskStatusResult,
  capFullTranscriptTaskStatusResult,
  deriveLocalTaskProgress,
  deriveLocalTaskStatusState,
  isTerminalTaskStatus,
} from "../mcp/OrchestratorTaskService.ts";
import {
  findTeamDelegatedTaskContextByChildThread,
  hasSavedReceiptPatch,
  listTeamCompletionReceiptRecords,
  listTeamCompletionReceipts,
  queryScratchpadRelevant,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  readTeamScratchpad,
  recordAdaptiveStateToScratchpadStore,
  requiresWorktreeReceiptPatch,
  resolveTeamThreadIdFromLookup,
  type TeamDelegatedTaskContext,
  type TeamScratchpadScope,
  teamScratchpadScope,
  verifyTeamCompletionReceiptPatch,
} from "../teamScratchpadStore.ts";
import { settleProjectedTeamDelegatedTask } from "../teamTaskLifecycle.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterV2.ts";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  CHECKOUT_MISMATCH,
  hasPreparedCheckoutBinding,
  makePreparedCheckoutVerifier,
} from "./preparedCheckout.ts";
import { withTurnStartReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeRestoreMissingWorktree } from "../workspace/restoreMissingWorktree.ts";
import * as EventSink from "./EventSink.ts";
import * as ExecutionTelemetryMonitor from "./ExecutionTelemetryMonitor.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import {
  canRetrieveFullTaskReportViaTaskStatus,
  CODEX_MESSAGE_REFERENCE_MIN_BYTES,
  isCodexAgentMessageCandidate,
  projectCodexAgentMessageText,
} from "./codexMessageReferences.ts";
import {
  type DelegatedCompletionBannerTask,
  formatDelegatedCompletionBanner,
} from "./delegatedCompletionBanner.ts";
import { reactiveWakeInteractionMode } from "./reactiveWakePolicy.ts";
import {
  computePrivateRelativePrefixes,
  formatSelectiveAdaptiveTeamState,
  isSoloOrientationEligible,
  resolveBoundSoloWorkspaceRoot,
} from "./soloOrientationBrief.ts";
export { formatSelectiveAdaptiveTeamState };
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { canForkBusySourceNatively, isActiveRun } from "./CommandPolicy.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  attachmentTokenAllowance,
  estimateTextTokens,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
} from "@egresscode/provider-core/server/handoffBudget";
import { deliverContextHandoffs, withInlineContext } from "./ContextHandoffDelivery.ts";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { unsentManualContinuationSource } from "./manualContinuation.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  knownProviderFailureMessage,
  makeProviderFailure,
} from "@egresscode/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  restartCancelledBackgroundWorkNote,
} from "./RestartBackgroundNote.ts";
import { deliveredModelSwitchNote } from "./modelSwitch.ts";
import { resolveDelegationFallbackRole } from "./subagentUsageLimitFallback.ts";

export class ProviderTurnStartError extends Schema.TaggedError<ProviderTurnStartError>()(
  "ProviderTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    attemptId: Schema.optional(RunAttemptId),
    rootNodeId: Schema.optional(NodeId),
  },
) {}

/** Runs that ended without completing: their provider turn may still project as running. */
const NON_COMPLETING_TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export function abandonedProviderTurns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
) {
  const attemptsByRun = Map.groupBy(projection.attempts, (attempt) => attempt.runId);
  const abandonedRuns = new Map<string | null, OrchestrationV2Run>();
  for (const previous of projection.runs) {
    if (
      previous.ordinal >= run.ordinal ||
      previous.providerThreadId !== providerThreadId ||
      !NON_COMPLETING_TERMINAL_RUN_STATUSES.has(previous.status)
    ) {
      continue;
    }
    if (previous.activeAttemptId !== null) {
      abandonedRuns.set(previous.activeAttemptId, previous);
    }
    for (const attempt of attemptsByRun.get(previous.id) ?? []) {
      abandonedRuns.set(attempt.id, previous);
    }
  }
  return projection.providerTurns.flatMap((turn) => {
    const previous = abandonedRuns.get(turn.runAttemptId);
    return turn.providerThreadId === providerThreadId &&
      turn.status === "running" &&
      previous !== undefined
      ? [{ turn, run: previous }]
      : [];
  });
}

export const isProviderTurnStartError = Schema.is(ProviderTurnStartError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);

/**
 * Claude refuses these before it reads the prompt: replacing a process running background work,
 * launch arguments whose appended system prompt or settings cannot be read, or MCP registration
 * that never answers while the query opens. A query that ends before the turn attaches (such as a
 * rejected resume point) never received the prompt either.
 */
const PROMPT_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeMcpRegistrationTimeoutError",
] as const;

const refusedBeforePrompt = (error: unknown): boolean =>
  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (isProviderAdapterProtocolError(error) &&
    error.driver === CLAUDE_PROVIDER &&
    error.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));

/**
 * Whether a non-truncating provider's native session lost the conversation kept before `run`.
 * Rollback resets it: the newest accepted turn was rolled back (works without legacy-missing
 * native ids) or ran under another native id (rollback of runs the provider never accepted).
 */
const nativeSessionMissesKeptTurns = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "providerTurns" | "contextHandoffs"
  >,
  providerThread: OrchestrationV2ProviderThread,
  run: OrchestrationV2Run,
): boolean => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return false;
  const acceptedAttemptIds = new Set(
    projection.providerTurns
      .filter((turn) => !ProviderAdapter.isPromptUnsent(turn))
      .map((turn) => turn.runAttemptId),
  );
  const accepted = projection.attempts.filter((attempt) => acceptedAttemptIds.has(attempt.id));
  const runsById = new Map(projection.runs.map((source) => [source.id, source]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) =>
    runsById.get(attempt.runId)?.ordinal ?? 0;
  const newest = accepted
    .filter((attempt) => attempt.providerThreadId === providerThread.id)
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal)
    .at(-1);
  if (newest === undefined) return false;
  // Inherited fork history is kept even when every local run was rolled back.
  const keepsHistory =
    (projection.thread.forkedFrom?.type === "run" && projection.thread.lineage.sideChat !== true) ||
    accepted.some((attempt) => {
      const source = runsById.get(attempt.runId);
      return (
        source !== undefined && source.ordinal < run.ordinal && source.status !== "rolled_back"
      );
    });
  return (
    keepsHistory &&
    (runsById.get(newest.runId)?.status === "rolled_back" ||
      (newest.nativeThreadId !== undefined && newest.nativeThreadId !== nativeId)) &&
    !projection.contextHandoffs.some(
      (handoff) =>
        handoff.toProviderThreadId === providerThread.id &&
        handoff.delivery?.nativeThreadId === nativeId &&
        handoff.delivery.status !== "pending",
    )
  );
};

/**
 * A failover whose covered runs produced only one distinct user prompt and
 * terminal provider/rate-limit errors has no output worth summarizing. Replay
 * that single user prompt verbatim instead of wrapping it in a full_thread_summary.
 */
const zeroOutputReplayPrompt = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): { readonly itemId: OrchestrationV2TurnItem["id"]; readonly text: string } | undefined => {
  let selected:
    | { readonly itemId: OrchestrationV2TurnItem["id"]; readonly text: string }
    | undefined;
  for (const item of items) {
    if (item.type === "user_message") {
      if (selected !== undefined) {
        if (selected.itemId !== item.id) return undefined;
        continue;
      }
      selected = { itemId: item.id, text: item.text };
      continue;
    }
    if (item.type !== "error") return undefined;
  }
  return selected;
};

const extractServerTeamRosterPrefix = (
  message: Pick<OrchestrationV2ConversationMessage, "text" | "teamRequestText"> | undefined,
): string | undefined => {
  if (message?.teamRequestText === undefined) return undefined;
  const suffix = `\n\n${message.teamRequestText}`;
  if (!message.text.endsWith(suffix)) return undefined;
  const prefix = message.text.slice(0, message.text.length - suffix.length);
  return prefix.length > 0 ? prefix : undefined;
};

const resolveRootOutboundMessageText = (input: {
  readonly message: Pick<
    OrchestrationV2ConversationMessage,
    "text" | "teamRequestText" | "teamSlot"
  >;
  readonly authorizedTeamSlot: string | null;
  readonly acceptedSteerRosterPrefix?: string | undefined;
}): string => {
  const { message, authorizedTeamSlot, acceptedSteerRosterPrefix } = input;
  const originalText = message.teamRequestText ?? message.text;
  if (message.teamRequestText !== undefined) {
    if (authorizedTeamSlot !== null && message.teamSlot === authorizedTeamSlot) {
      return message.text;
    }
    if (
      authorizedTeamSlot !== null &&
      acceptedSteerRosterPrefix !== undefined &&
      !isSlashCommandPrompt(originalText)
    ) {
      return `${acceptedSteerRosterPrefix}\n\n${originalText}`;
    }
    return originalText;
  }
  if (
    authorizedTeamSlot !== null &&
    acceptedSteerRosterPrefix !== undefined &&
    !isSlashCommandPrompt(message.text)
  ) {
    return `${acceptedSteerRosterPrefix}\n\n${message.text}`;
  }
  return message.text;
};

/** Missing execution records cannot be repaired by retrying a start. */
export class ProviderTurnStartRunStateMissingError extends Schema.TaggedError<ProviderTurnStartRunStateMissingError>()(
  "ProviderTurnStartRunStateMissingError",
  {
    runId: RunId,
  },
) {}

export const isProviderTurnStartRunStateMissingError = Schema.is(
  ProviderTurnStartRunStateMissingError,
);

const RESUME_PROMPT = "Continue where you left off.";

const START_GAVE_UP_MESSAGE =
  "Egress Code could not start this turn. Send the message again; if it keeps failing, check the server logs.";

const startFailureMessage = (error: Error): string => {
  const nestedCause = "cause" in error ? error.cause : undefined;
  return (
    knownProviderFailureMessage(error) ??
    (nestedCause instanceof Error
      ? nestedCause.message
      : typeof nestedCause === "string"
        ? nestedCause
        : error.message)
  );
};

export interface ProviderTurnStartServiceV2Shape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
  }) => Effect.Effect<void, ProviderTurnStartError>;
  readonly failStartingRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
  }) => Effect.Effect<void, ProviderTurnStartError | ProviderTurnStartRunStateMissingError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("ec/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

function delegatedInstructionOptions(
  role: string | undefined,
): AdaptiveInstructionOptions | undefined {
  const delegatedRole = normalizeDelegatedRole(role?.trim().toLowerCase());
  if (!delegatedRole) return undefined;
  return {
    delegatedRole,
    ...(isIndependentReviewerRole(delegatedRole) ? { isIndependentReviewer: true } : {}),
  };
}

export { isSlashCommandPrompt };

type CodexTaskStatusChildControls = Parameters<
  typeof buildLocalTaskStatusResult
>[0]["childControls"];
type CodexTaskStatusEnvironmentId = Parameters<
  typeof buildLocalTaskStatusResult
>[0]["environmentId"];
export type StoredTeamCompletionReceiptRecord = Effect.Success<
  ReturnType<typeof listTeamCompletionReceiptRecords>
>[number];

function isDelegatedCompletionReceiptValidForTask(input: {
  readonly receipt: CompletionReceiptSummary | undefined;
  readonly task: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">;
  readonly taskContext: TeamDelegatedTaskContext | undefined;
  readonly taskContextReadFailed: boolean;
}): boolean {
  const expectedChildThreadId =
    input.task.childThreadId ?? input.task.remoteChild?.threadId ?? null;
  const expectedChecklistItemId = input.taskContext?.checklistItemId?.trim() || undefined;
  const receiptChecklistItemId = input.receipt?.checklistItemId?.trim() || undefined;
  const receiptChildMismatch =
    input.receipt !== undefined &&
    (input.receipt.childThreadId !== expectedChildThreadId ||
      (input.taskContext !== undefined &&
        input.taskContext.childThreadId !== null &&
        input.taskContext.childThreadId !== expectedChildThreadId));
  const receiptChecklistMismatch =
    input.receipt !== undefined &&
    (input.taskContext !== undefined
      ? receiptChecklistItemId !== expectedChecklistItemId
      : receiptChecklistItemId !== undefined);
  return (
    input.receipt !== undefined &&
    !input.taskContextReadFailed &&
    !receiptChildMismatch &&
    !receiptChecklistMismatch
  );
}

/**
 * Matches OrchestratorTaskService.finalizeTerminalTaskReceipt's persisted-record reuse gate so
 * Codex references are emitted only when task_status cannot generate or mutate a receipt on read.
 */
function selectStableTaskStatusReceiptRecord(input: {
  readonly task: Pick<OrchestrationV2Subagent, "id" | "childThreadId" | "remoteChild">;
  readonly status: ReturnType<typeof deriveLocalTaskStatusState>["status"];
  readonly terminalRunId: RunId | undefined;
  readonly receiptRecords: ReadonlyArray<StoredTeamCompletionReceiptRecord> | undefined;
  readonly taskContext: TeamDelegatedTaskContext | undefined;
  readonly taskContextReadFailed: boolean;
}): StoredTeamCompletionReceiptRecord | undefined {
  if (input.receiptRecords === undefined || input.taskContextReadFailed) return undefined;
  const releaseKey = `${input.task.id}:${input.terminalRunId ?? "none"}:${input.status}`;
  const record = input.receiptRecords.find(
    ({ receipt, terminalKey, sealed }) =>
      receipt.taskId === input.task.id && (sealed === true || terminalKey === releaseKey),
  );
  if (record === undefined) return undefined;
  if (!hasSavedReceiptPatch(record) && requiresWorktreeReceiptPatch(input.taskContext)) {
    return undefined;
  }
  if (
    !isDelegatedCompletionReceiptValidForTask({
      receipt: record.receipt,
      task: input.task,
      taskContext: input.taskContext,
      taskContextReadFailed: input.taskContextReadFailed,
    })
  ) {
    return undefined;
  }
  return record;
}

export const evaluateCodexTaskStatusReference = Effect.fn(
  "ProviderTurnStartService.evaluateCodexTaskStatusReference",
)(function* (input: {
  readonly driver: string;
  readonly parentThreadId: ThreadId;
  readonly environmentId: CodexTaskStatusEnvironmentId;
  readonly task: OrchestrationV2Subagent;
  readonly childControls: CodexTaskStatusChildControls;
  readonly taskContext: TeamDelegatedTaskContext | undefined;
  readonly taskContextReadFailed: boolean;
  readonly receiptRecords: ReadonlyArray<StoredTeamCompletionReceiptRecord> | undefined;
  readonly receiptRecordsReadFailed: boolean;
  readonly verifyReceiptPatch: (
    record: StoredTeamCompletionReceiptRecord,
  ) => Effect.Effect<boolean>;
  readonly resolveResultPending: (
    childThreadId: ThreadId,
    delegatedTaskId: NodeId | undefined,
  ) => Effect.Effect<boolean | undefined>;
  readonly inlineCapBytes: number;
  readonly nowMs: number;
}): Effect.fn.Return<{
  readonly taskStatusRetrievable: boolean;
  readonly taskStatusResult: DelegatedCompletionBannerTask["taskStatusResult"];
  readonly stableReceipt: CompletionReceiptSummary | undefined;
}> {
  const unavailable = {
    taskStatusRetrievable: false,
    taskStatusResult: undefined,
    stableReceipt: undefined,
  } as const;
  const summary = input.task.result ?? "";
  if (
    input.driver !== "codex" ||
    input.receiptRecordsReadFailed ||
    input.taskContextReadFailed ||
    input.environmentId === null ||
    input.task.remoteChild !== undefined ||
    input.task.childThreadId === null ||
    input.task.result === null ||
    utf8ByteLength(summary) <= CODEX_MESSAGE_REFERENCE_MIN_BYTES
  ) {
    return unavailable;
  }
  const terminalRuns = input.childControls.runs.filter(
    (run) =>
      run.status !== "rolled_back" && ThreadManagementService.isTerminalRunStatus(run.status),
  );
  if (terminalRuns.length > 1) return unavailable;
  const localProgress = deriveLocalTaskProgress(input.task, input.childControls);
  const resultPending = localProgress.needsResultPending
    ? yield* input.resolveResultPending(
        input.task.childThreadId,
        localProgress.childRun?.delegatedTaskId,
      )
    : false;
  if (resultPending === undefined) return unavailable;
  const localState = deriveLocalTaskStatusState({
    parentThreadId: input.parentThreadId,
    task: input.task,
    childControls: input.childControls,
    progress: localProgress,
    resultPending,
  });
  if (
    localState.terminalRun !== undefined &&
    localState.terminalRun.id !== localState.derivedResultRunId
  ) {
    return unavailable;
  }
  if (!isTerminalTaskStatus(localState.status)) return unavailable;
  const terminalRunId =
    input.task.cancelledRunId ?? localState.terminalRun?.id ?? localProgress.childRun?.id;
  const stableRecord = selectStableTaskStatusReceiptRecord({
    task: input.task,
    status: localState.status,
    terminalRunId,
    receiptRecords: input.receiptRecords,
    taskContext: input.taskContext,
    taskContextReadFailed: input.taskContextReadFailed,
  });
  if (stableRecord === undefined) return unavailable;
  if (stableRecord.patchFile !== undefined) {
    const patchVerified = yield* input.verifyReceiptPatch(stableRecord);
    if (!patchVerified) return unavailable;
  }
  const stableReceipt = stableRecord.receipt;
  const built = buildLocalTaskStatusResult({
    environmentId: input.environmentId,
    task: { ...input.task, childThreadId: input.task.childThreadId },
    childControls: input.childControls,
    state: localState,
    alreadyDelivered: false,
    derivedResult: input.task.result,
    latestTerminalSummary: input.task.result,
    taskContext: input.taskContext,
    receipt: stableReceipt,
    receiptError: undefined,
    nowMs: input.nowMs,
  });
  const taskStatusResult = capFullTranscriptTaskStatusResult(
    built.result,
    built.summaryRunId,
    input.inlineCapBytes,
  );
  const taskStatusRetrievable = canRetrieveFullTaskReportViaTaskStatus({
    driver: input.driver,
    taskId: input.task.id,
    summary,
    inlineCapBytes: input.inlineCapBytes,
    taskStatusResult,
  });
  return { taskStatusRetrievable, taskStatusResult, stableReceipt };
});

export function adaptiveInstructionOptionsFromDecision(
  decision: AdaptiveExecutionDecision,
  delegatedRole?: string,
): AdaptiveInstructionOptions {
  return {
    resolvedExecutionMode: decision.resolvedMode,
    activatedCapabilities: [...decision.activatedCapabilities],
    ...(decision.recommendedRoles !== undefined && decision.recommendedRoles.length > 0
      ? { recommendedRoles: [...decision.recommendedRoles] }
      : {}),
    ...delegatedInstructionOptions(delegatedRole),
  };
}

function formatAdaptiveModeTransitionNote(
  transition: ExecutionModeTransition,
  nextDecision: AdaptiveExecutionDecision,
  maxBytes?: number,
): string | undefined {
  const safeRationale = sanitizeRationaleSummary(transition.rationaleSummary);
  const caps = nextDecision.activatedCapabilities.join(",");
  const rolesAttr =
    nextDecision.recommendedRoles !== undefined && nextDecision.recommendedRoles.length > 0
      ? ` roles="${nextDecision.recommendedRoles.join(",")}"`
      : "";
  const openTag = `<adaptive_mode_transition from="${transition.fromMode}" to="${transition.toMode}" direction="${transition.direction}" capabilities="${caps}"${rolesAttr}>\n`;
  const closeTag = "\n</adaptive_mode_transition>";
  const full = `${openTag}${safeRationale}${closeTag}`;
  if (maxBytes === undefined || utf8ByteLength(full) <= maxBytes) {
    return full;
  }
  const rationaleBudget = maxBytes - (utf8ByteLength(openTag) + utf8ByteLength(closeTag));
  if (rationaleBudget <= 0) {
    return undefined;
  }
  let truncated = "";
  for (const char of safeRationale) {
    if (utf8ByteLength(`${truncated}${char}`) > rationaleBudget) break;
    truncated += char;
  }
  const trimmed = truncated.trim();
  return trimmed.length > 0 ? `${openTag}${trimmed}${closeTag}` : undefined;
}

const RISK_LEVEL_RANK = { low: 0, medium: 1, high: 2, critical: 3 } as const;
const COMPLEXITY_TIER_RANK = {
  trivial: 0,
  simple: 1,
  moderate: 2,
  complex: 3,
  multi_workstream: 4,
} as const;

function mergeFollowUpSignals(
  base: TaskSignalProfile | undefined,
  followUp: TaskSignalProfile,
): TaskSignalProfile {
  if (base === undefined) return followUp;
  const riskLevel =
    base.riskLevel === undefined
      ? followUp.riskLevel
      : followUp.riskLevel === undefined
        ? base.riskLevel
        : RISK_LEVEL_RANK[followUp.riskLevel] >= RISK_LEVEL_RANK[base.riskLevel]
          ? followUp.riskLevel
          : base.riskLevel;
  const complexityTier =
    base.complexityTier === undefined
      ? followUp.complexityTier
      : followUp.complexityTier === undefined
        ? base.complexityTier
        : COMPLEXITY_TIER_RANK[followUp.complexityTier] >= COMPLEXITY_TIER_RANK[base.complexityTier]
          ? followUp.complexityTier
          : base.complexityTier;
  const detectedDomains = Array.from(
    new Set([...(base.detectedDomains ?? []), ...(followUp.detectedDomains ?? [])]),
  );
  return {
    ...(complexityTier !== undefined ? { complexityTier } : {}),
    complexityScore: Math.max(base.complexityScore, followUp.complexityScore),
    uncertaintyScore: Math.max(base.uncertaintyScore, followUp.uncertaintyScore),
    ...(riskLevel !== undefined ? { riskLevel } : {}),
    riskScore: Math.max(base.riskScore, followUp.riskScore),
    estimatedFileCount: Math.max(base.estimatedFileCount, followUp.estimatedFileCount),
    estimatedStepCount: Math.max(base.estimatedStepCount, followUp.estimatedStepCount),
    workspaceRootCount: Math.max(base.workspaceRootCount, followUp.workspaceRootCount),
    parallelizableWorkstreams: Math.max(
      base.parallelizableWorkstreams,
      followUp.parallelizableWorkstreams,
    ),
    requiresCrossSurfaceParity:
      base.requiresCrossSurfaceParity || followUp.requiresCrossSurfaceParity,
    requiresIndependentVerification:
      base.requiresIndependentVerification || followUp.requiresIndependentVerification,
    hasSecuritySensitiveScope: base.hasSecuritySensitiveScope || followUp.hasSecuritySensitiveScope,
    hasExistingScratchpadState:
      base.hasExistingScratchpadState || followUp.hasExistingScratchpadState,
    hasExistingChecklistState: base.hasExistingChecklistState || followUp.hasExistingChecklistState,
    ...(detectedDomains.length > 0 ? { detectedDomains } : {}),
    promptCharCount: Math.max(base.promptCharCount, followUp.promptCharCount),
  };
}

function mergeTelemetrySnapshots(
  live: ExecutionTelemetrySnapshot,
  persisted: ExecutionTelemetrySnapshot | undefined,
): ExecutionTelemetrySnapshot {
  if (persisted === undefined) return live;
  return {
    inputTokens: Math.max(live.inputTokens, persisted.inputTokens),
    cachedInputTokens: Math.max(live.cachedInputTokens, persisted.cachedInputTokens),
    outputTokens: Math.max(live.outputTokens, persisted.outputTokens),
    reasoningTokens: Math.max(live.reasoningTokens, persisted.reasoningTokens),
    directTokens: Math.max(live.directTokens, persisted.directTokens),
    coordinationOverheadTokens: Math.max(
      live.coordinationOverheadTokens,
      persisted.coordinationOverheadTokens,
    ),
    estimatedCostUsd: Math.max(live.estimatedCostUsd, persisted.estimatedCostUsd),
    contextInjectionBytes: Math.max(live.contextInjectionBytes, persisted.contextInjectionBytes),
    mcpToolCallCount: Math.max(live.mcpToolCallCount, persisted.mcpToolCallCount),
    agentCommunicationBytes: Math.max(
      live.agentCommunicationBytes,
      persisted.agentCommunicationBytes,
    ),
    repeatedFileReadCount: Math.max(live.repeatedFileReadCount, persisted.repeatedFileReadCount),
    deduplicatedReadCount: Math.max(live.deduplicatedReadCount, persisted.deduplicatedReadCount),
    durationMs: Math.max(live.durationMs, persisted.durationMs),
    verificationPassCount: Math.max(live.verificationPassCount, persisted.verificationPassCount),
    verificationFailCount: Math.max(live.verificationFailCount, persisted.verificationFailCount),
    recoveryCount: Math.max(live.recoveryCount, persisted.recoveryCount),
  };
}

function mergeTelemetrySnapshotsWithDeltas(
  live: ExecutionTelemetrySnapshot,
  persisted: ExecutionTelemetrySnapshot | undefined,
  deltas?: {
    readonly repeatedFileReadCount: number;
    readonly verificationFailCount: number;
  },
): ExecutionTelemetrySnapshot {
  if (persisted === undefined) return live;
  const merged = mergeTelemetrySnapshots(live, persisted);
  if (deltas === undefined) return merged;
  return {
    ...merged,
    repeatedFileReadCount: Math.max(
      live.repeatedFileReadCount,
      persisted.repeatedFileReadCount + Math.max(0, deltas.repeatedFileReadCount),
    ),
    verificationFailCount: Math.max(
      live.verificationFailCount,
      persisted.verificationFailCount + Math.max(0, deltas.verificationFailCount),
    ),
  };
}

interface PendingAdaptiveCommit {
  readonly scopeKey: string;
  readonly teamThreadId: ThreadId;
  readonly decision: AdaptiveExecutionDecision;
  readonly lastTransitionTurnCount: number;
  readonly consecutiveCalmTurns: number;
  readonly rawTelemetry: ExecutionTelemetrySnapshot;
  readonly counterObservation: ExecutionTelemetryMonitor.AdaptiveCounterObservation;
  readonly existingPersistedTelemetry: ExecutionTelemetrySnapshot | undefined;
  readonly modeTransition?: ExecutionModeTransition | undefined;
  readonly startTelemetryScope: boolean;
  readonly persistScratchpad: boolean;
  readonly hasPersistableState?: boolean;
  readonly initialContextInjectionBytes: number;
  readonly usageSaverSettings: typeof DEFAULT_USAGE_SAVER_SETTINGS;
  readonly telemetryMonitor: ExecutionTelemetryMonitor.ExecutionTelemetryMonitor["Service"];
}

function unescapeXmlEntities(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function extractXmlAttribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  const raw = match?.[1] ?? match?.[2];
  return raw === undefined ? undefined : unescapeXmlEntities(raw);
}

function sameCapabilityList(
  left: ReadonlyArray<AdaptiveCapability>,
  right: ReadonlyArray<AdaptiveCapability>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const PREINJECTED_TEAM_STATE_GUIDANCE_LINES = new Set<string>([
  ...Object.values(PREINJECTED_TEAM_GUIDANCE),
  "Team state is included below. Read ec_checklist or ec_scratchpad again when you need updated or omitted entries.",
]);

const XML_ATTRIBUTE_LIST_RE = /^(?:[A-Za-z_][A-Za-z0-9_.:-]*=(?:"[^"<>]*"|'[^'<>]*')(?:\s+|$))*$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const STANDALONE_SELF_CLOSING_RE =
  /^<(preinjected_workspace_context|preinjected_team_state)(?:\s([^<>]*?))?\s*\/>$/;
const STANDALONE_PAIRED_SINGLE_LINE_RE =
  /^<(host_environment|preinjected_workspace_context|preinjected_team_state)(?:\s([^<>]*))?(?<!\/)>(.*)<\/(host_environment|preinjected_workspace_context|preinjected_team_state)>$/;
const STANDALONE_PAIRED_OPEN_RE =
  /^<(host_environment|preinjected_workspace_context|preinjected_team_state)(?:\s([^<>]*))?(?<!\/)>$/;

type PreinjectedSummaryBlockKind =
  | "host_environment"
  | "preinjected_workspace_context"
  | "preinjected_team_state";

interface SummaryLine {
  readonly text: string;
  readonly eol: string;
}

interface MarkdownFence {
  readonly char: "`" | "~";
  readonly length: number;
}

function splitSummaryLines(value: string): ReadonlyArray<SummaryLine> {
  const lines: Array<SummaryLine> = [];
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === "\r" && value[index + 1] === "\n") {
      lines.push({ text: value.slice(start, index), eol: "\r\n" });
      index += 1;
      start = index + 1;
    } else if (ch === "\n") {
      lines.push({ text: value.slice(start, index), eol: "\n" });
      start = index + 1;
    }
  }
  if (start < value.length) {
    lines.push({ text: value.slice(start), eol: "" });
  }
  return lines;
}

function parseFenceOpen(line: string): MarkdownFence | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (match === null) return null;
  const marker = match[1]!;
  const info = match[2]!;
  const char = marker[0] as "`" | "~";
  // Backtick info strings containing backticks are inline code spans, not fences.
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: MarkdownFence): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (match === null) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function hasClosingFenceAfter(
  lines: ReadonlyArray<SummaryLine>,
  startIndex: number,
  fence: MarkdownFence,
): boolean {
  for (let index = startIndex; index < lines.length; index += 1) {
    if (isFenceClose(lines[index]!.text, fence)) return true;
  }
  return false;
}

function isValidXmlAttributeList(attrs: string): boolean {
  const trimmed = attrs.trim();
  return trimmed.length === 0 || XML_ATTRIBUTE_LIST_RE.test(trimmed);
}

function findStandaloneClosingLine(
  lines: ReadonlyArray<SummaryLine>,
  openIndex: number,
  kind: PreinjectedSummaryBlockKind,
): number | null {
  const closeLine = `</${kind}>`;
  let innerFence: MarkdownFence | null = null;
  for (let index = openIndex + 1; index < lines.length; index += 1) {
    const text = lines[index]!.text;
    if (innerFence !== null) {
      if (isFenceClose(text, innerFence)) {
        innerFence = null;
        continue;
      }
      // Truncated workspace docs can leave a fence unclosed before the real closing tag.
      if (text === closeLine && !hasClosingFenceAfter(lines, index + 1, innerFence)) {
        return index;
      }
      continue;
    }
    const openedFence = parseFenceOpen(text);
    if (openedFence !== null) {
      innerFence = openedFence;
      continue;
    }
    if (text === closeLine) {
      return index;
    }
    const nestedOpen = STANDALONE_PAIRED_OPEN_RE.exec(text);
    if (
      nestedOpen !== null &&
      nestedOpen[1] === kind &&
      isValidXmlAttributeList(nestedOpen[2] ?? "")
    ) {
      return null;
    }
  }
  return null;
}

function isGuidanceLineForBlock(kind: PreinjectedSummaryBlockKind, text: string): boolean {
  switch (kind) {
    case "host_environment":
      return text === HOST_ENVIRONMENT_GUIDANCE;
    case "preinjected_workspace_context":
      return text === PREINJECTED_ROOT_CONTEXT_GUIDANCE;
    case "preinjected_team_state":
      return PREINJECTED_TEAM_STATE_GUIDANCE_LINES.has(text);
  }
}

function hasPreinjectedTeamStateTag(value: string): boolean {
  return /^<preinjected_team_state(?:\s|>|\/>)/m.test(value);
}

function reconcileLegacyHandoffSummary(input: {
  readonly summaryText: string;
  readonly hasFreshHostEnvironment: boolean;
  readonly hasFreshWorkspaceContext: boolean;
  readonly hasFreshTeamState: boolean;
  readonly boundWorkspaceRoot: string | undefined;
  readonly adaptiveInstructionOptions: AdaptiveInstructionOptions | undefined;
  readonly isSoloWorkspaceRoute: boolean;
}): string {
  if (input.summaryText.length === 0) return "";
  if (
    !input.summaryText.includes("<host_environment") &&
    !input.summaryText.includes("<preinjected_workspace_context") &&
    !input.summaryText.includes("<preinjected_team_state")
  ) {
    return input.summaryText;
  }

  const expectedRoot =
    input.boundWorkspaceRoot === undefined
      ? undefined
      : normalizeProjectPathForComparison(input.boundWorkspaceRoot);
  const resolvedMode = input.adaptiveInstructionOptions?.resolvedExecutionMode;
  const activatedCapabilities = input.adaptiveInstructionOptions?.activatedCapabilities;
  const allowedCapabilities =
    activatedCapabilities === undefined
      ? undefined
      : new Set<AdaptiveCapability>(activatedCapabilities);

  const shouldRemoveBlock = (
    kind: PreinjectedSummaryBlockKind,
    attrs: string,
    body: string | undefined,
  ): boolean => {
    if (kind === "host_environment") {
      return input.hasFreshHostEnvironment;
    }
    if (kind === "preinjected_workspace_context") {
      if (input.hasFreshWorkspaceContext || input.isSoloWorkspaceRoute) {
        return true;
      }
      if (expectedRoot !== undefined) {
        const inlineRoot = extractXmlAttribute(attrs, "root");
        if (
          inlineRoot !== undefined &&
          normalizeProjectPathForComparison(inlineRoot) !== expectedRoot
        ) {
          return true;
        }
      }
      return false;
    }
    if (input.hasFreshTeamState || input.isSoloWorkspaceRoute) return true;
    if (resolvedMode === "native") return true;
    const inlineMode = extractXmlAttribute(attrs, "mode");
    if (inlineMode !== undefined && resolvedMode !== undefined && inlineMode !== resolvedMode) {
      return true;
    }
    const rawCaps = extractXmlAttribute(attrs, "capabilities");
    if (allowedCapabilities !== undefined) {
      if (rawCaps !== undefined) {
        const inlineCaps = rawCaps
          .split(",")
          .map((cap) => cap.trim())
          .filter(Boolean);
        if (inlineCaps.some((cap) => !allowedCapabilities.has(cap as AdaptiveCapability))) {
          return true;
        }
        if (inlineCaps.length === 0 && allowedCapabilities.size === 0) {
          return true;
        }
      } else if (allowedCapabilities.size === 0) {
        return true;
      }
      if (
        extractXmlAttribute(attrs, "checklist") !== undefined &&
        !allowedCapabilities.has("checklist")
      ) {
        return true;
      }
      if (
        extractXmlAttribute(attrs, "scratchpad") !== undefined &&
        !allowedCapabilities.has("scratchpad")
      ) {
        return true;
      }
      const content = body ?? "";
      if (
        (/(?:^|\n)Checklist:(?:\n|\s*\d+\/\d+\s+completed\b)/.test(content) ||
          /(?:^|\n)- Active checklist(?::|\s+context\b)/.test(content) ||
          /(?:^|\n)Unresolved blockers:\n-\s*\[(?:blocked|failed)\]\s+chk_/.test(content)) &&
        !allowedCapabilities.has("checklist")
      ) {
        return true;
      }
      if (/(?:^|\n)Scratchpad:\n/.test(content) && !allowedCapabilities.has("scratchpad")) {
        return true;
      }
    }
    if (expectedRoot !== undefined && body !== undefined) {
      const workspaceMatch = /(?:^|\n)- Bound workspace:\s*(.+)/.exec(body);
      if (workspaceMatch?.[1] !== undefined) {
        const inlineWorkspace = unescapeXmlEntities(workspaceMatch[1].trim());
        if (normalizeProjectPathForComparison(inlineWorkspace) !== expectedRoot) {
          return true;
        }
      }
    }
    return false;
  };

  const lines = splitSummaryLines(input.summaryText);
  const lineInFence = new Uint8Array(lines.length);
  const removedSpans: Array<{ readonly start: number; readonly end: number }> = [];
  let activeFence: MarkdownFence | null = null;
  let lastReservedEnd = -1;

  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index]!.text;
    if (activeFence !== null) {
      lineInFence[index] = 1;
      if (isFenceClose(text, activeFence)) {
        activeFence = null;
      }
      continue;
    }
    const openedFence = parseFenceOpen(text);
    if (openedFence !== null) {
      lineInFence[index] = 1;
      activeFence = openedFence;
      continue;
    }

    let matched:
      | {
          readonly kind: PreinjectedSummaryBlockKind;
          readonly attrs: string;
          readonly body: string | undefined;
          readonly endIndex: number;
        }
      | undefined;

    const selfClosing = STANDALONE_SELF_CLOSING_RE.exec(text);
    if (selfClosing !== null && isValidXmlAttributeList(selfClosing[2] ?? "")) {
      matched = {
        kind: selfClosing[1] as PreinjectedSummaryBlockKind,
        attrs: selfClosing[2] ?? "",
        body: undefined,
        endIndex: index,
      };
    } else {
      const singleLine = STANDALONE_PAIRED_SINGLE_LINE_RE.exec(text);
      if (
        singleLine !== null &&
        singleLine[1] === singleLine[4] &&
        isValidXmlAttributeList(singleLine[2] ?? "")
      ) {
        const kind = singleLine[1] as PreinjectedSummaryBlockKind;
        const body = singleLine[3] ?? "";
        if (!body.includes(`</${kind}>`) && !body.includes(`<${kind}`)) {
          matched = { kind, attrs: singleLine[2] ?? "", body, endIndex: index };
        }
      } else {
        const openMatch = STANDALONE_PAIRED_OPEN_RE.exec(text);
        if (openMatch !== null && isValidXmlAttributeList(openMatch[2] ?? "")) {
          const kind = openMatch[1] as PreinjectedSummaryBlockKind;
          const closeIndex = findStandaloneClosingLine(lines, index, kind);
          if (closeIndex !== null) {
            const body = lines
              .slice(index + 1, closeIndex)
              .map((line) => line.text)
              .join("\n");
            matched = { kind, attrs: openMatch[2] ?? "", body, endIndex: closeIndex };
          }
        }
      }
    }

    if (matched === undefined) {
      continue;
    }

    if (shouldRemoveBlock(matched.kind, matched.attrs, matched.body)) {
      let spanStart = index;
      if (
        index - 1 > lastReservedEnd &&
        lineInFence[index - 1] === 0 &&
        isGuidanceLineForBlock(matched.kind, lines[index - 1]!.text)
      ) {
        spanStart = index - 1;
      } else if (
        index - 2 > lastReservedEnd &&
        lines[index - 1]!.text.length === 0 &&
        lineInFence[index - 2] === 0 &&
        isGuidanceLineForBlock(matched.kind, lines[index - 2]!.text)
      ) {
        spanStart = index - 2;
      }
      removedSpans.push({ start: spanStart, end: matched.endIndex });
    }
    lastReservedEnd = matched.endIndex;
    index = matched.endIndex;
  }

  if (removedSpans.length === 0) return input.summaryText;

  const groups: Array<{ start: number; end: number }> = [];
  for (const span of removedSpans) {
    const prev = groups.at(-1);
    if (
      prev !== undefined &&
      (span.start === prev.end + 1 ||
        (span.start === prev.end + 2 && lines[prev.end + 1]!.text.length === 0))
    ) {
      prev.end = span.end;
    } else {
      groups.push({ start: span.start, end: span.end });
    }
  }

  const removedLine = new Uint8Array(lines.length);
  for (const group of groups) {
    let start = group.start;
    let end = group.end;
    const hasBefore = start > 0;
    const hasAfter = end < lines.length - 1;
    const prevIsBlank = hasBefore && lines[start - 1]!.text.length === 0;
    const nextIsBlank = hasAfter && lines[end + 1]!.text.length === 0;

    if (!hasBefore && nextIsBlank) {
      end += 1;
    } else if (!hasAfter && prevIsBlank) {
      start -= 1;
    } else if (prevIsBlank && nextIsBlank) {
      end += 1;
    }

    for (let index = start; index <= end; index += 1) {
      removedLine[index] = 1;
    }
  }

  const keptIndices: Array<number> = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (removedLine[index] === 0) keptIndices.push(index);
  }
  if (keptIndices.length === 0) return "";

  const lastLineRemoved = removedLine[lines.length - 1] === 1;
  const originalHadNoTrailingEol = lines[lines.length - 1]!.eol === "";
  let out = "";
  for (let idx = 0; idx < keptIndices.length; idx += 1) {
    const lineIndex = keptIndices[idx]!;
    const line = lines[lineIndex]!;
    const isLastKept = idx === keptIndices.length - 1;
    if (isLastKept && lastLineRemoved && originalHadNoTrailingEol && line.text.length > 0) {
      out += line.text;
    } else {
      out += line.text + line.eol;
    }
  }
  return out;
}

function resolveSoloWorkspaceContextMaxBytes(input: {
  readonly usageSaver: UsageSaverSettings;
  readonly contextWindowTokens: number | null | undefined;
  readonly usedBytes?: number | undefined;
  readonly includeGuidanceOverhead?: boolean | undefined;
}): number {
  const guidanceOverheadBytes =
    input.includeGuidanceOverhead === true
      ? utf8ByteLength(PREINJECTED_ROOT_CONTEXT_GUIDANCE) + 2
      : 0;
  const usedBytes = Math.max(0, input.usedBytes ?? 0);
  const tightTotalCap = resolveAdaptiveContextCeilingBytes({
    usageSaver: input.usageSaver,
    ...(input.contextWindowTokens !== undefined
      ? { contextWindowTokens: input.contextWindowTokens }
      : {}),
  });
  if (tightTotalCap === undefined) {
    return DELEGATED_ROOT_CONTEXT_MAX_BYTES;
  }
  return Math.min(
    DELEGATED_ROOT_CONTEXT_MAX_BYTES,
    Math.max(0, tightTotalCap - usedBytes - guidanceOverheadBytes),
  );
}

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
  | TurnItemPositionStore.TurnItemPositionStoreV2
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const preparedCheckoutMatches = yield* makePreparedCheckoutVerifier;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const projects = yield* ProjectService.ProjectService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const rootContextLoader = createDelegatedRootContextLoader();
    const layerSimMemory = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
    const layerProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const provideSimContextEnv = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        (operation) =>
          Option.isSome(layerSimMemory)
            ? Effect.provideService(
                operation,
                SimMemoryService.SimMemoryService,
                layerSimMemory.value,
              )
            : operation,
        (operation) =>
          Option.isSome(layerProjectStore)
            ? Effect.provideService(operation, ProjectStore.ProjectStoreV2, layerProjectStore.value)
            : operation,
      );
    const provenLessonRootBinding = (
      runs: ReadonlyArray<OrchestrationV2Run>,
      projectId: ProjectId,
      targetRoot: string | undefined,
    ) => {
      const binding = earliestWorkspacePreparedRun(runs)?.lessonRootBinding;
      return targetRoot !== undefined &&
        binding !== undefined &&
        binding.projectId === projectId &&
        exactLessonRootPath(binding.root, path.sep) === exactLessonRootPath(targetRoot, path.sep)
        ? binding
        : undefined;
    };
    const provideLessonSeedStorage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      );
    const loadSimContext = (input: Parameters<typeof loadPreinjectedRootContextWithSelection>[1]) =>
      provideSimContextEnv(loadPreinjectedRootContextWithSelection(rootContextLoader, input));
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const restoreMissingWorktree = yield* makeRestoreMissingWorktree;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const layerWorkspaceRunState = yield* Effect.serviceOption(WorkspaceRunState);
    const noopTelemetryMonitor = ExecutionTelemetryMonitor.makeNoopExecutionTelemetryMonitor();
    const layerTelemetryMonitor = yield* Effect.serviceOption(
      ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
    );
    const layerHostEnvironmentProbe = yield* Effect.serviceOption(HostEnvironmentProbe);
    const layerVcsProcess = yield* Effect.serviceOption(VcsProcess.VcsProcess);
    const layerServerEnvironmentIdentity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
    const loadHostEnvironmentXml = Option.isNone(layerHostEnvironmentProbe)
      ? Effect.undefined
      : layerHostEnvironmentProbe.value
          .getFormattedXml()
          .pipe(Effect.catchCause(() => Effect.undefined));
    const loadHostEnvironmentShell = Option.isNone(layerHostEnvironmentProbe)
      ? Effect.undefined
      : layerHostEnvironmentProbe.value.getSnapshot().pipe(
          Effect.map((snapshot) => snapshot.shell.trim() || undefined),
          Effect.catchCause(() => Effect.undefined),
        );
    const observeSessionGitCheckout = Effect.fn(
      "ProviderTurnStartService.observeSessionGitCheckout",
    )(function* (cwd: string) {
      if (Option.isNone(layerVcsProcess)) return undefined;
      const headResult = yield* layerVcsProcess.value
        .run({
          operation: "ProviderTurnStartService.observeSessionGitCheckout.head",
          command: "git",
          args: ["rev-parse", "--short=12", "--verify", "HEAD"],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 1_500,
        })
        .pipe(Effect.catchCause(() => Effect.undefined));
      if (headResult === undefined) {
        return undefined;
      }
      if (headResult.exitCode !== 0 && /not a git repository/i.test(headResult.stderr)) {
        return { branch: "unknown", head: "unknown" } as const;
      }
      const head =
        headResult.exitCode === 0 && headResult.stdout.trim().length > 0
          ? headResult.stdout.trim()
          : "unknown";
      const branchResult = yield* layerVcsProcess.value
        .run({
          operation: "ProviderTurnStartService.observeSessionGitCheckout.branch",
          command: "git",
          args: ["branch", "--show-current"],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 1_500,
        })
        .pipe(Effect.catchCause(() => Effect.undefined));
      if (branchResult === undefined || branchResult.exitCode !== 0) {
        return { branch: "unknown", head } as const;
      }
      const rawBranch = branchResult.stdout.trim();
      return { branch: rawBranch.length > 0 ? rawBranch : "detached", head } as const;
    });
    const buildDelegatedCompletionBanner = Effect.fn(
      "ProviderTurnStartService.buildDelegatedCompletionBanner",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly taskIds: ReadonlyArray<NodeId>;
      readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
      readonly teamScope: TeamScratchpadScope | undefined;
      readonly driver: ProviderDriverKind;
      readonly fallbackText: string;
    }) {
      return yield* Effect.gen(function* () {
        const seenTaskIds = new Set<NodeId>();
        const orderedTasks: Array<OrchestrationV2Subagent> = [];
        for (const taskId of input.taskIds) {
          if (seenTaskIds.has(taskId)) continue;
          seenTaskIds.add(taskId);
          const match = input.subagents.find((candidate) => candidate.id === taskId);
          if (match !== undefined) orderedTasks.push(match);
        }
        if (orderedTasks.length === 0) return input.fallbackText;
        let receiptsReadFailed = false;
        const receipts =
          input.teamScope === undefined
            ? ([] as ReadonlyArray<CompletionReceiptSummary>)
            : yield* listTeamCompletionReceipts(input.teamScope).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  () => {
                    receiptsReadFailed = true;
                    return Effect.succeed([] as ReadonlyArray<CompletionReceiptSummary>);
                  },
                ),
              );
        const taskStatusInlineCapBytes = callerInlineCapBytes({
          providerInstanceId: ProviderInstanceId.make(input.driver),
        });
        const environmentId = Option.isSome(layerServerEnvironmentIdentity)
          ? yield* layerServerEnvironmentIdentity.value.getEnvironmentId.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.succeed(null),
              ),
            )
          : null;
        const bannerTasks: Array<DelegatedCompletionBannerTask> = [];
        let strictReceiptRecordsLoaded = false;
        let strictReceiptRecordsReadFailed = false;
        let strictReceiptRecords: ReadonlyArray<StoredTeamCompletionReceiptRecord> | undefined;
        const loadStrictReceiptRecords = Effect.fn(
          "ProviderTurnStartService.loadStrictReceiptRecords",
        )(function* () {
          if (strictReceiptRecordsLoaded) {
            return {
              receiptRecords: strictReceiptRecords,
              receiptRecordsReadFailed: strictReceiptRecordsReadFailed,
            };
          }
          strictReceiptRecordsLoaded = true;
          if (input.teamScope === undefined) {
            return { receiptRecords: undefined, receiptRecordsReadFailed: false };
          }
          yield* listTeamCompletionReceiptRecords(input.teamScope, { strict: true }).pipe(
            Effect.tap((records) =>
              Effect.sync(() => {
                strictReceiptRecords = records;
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              () =>
                Effect.sync(() => {
                  strictReceiptRecordsReadFailed = true;
                }),
            ),
            Effect.asVoid,
          );
          return {
            receiptRecords: strictReceiptRecords,
            receiptRecordsReadFailed: strictReceiptRecordsReadFailed,
          };
        });
        for (const task of orderedTasks) {
          let taskContextReadFailed = false;
          const taskContext =
            input.teamScope === undefined
              ? undefined
              : yield* readTeamDelegatedTaskContext(input.teamScope, task.id).pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    () => {
                      taskContextReadFailed = true;
                      return Effect.undefined;
                    },
                  ),
                );
          const receipt = receipts.find((candidate) => candidate.taskId === task.id);
          const expectedChecklistItemId = taskContext?.checklistItemId?.trim() || undefined;
          const receiptValid = isDelegatedCompletionReceiptValidForTask({
            receipt,
            task,
            taskContext,
            taskContextReadFailed,
          });
          const title = task.title?.trim() || task.remoteChild?.title?.trim() || task.id;
          const threadLink =
            task.remoteChild !== undefined
              ? formatThreadLink(
                  {
                    environmentId: task.remoteChild.environmentId,
                    threadId: task.remoteChild.threadId,
                  },
                  task.remoteChild.title ?? task.title ?? title,
                )
              : task.childThreadId !== null
                ? formatThreadLink({ environmentId, threadId: task.childThreadId }, title)
                : "none";
          const summary = task.result ?? "";
          let taskStatusRetrievable = false;
          let taskStatusResult: DelegatedCompletionBannerTask["taskStatusResult"];
          let stableReceipt: CompletionReceiptSummary | undefined;
          if (
            input.driver === "codex" &&
            !receiptsReadFailed &&
            !taskContextReadFailed &&
            input.teamScope !== undefined &&
            environmentId !== null &&
            task.remoteChild === undefined &&
            task.childThreadId !== null &&
            task.result !== null &&
            utf8ByteLength(summary) > CODEX_MESSAGE_REFERENCE_MIN_BYTES
          ) {
            const teamScope = input.teamScope;
            const childThreadId = task.childThreadId;
            const canCallTaskStatus = yield* McpToolAccess.canDelegatedCallerReadReference({
              callerThreadId: input.threadId,
              threads: projectionStore,
              target: { tool: "task_status", taskId: task.id },
            });
            if (canCallTaskStatus) {
              const childControls = yield* projectionStore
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
                  {
                    messageRoles: ["user"],
                    omitSettledLeafNodes: true,
                    omitSettledSubagents: true,
                  },
                )
                .pipe(Effect.option);
              if (Option.isSome(childControls)) {
                const loadedReceipts = yield* loadStrictReceiptRecords();
                const nowMs = yield* Clock.currentTimeMillis;
                const evaluated = yield* evaluateCodexTaskStatusReference({
                  driver: input.driver,
                  parentThreadId: input.threadId,
                  environmentId,
                  task,
                  childControls: childControls.value,
                  taskContext,
                  taskContextReadFailed,
                  receiptRecords: loadedReceipts.receiptRecords,
                  receiptRecordsReadFailed: loadedReceipts.receiptRecordsReadFailed,
                  verifyReceiptPatch: (record) =>
                    verifyTeamCompletionReceiptPatch(teamScope, record).pipe(
                      Effect.provideService(Path.Path, path),
                      Effect.as(true),
                      Effect.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false),
                      ),
                    ),
                  resolveResultPending: (targetChildThreadId, delegatedTaskId) =>
                    Option.isNone(layerThreadManagement)
                      ? Effect.undefined
                      : layerThreadManagement.value
                          .delegatedTaskResultPending(targetChildThreadId, delegatedTaskId)
                          .pipe(Effect.option, Effect.map(Option.getOrUndefined)),
                  inlineCapBytes: taskStatusInlineCapBytes,
                  nowMs,
                });
                taskStatusRetrievable = evaluated.taskStatusRetrievable;
                taskStatusResult = evaluated.taskStatusResult;
                stableReceipt = evaluated.stableReceipt;
              }
            }
          }
          bannerTasks.push({
            title,
            taskId: task.id,
            role: taskContext?.ownerRole,
            checklistItemId: expectedChecklistItemId,
            status: task.status,
            receipt: receiptValid && receipt !== undefined ? receipt.status : undefined,
            evidence:
              receipt === undefined
                ? { receiptStatus: "none" }
                : !receiptValid
                  ? { receiptStatus: "invalid" }
                  : {
                      receiptStatus: receipt.status,
                      checks: receipt.checks.map((check) => ({
                        source: check.source,
                        passed: check.exitCode === 0 && check.errorCount === 0,
                        exitCode: check.exitCode,
                        errorCount: check.errorCount,
                      })),
                    },
            threadLink,
            summary,
            taskStatusRetrievable,
            taskStatusReceipt: stableReceipt ?? (receiptValid ? receipt : undefined),
            taskStatusResult,
          });
        }
        const inlineCapBytes = acpCallerInlineCapBytes({
          providerInstanceId: ProviderInstanceId.make(input.driver),
        });
        return formatDelegatedCompletionBanner(bannerTasks, {
          inlineCapBytes,
          driver: input.driver,
          codexTaskStatusInlineCapBytes: taskStatusInlineCapBytes,
        });
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning(
              "Failed to build delegated completion banner; falling back to stored wake text",
              { threadId: input.threadId },
              cause,
            ).pipe(Effect.as(input.fallbackText)),
        ),
      );
    });
    const layerAdapterRegistry = yield* Effect.serviceOption(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    );
    const layerThreadManagement = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const MAX_THREAD_ADAPTIVE_STATES = 256;
    const threadAdaptiveStates = new Map<
      string,
      {
        readonly decision: AdaptiveExecutionDecision;
        readonly lastTransitionTurnCount: number;
        readonly consecutiveCalmTurns?: number;
      }
    >();
    const getThreadAdaptiveState = (key: string) => {
      const value = threadAdaptiveStates.get(key);
      if (value !== undefined) {
        threadAdaptiveStates.delete(key);
        threadAdaptiveStates.set(key, value);
      }
      return value;
    };
    const setThreadAdaptiveState = (
      key: string,
      value: {
        readonly decision: AdaptiveExecutionDecision;
        readonly lastTransitionTurnCount: number;
        readonly consecutiveCalmTurns?: number;
      },
    ) => {
      const existing = threadAdaptiveStates.get(key);
      if (existing !== undefined) {
        threadAdaptiveStates.delete(key);
      }
      threadAdaptiveStates.set(key, { ...value });
      while (threadAdaptiveStates.size > MAX_THREAD_ADAPTIVE_STATES) {
        const oldestKey = threadAdaptiveStates.keys().next().value;
        if (oldestKey === undefined) break;
        threadAdaptiveStates.delete(oldestKey);
      }
    };

    const resolveTelemetryMonitor = Effect.map(
      Effect.serviceOption(ExecutionTelemetryMonitor.ExecutionTelemetryMonitor),
      (callSite) =>
        Option.getOrElse(callSite, () =>
          Option.getOrElse(layerTelemetryMonitor, () => noopTelemetryMonitor),
        ),
    );

    const resolveValidatedCapabilitiesForTurn = Effect.fn(
      "ProviderTurnStartService.resolveValidatedCapabilitiesForTurn",
    )(function* (input: {
      readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
      readonly modelSelection: OrchestrationV2Run["modelSelection"];
      readonly cwd: string | null;
      readonly fallbackCapabilities: OrchestrationV2ProviderCapabilities;
    }) {
      const registry = Option.getOrUndefined(
        Option.orElse(
          yield* Effect.serviceOption(ProviderAdapterRegistry.ProviderAdapterRegistryV2),
          () => layerAdapterRegistry,
        ),
      );
      if (registry?.getValidatedCapabilities !== undefined) {
        const validated = yield* registry
          .getValidatedCapabilities(input.providerInstanceId, {
            modelSlug: input.modelSelection.model,
            ...(input.cwd !== null ? { cwd: input.cwd } : {}),
            staticCapabilities: input.fallbackCapabilities,
          })
          .pipe(Effect.catchCause(() => Effect.undefined));
        if (validated !== undefined) {
          return {
            capabilities: validated.capabilities,
            effectiveContextWindowTokens: validated.effectiveContextWindowTokens,
          };
        }
      }
      if (registry?.getMetadata !== undefined) {
        const meta = yield* registry
          .getMetadata(input.providerInstanceId)
          .pipe(Effect.catchCause(() => Effect.undefined));
        if (meta !== undefined) {
          return {
            capabilities: meta.capabilities,
            effectiveContextWindowTokens:
              meta.capabilities.adaptiveExecution?.defaultContextWindowTokens,
          };
        }
      }
      return {
        capabilities: input.fallbackCapabilities,
        effectiveContextWindowTokens:
          input.fallbackCapabilities.adaptiveExecution?.defaultContextWindowTokens,
      };
    });

    const readExistingTeamScratchpad = Effect.fn(
      "ProviderTurnStartService.readExistingTeamScratchpad",
    )(function* (threadId: ThreadId) {
      const threadManagement =
        Option.getOrUndefined(
          Option.orElse(
            yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
            () => layerThreadManagement,
          ),
        ) ??
        ({
          getThreadShell: (id: ThreadId) =>
            projectionStore.getThread(id).pipe(Effect.orElseSucceed(() => null)),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]);
      return yield* readTeamScratchpad(threadId).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        Effect.catchCause(() =>
          Effect.succeed<OrchestrationV2ThreadScratchpad | undefined>(undefined),
        ),
      );
    });

    const loadSelectiveModeContext = Effect.fn("ProviderTurnStartService.loadSelectiveModeContext")(
      function* (input: {
        readonly decision: AdaptiveExecutionDecision;
        readonly teamScope: Effect.Success<ReturnType<typeof teamScratchpadScope>>;
        readonly taskText: string;
        readonly scratchpadRoot: string | undefined;
        readonly boundWorkspaceRoot: string | undefined;
        readonly maxBytes: number;
      }) {
        if (input.maxBytes <= 0) return undefined;
        const wantsChecklist = input.decision.activatedCapabilities.includes("checklist");
        const wantsScratchpad = input.decision.activatedCapabilities.includes("scratchpad");
        const wantsSoloOrientation = isSoloOrientationEligible(input.decision);
        if (!wantsChecklist && !wantsScratchpad && !wantsSoloOrientation) return undefined;

        const checklistItems = wantsChecklist
          ? yield* readTeamChecklist(input.teamScope).pipe(
              Effect.map((result) => result.items),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.succeed<ReadonlyArray<OrchestrationV2ThreadScratchpadItem>>([]),
              ),
            )
          : undefined;
        const scratchpadBudget =
          wantsChecklist && checklistItems !== undefined && checklistItems.length > 0
            ? Math.max(256, Math.floor(input.maxBytes / 2))
            : input.maxBytes;
        const scratchpadNotes = wantsScratchpad
          ? yield* queryScratchpadRelevant(input.teamScope, {
              query: input.taskText,
              ...(input.scratchpadRoot !== undefined ? { root: input.scratchpadRoot } : {}),
              maxBytes: scratchpadBudget,
              limit: 10,
              excludeHypotheses: true,
              ...(!wantsChecklist ? { excludeGeneratedChecklistCheckpoints: true } : {}),
            }).pipe(
              Effect.map((result) => result.notes),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.succeed(""),
              ),
            )
          : undefined;
        const privateRelativePrefixes = computePrivateRelativePrefixes(input.boundWorkspaceRoot, [
          serverConfig.stateDir,
          serverConfig.secretsDir,
        ]);
        const hasTeamSections =
          (checklistItems !== undefined && checklistItems.length > 0) ||
          (scratchpadNotes !== undefined && scratchpadNotes.trim().length > 0);
        const note = formatSelectiveAdaptiveTeamState({
          mode: input.decision.resolvedMode,
          activatedCapabilities: input.decision.activatedCapabilities,
          ...(checklistItems !== undefined ? { checklistItems } : {}),
          ...(scratchpadNotes !== undefined ? { scratchpadNotes } : {}),
          ...(input.boundWorkspaceRoot !== undefined
            ? { workspaceRoot: input.boundWorkspaceRoot }
            : {}),
          ...(privateRelativePrefixes.length > 0 ? { privateRelativePrefixes } : {}),
          maxBytes: input.maxBytes,
        });
        return note === undefined
          ? undefined
          : {
              note,
              isWorkspaceRootOnly: !hasTeamSections && input.boundWorkspaceRoot !== undefined,
            };
      },
    );

    const evaluateFollowUpAdaptiveTransition = Effect.fn(
      "ProviderTurnStartService.evaluateFollowUpAdaptiveTransition",
    )(function* (input: {
      readonly projection: Pick<
        OrchestrationV2ThreadProjection,
        "thread" | "runs" | "attempts" | "providerTurns" | "messages"
      >;
      readonly run: OrchestrationV2Run;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly providerMessage: OrchestrationV2ThreadProjection["messages"][number];
      readonly firstUserMessage: OrchestrationV2ThreadProjection["messages"][number] | undefined;
      readonly resolvedRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
      readonly adaptiveSettings: typeof DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
      readonly usageSaverSettings: typeof DEFAULT_USAGE_SAVER_SETTINGS;
      readonly providerCapabilities: OrchestrationV2ProviderCapabilities;
      readonly knownModelWindow: number | undefined;
      readonly existingScratchpad: OrchestrationV2ThreadScratchpad | undefined;
      readonly teamThreadId: ThreadId;
      readonly scopeKey: string;
      readonly hasExistingScratchpadState: boolean;
      readonly hasExistingChecklistState: boolean;
      readonly hasExistingAdaptiveState: boolean;
      readonly rawTelemetry: ExecutionTelemetrySnapshot;
      readonly counterObservation: ExecutionTelemetryMonitor.AdaptiveCounterObservation;
      readonly reportingTelemetry: ExecutionTelemetrySnapshot;
      readonly deltaTelemetry: ExecutionTelemetrySnapshot;
      readonly verificationFailDelta: number;
      readonly repeatedFileReadDelta: number;
      readonly nowIso: string;
      readonly activeTeamSlot: string | null | undefined;
      readonly telemetryMonitor: ExecutionTelemetryMonitor.ExecutionTelemetryMonitor["Service"];
      readonly resolveTargetRoot: (taskText: string) => Effect.Effect<string | undefined>;
      readonly boundWorkspaceRoot: string | undefined;
      readonly isStartingAttempt: () => Effect.Effect<boolean, unknown>;
      readonly lessonRootBindingForRoot: (
        root: string | undefined,
      ) => OrchestrationV2Run["lessonRootBinding"];
      readonly makeFreshSessionOrientationLoader: (decision: AdaptiveExecutionDecision) =>
        | ((usedBytes?: number) => Effect.Effect<
            | {
                readonly note: string;
                readonly isWorkspaceRootOnly: boolean;
                readonly contextInjectionBytes: number;
                readonly recordTelemetry: () => Effect.Effect<void, unknown>;
              }
            | undefined,
            unknown
          >)
        | undefined;
      readonly makeFreshSoloWorkspaceContextLoader: (
        decision: AdaptiveExecutionDecision,
      ) =>
        | ((
            usedBytes?: number,
          ) => Effect.Effect<PreinjectedRootContextSelection | undefined, unknown>)
        | undefined;
      readonly loadTeamEntryContext: (entryInput: {
        readonly decision: AdaptiveExecutionDecision;
        readonly task: string;
        readonly root: string | undefined;
        readonly teamScope: TeamScratchpadScope;
      }) => Effect.Effect<PreinjectedRootContextSelection, unknown>;
    }) {
      const {
        projection,
        run,
        providerThread,
        providerMessage,
        resolvedRuntimePolicy,
        adaptiveSettings,
        usageSaverSettings,
        providerCapabilities,
        knownModelWindow,
        existingScratchpad,
        teamThreadId,
        scopeKey,
        hasExistingScratchpadState,
        hasExistingChecklistState,
        hasExistingAdaptiveState,
        rawTelemetry,
        counterObservation,
        reportingTelemetry,
        deltaTelemetry,
        verificationFailDelta: recentVerificationFailures,
        repeatedFileReadDelta: recentRepeatedFileReads,
        nowIso,
      } = input;

      const inMemoryState = getThreadAdaptiveState(scopeKey);
      const soloSettings =
        input.activeTeamSlot === null ? resolveSoloExecutionSettings(adaptiveSettings) : undefined;
      const measuredContext = latestNativeContextUsage(projection, providerThread);
      const usedTokens = measuredContext?.usage.usedTokens;
      const contextWindow = knownModelWindow ?? measuredContext?.usage.maxTokens;
      const contextOccupancyRatio =
        usedTokens !== undefined && contextWindow !== undefined && contextWindow > 0
          ? Math.min(1, Math.max(0, usedTokens / contextWindow))
          : undefined;
      const checklistItems = existingScratchpad?.checklist ?? [];
      const activeChecklistItems = checklistItems.filter((item) => item.status !== "completed");
      const activeChecklistItemCount = activeChecklistItems.length;
      const blockedChecklistItemCount = activeChecklistItems.filter(
        (item) => item.status === "blocked",
      ).length;
      const completedChecklistItemIds = new Set(
        checklistItems.filter((item) => item.status === "completed").map((item) => item.id),
      );
      const nowMs = Date.parse(nowIso);
      const applicableSoloScratchpadEntries = (existingScratchpad?.entries ?? []).filter(
        (entry) => {
          const meta = entry.metadata;
          if (meta?.stale === true) return false;
          if (meta?.expiresAt !== undefined) {
            const expiresMs = Date.parse(meta.expiresAt);
            if (Number.isFinite(expiresMs) && Number.isFinite(nowMs) && expiresMs <= nowMs) {
              return false;
            }
          }
          if (
            meta?.checklistItemId !== undefined &&
            completedChecklistItemIds.has(meta.checklistItemId)
          ) {
            return false;
          }
          return true;
        },
      );
      const soloScratchpadEntryCount =
        existingScratchpad?.entries !== undefined
          ? applicableSoloScratchpadEntries.length
          : (existingScratchpad?.totalBytes ?? 0) > 0
            ? 1
            : 0;
      const hasApplicableSoloScratchpadState = soloScratchpadEntryCount > 0;
      const hasActiveChecklistState = activeChecklistItemCount > 0;
      const soloDiscoveredDependencyCount = activeChecklistItems.reduce(
        (count, item) =>
          count + (item.dependsOn?.length ?? 0) + (item.discoveredFromId !== undefined ? 1 : 0),
        0,
      );
      const discoveredDependencyCount = checklistItems.reduce(
        (count, item) =>
          count + (item.dependsOn?.length ?? 0) + (item.discoveredFromId !== undefined ? 1 : 0),
        0,
      );
      const hasFreshCounterDelta = recentVerificationFailures > 0 || recentRepeatedFileReads > 0;
      const soloDeltaTelemetry = deltaTelemetry;
      const effectiveMessageText = providerMessage.teamRequestText ?? providerMessage.text;
      const effectiveFirstMessageText =
        input.firstUserMessage?.teamRequestText ??
        input.firstUserMessage?.text ??
        effectiveMessageText;
      const priorDecision =
        inMemoryState?.decision ??
        existingScratchpad?.adaptiveDecision ??
        evaluateAdaptiveExecution({
          prompt: effectiveFirstMessageText,
          settings: soloSettings ?? adaptiveSettings,
          usageSaver: usageSaverSettings,
          providerCapabilities,
          runtimeMode: resolvedRuntimePolicy.runtimeMode,
          maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
          interactionMode: resolvedRuntimePolicy.interactionMode,
          signalHints:
            soloSettings !== undefined
              ? {
                  hasExistingScratchpadState: hasApplicableSoloScratchpadState,
                  hasExistingChecklistState: hasActiveChecklistState,
                  activeChecklistItemCount,
                  scratchpadEntryCount: soloScratchpadEntryCount,
                }
              : {
                  hasExistingScratchpadState,
                  hasExistingChecklistState,
                },
          telemetry: deltaTelemetry,
          decidedAt: nowIso,
        });
      const followUpSignals = extractTaskSignalProfile({
        prompt: effectiveMessageText,
        activeChecklistItemCount,
        scratchpadEntryCount: existingScratchpad?.entries?.length ?? 0,
        hasExistingScratchpadState,
        hasExistingChecklistState,
      });
      const mergedSignals = mergeFollowUpSignals(priorDecision.signals, followUpSignals);
      const currentTurnCount = projection.providerTurns.filter(
        (turn) => !ProviderAdapter.isPromptUnsent(turn),
      ).length;
      const turnsSinceLastTransition =
        inMemoryState !== undefined
          ? Math.max(1, currentTurnCount - inMemoryState.lastTransitionTurnCount)
          : Math.max(1, currentTurnCount);

      const makeFreshSessionOrientationLoader = input.makeFreshSessionOrientationLoader;

      const prepareBoundedTransitionContext = Effect.fn(
        "ProviderTurnStartService.prepareBoundedTransitionContext",
      )(function* (decision: AdaptiveExecutionDecision, transition: ExecutionModeTransition) {
        const ceilingBytes = resolveAdaptiveContextCeilingBytes({
          usageSaver: usageSaverSettings,
          ...(knownModelWindow !== undefined ? { contextWindowTokens: knownModelWindow } : {}),
        });
        const byteBudget = resolveAdaptiveContextByteBudget({
          resolvedMode: decision.resolvedMode,
          activatedCapabilities: decision.activatedCapabilities,
          usageSaver: usageSaverSettings,
          ...(knownModelWindow !== undefined ? { contextWindowTokens: knownModelWindow } : {}),
        });
        const transitionNote = formatAdaptiveModeTransitionNote(transition, decision, ceilingBytes);
        const scratchpadRoot = decision.activatedCapabilities.includes("scratchpad")
          ? yield* input.resolveTargetRoot(effectiveMessageText)
          : undefined;
        const teamScope = yield* teamScratchpadScope(teamThreadId);
        const selectiveBudget = Math.max(
          0,
          byteBudget - (transitionNote === undefined ? 0 : utf8ByteLength(transitionNote) + 2),
        );
        const selectiveContext =
          selectiveBudget > 64
            ? yield* loadSelectiveModeContext({
                decision,
                teamScope,
                taskText: effectiveMessageText,
                scratchpadRoot,
                boundWorkspaceRoot: input.boundWorkspaceRoot,
                maxBytes: selectiveBudget,
              })
            : undefined;
        const adaptiveContextNote =
          [transitionNote, selectiveContext?.note].filter(Boolean).join("\n\n") || undefined;
        return { teamScope, adaptiveContextNote };
      });

      if (soloSettings !== undefined) {
        const soloCurrentSignals = extractTaskSignalProfile({
          prompt: effectiveMessageText,
          activeChecklistItemCount,
          scratchpadEntryCount: soloScratchpadEntryCount,
          hasExistingScratchpadState: hasApplicableSoloScratchpadState,
          hasExistingChecklistState: hasActiveChecklistState,
        });
        const directDecision = constrainSoloExecutionDecision(
          evaluateAdaptiveExecution({
            prompt: effectiveMessageText,
            settings: soloSettings,
            usageSaver: usageSaverSettings,
            providerCapabilities,
            runtimeMode: resolvedRuntimePolicy.runtimeMode,
            maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
            interactionMode: resolvedRuntimePolicy.interactionMode,
            signals: soloCurrentSignals,
            telemetry: soloDeltaTelemetry,
            decidedAt: nowIso,
          }),
          soloSettings,
          {
            signals: soloCurrentSignals,
            usageSaverMode: usageSaverSettings.mode,
            decidedAt: nowIso,
          },
        );

        let decision = directDecision;
        let soloTransition: ExecutionModeTransition | null = null;
        let nextConsecutiveCalmTurns = 0;
        let nextLastTransitionTurnCount = currentTurnCount;
        const returningFromTeamOrHybrid =
          priorDecision.resolvedMode === "team" || priorDecision.resolvedMode === "hybrid";
        if (
          soloSettings.executionMode !== "native" &&
          soloSettings.executionMode !== "manual" &&
          soloSettings.orchestrationPolicy.allowDynamicEscalation
        ) {
          const constrainedPrior = returningFromTeamOrHybrid
            ? directDecision
            : constrainSoloExecutionDecision(priorDecision, soloSettings, {
                signals: soloCurrentSignals,
                usageSaverMode: usageSaverSettings.mode,
                decidedAt: nowIso,
              });
          const soloBaselineCapabilities = resolveSoloBaselineCapabilities(soloSettings);
          const baselineCaps = new Set<AdaptiveCapability>(soloBaselineCapabilities);
          const directAutoCaps = directDecision.activatedCapabilities.filter(
            (cap) => !baselineCaps.has(cap),
          );
          const hasReleasablePriorCaps =
            !returningFromTeamOrHybrid &&
            constrainedPrior.activatedCapabilities.some((cap) => !baselineCaps.has(cap));
          const highRiskThreshold = soloSettings.orchestrationPolicy.escalationRiskThreshold;
          const riskBelowHysteresis =
            soloCurrentSignals.riskScore <= Math.max(0, highRiskThreshold - HYSTERESIS_RISK_MARGIN);
          const contextPressure = (contextOccupancyRatio ?? 0) >= 0.75;
          const isCalmSoloTurn =
            directAutoCaps.length === 0 &&
            riskBelowHysteresis &&
            activeChecklistItemCount === 0 &&
            blockedChecklistItemCount === 0 &&
            soloDiscoveredDependencyCount === 0 &&
            !hasApplicableSoloScratchpadState &&
            recentVerificationFailures === 0 &&
            recentRepeatedFileReads < 3 &&
            !contextPressure;
          const priorCalmTurns = returningFromTeamOrHybrid
            ? 0
            : (inMemoryState?.consecutiveCalmTurns ??
              (existingScratchpad?.adaptiveDecision?.reasonCodes.includes(
                "hysteresis_cooldown_retained",
              )
                ? 1
                : 0));
          const candidateCalmTurns =
            isCalmSoloTurn && hasReleasablePriorCaps ? priorCalmTurns + 1 : 0;
          const priorReasonsWithoutCooldown = constrainedPrior.reasonCodes.filter(
            (code) =>
              code !== "hysteresis_cooldown_retained" && code !== "overhead_no_longer_justified",
          );

          const soloTransitionResult = evaluateInFlightTransition({
            currentDecision: constrainedPrior,
            settings: soloSettings,
            usageSaver: usageSaverSettings,
            providerCapabilities,
            runtimeMode: resolvedRuntimePolicy.runtimeMode,
            maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
            interactionMode: resolvedRuntimePolicy.interactionMode,
            signals: soloCurrentSignals,
            telemetry: soloDeltaTelemetry,
            ...(contextOccupancyRatio !== undefined ? { contextOccupancyRatio } : {}),
            discoveredDependencyCount: soloDiscoveredDependencyCount,
            activeChecklistItemCount,
            remainingChecklistItemCount: activeChecklistItemCount,
            blockedChecklistItemCount,
            verificationFailureCount: recentVerificationFailures,
            turnsSinceLastTransition: candidateCalmTurns,
            soloBaselineCapabilities,
            turnId: String(run.id),
            transitionedAt: nowIso,
          });
          if (soloTransitionResult.shouldTransition && soloTransitionResult.transition !== null) {
            const transitionDecision = constrainSoloExecutionDecision(
              soloTransitionResult.nextDecision,
              soloSettings,
              {
                signals: soloCurrentSignals,
                usageSaverMode: usageSaverSettings.mode,
                decidedAt: nowIso,
              },
            );
            const addedByCurrentTask = directDecision.activatedCapabilities.filter(
              (cap) => !transitionDecision.activatedCapabilities.includes(cap),
            );
            const rawMergedReasons =
              addedByCurrentTask.length > 0
                ? Array.from(
                    new Set([
                      ...soloTransitionResult.transition.reasonCodes,
                      ...directDecision.reasonCodes,
                    ]),
                  )
                : soloTransitionResult.transition.reasonCodes;
            const mergedDecision = constrainSoloExecutionDecision(
              {
                ...transitionDecision,
                activatedCapabilities: Array.from(
                  new Set([
                    ...transitionDecision.activatedCapabilities,
                    ...directDecision.activatedCapabilities,
                  ]),
                ),
              },
              soloSettings,
              {
                signals: soloCurrentSignals,
                usageSaverMode: usageSaverSettings.mode,
                decidedAt: nowIso,
                reasonCodes: rawMergedReasons.filter(
                  (code) => code !== "hysteresis_cooldown_retained",
                ),
              },
            );
            const modeChanged = mergedDecision.resolvedMode !== constrainedPrior.resolvedMode;
            const capsChanged = !sameCapabilityList(
              constrainedPrior.activatedCapabilities,
              mergedDecision.activatedCapabilities,
            );
            if (!modeChanged && !capsChanged) {
              const refreshedReasons =
                isCalmSoloTurn && hasReleasablePriorCaps
                  ? Array.from(
                      new Set([...priorReasonsWithoutCooldown, "hysteresis_cooldown_retained"]),
                    )
                  : mergedDecision.reasonCodes;
              decision = constrainSoloExecutionDecision(mergedDecision, soloSettings, {
                signals: soloCurrentSignals,
                usageSaverMode: usageSaverSettings.mode,
                decidedAt: nowIso,
                reasonCodes: refreshedReasons,
              });
              soloTransition = null;
              nextConsecutiveCalmTurns = candidateCalmTurns;
              nextLastTransitionTurnCount =
                returningFromTeamOrHybrid || !isCalmSoloTurn
                  ? currentTurnCount
                  : (inMemoryState?.lastTransitionTurnCount ?? 0);
            } else {
              const direction: ExecutionModeTransition["direction"] =
                constrainedPrior.resolvedMode === "native" &&
                mergedDecision.resolvedMode === "augmented"
                  ? "escalate"
                  : constrainedPrior.resolvedMode === "augmented" &&
                      mergedDecision.resolvedMode === "native"
                    ? "deescalate"
                    : "reconfigure";
              const deactivatedCapabilities = constrainedPrior.activatedCapabilities.filter(
                (cap) => !mergedDecision.activatedCapabilities.includes(cap),
              );
              const transitionReasonCodes =
                deactivatedCapabilities.length > 0 &&
                soloTransitionResult.transition.reasonCodes.includes("overhead_no_longer_justified")
                  ? Array.from(
                      new Set(["overhead_no_longer_justified", ...mergedDecision.reasonCodes]),
                    )
                  : mergedDecision.reasonCodes;
              const rationaleSummary = sanitizeRationaleSummary(
                `In-flight ${direction} from ${constrainedPrior.resolvedMode} to ${mergedDecision.resolvedMode}: ${transitionReasonCodes.join(", ")}.`,
              );
              decision = {
                ...mergedDecision,
                reasonCodes: transitionReasonCodes,
                rationaleSummary,
              };
              soloTransition = {
                fromMode: constrainedPrior.resolvedMode,
                toMode: mergedDecision.resolvedMode,
                direction,
                rationaleSummary,
                reasonCodes: transitionReasonCodes,
                activatedCapabilities: mergedDecision.activatedCapabilities,
                ...(deactivatedCapabilities.length > 0 ? { deactivatedCapabilities } : {}),
                releasedRoles: [],
                transitionedAt: soloTransitionResult.transition.transitionedAt,
                ...(soloTransitionResult.transition.turnId !== undefined
                  ? { turnId: soloTransitionResult.transition.turnId }
                  : {}),
              };
              nextConsecutiveCalmTurns = 0;
              nextLastTransitionTurnCount = currentTurnCount;
            }
          } else if (
            directDecision.resolvedMode !== "native" &&
            (constrainedPrior.resolvedMode === "native" ||
              directDecision.activatedCapabilities.some(
                (cap) => !constrainedPrior.activatedCapabilities.includes(cap),
              ))
          ) {
            const addedDirectCaps = directDecision.activatedCapabilities.filter(
              (cap) => !constrainedPrior.activatedCapabilities.includes(cap),
            );
            const addsOnlyBaselineDuringCooldown =
              isCalmSoloTurn &&
              hasReleasablePriorCaps &&
              constrainedPrior.resolvedMode === directDecision.resolvedMode &&
              addedDirectCaps.length > 0 &&
              addedDirectCaps.every((cap) => baselineCaps.has(cap));
            const mergedReasonCodes = addsOnlyBaselineDuringCooldown
              ? Array.from(new Set([...directDecision.reasonCodes, "hysteresis_cooldown_retained"]))
              : directDecision.reasonCodes;
            const mergedDecision = constrainSoloExecutionDecision(
              {
                ...directDecision,
                activatedCapabilities: Array.from(
                  new Set([
                    ...constrainedPrior.activatedCapabilities,
                    ...directDecision.activatedCapabilities,
                  ]),
                ),
              },
              soloSettings,
              {
                signals: soloCurrentSignals,
                usageSaverMode: usageSaverSettings.mode,
                decidedAt: nowIso,
                reasonCodes: mergedReasonCodes,
              },
            );
            const direction: ExecutionModeTransition["direction"] =
              constrainedPrior.resolvedMode === "native" &&
              mergedDecision.resolvedMode === "augmented"
                ? "escalate"
                : "reconfigure";
            const rationaleSummary = sanitizeRationaleSummary(
              `In-flight ${direction} from ${constrainedPrior.resolvedMode} to ${mergedDecision.resolvedMode}: ${mergedDecision.reasonCodes.join(", ")}.`,
            );
            decision = {
              ...mergedDecision,
              rationaleSummary,
            };
            soloTransition = {
              fromMode: constrainedPrior.resolvedMode,
              toMode: mergedDecision.resolvedMode,
              direction,
              rationaleSummary,
              reasonCodes: mergedDecision.reasonCodes,
              activatedCapabilities: mergedDecision.activatedCapabilities,
              releasedRoles: [],
              transitionedAt: nowIso,
              turnId: String(run.id),
            };
            nextConsecutiveCalmTurns = addsOnlyBaselineDuringCooldown ? candidateCalmTurns : 0;
            nextLastTransitionTurnCount = addsOnlyBaselineDuringCooldown
              ? (inMemoryState?.lastTransitionTurnCount ?? 0)
              : currentTurnCount;
          } else {
            const refreshedReasons =
              isCalmSoloTurn && hasReleasablePriorCaps
                ? Array.from(
                    new Set([...priorReasonsWithoutCooldown, "hysteresis_cooldown_retained"]),
                  )
                : constrainedPrior.activatedCapabilities.length > 0
                  ? Array.from(
                      new Set([...directDecision.reasonCodes, ...priorReasonsWithoutCooldown]),
                    )
                  : directDecision.reasonCodes;
            decision = constrainSoloExecutionDecision(constrainedPrior, soloSettings, {
              signals: soloCurrentSignals,
              usageSaverMode: usageSaverSettings.mode,
              decidedAt: nowIso,
              reasonCodes: refreshedReasons,
            });
            soloTransition = null;
            nextConsecutiveCalmTurns = candidateCalmTurns;
            nextLastTransitionTurnCount =
              returningFromTeamOrHybrid || !isCalmSoloTurn
                ? currentTurnCount
                : (inMemoryState?.lastTransitionTurnCount ?? 0);
          }
        }

        const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
        if (soloTransition !== null) {
          const { adaptiveContextNote } = yield* prepareBoundedTransitionContext(
            decision,
            soloTransition,
          );
          const pendingAdaptiveCommit: PendingAdaptiveCommit = {
            scopeKey,
            teamThreadId,
            decision,
            lastTransitionTurnCount: nextLastTransitionTurnCount,
            consecutiveCalmTurns: nextConsecutiveCalmTurns,
            rawTelemetry,
            counterObservation,
            existingPersistedTelemetry: existingScratchpad?.telemetry,
            modeTransition: soloTransition,
            startTelemetryScope: true,
            persistScratchpad: true,
            initialContextInjectionBytes:
              adaptiveContextNote === undefined ? 0 : utf8ByteLength(adaptiveContextNote),
            usageSaverSettings,
            telemetryMonitor: input.telemetryMonitor,
          };
          return {
            decision,
            instructionOptions,
            teamContext: undefined,
            adaptiveContextNote,
            loadFreshSessionOrientation: undefined,
            loadFreshSoloWorkspaceContext: input.makeFreshSoloWorkspaceContextLoader(decision),
            isSoloWorkspaceRoute: true,
            pendingAdaptiveCommit,
          };
        }
        const pendingAdaptiveCommit: PendingAdaptiveCommit = {
          scopeKey,
          teamThreadId,
          decision,
          lastTransitionTurnCount: nextLastTransitionTurnCount,
          consecutiveCalmTurns: nextConsecutiveCalmTurns,
          rawTelemetry,
          counterObservation,
          existingPersistedTelemetry: existingScratchpad?.telemetry,
          startTelemetryScope: false,
          persistScratchpad:
            decision.resolvedMode !== "native" ||
            decision.activatedCapabilities.length > 0 ||
            hasExistingAdaptiveState ||
            hasExistingScratchpadState ||
            hasExistingChecklistState,
          initialContextInjectionBytes: 0,
          usageSaverSettings,
          telemetryMonitor: input.telemetryMonitor,
        };
        return {
          decision,
          instructionOptions,
          teamContext: undefined,
          adaptiveContextNote: undefined,
          loadFreshSessionOrientation: makeFreshSessionOrientationLoader(decision),
          loadFreshSoloWorkspaceContext: input.makeFreshSoloWorkspaceContextLoader(decision),
          isSoloWorkspaceRoute: true,
          pendingAdaptiveCommit,
        };
      }

      if (adaptiveSettings.executionMode === "native") {
        const decision = evaluateAdaptiveExecution({
          prompt: effectiveMessageText,
          settings: adaptiveSettings,
          usageSaver: usageSaverSettings,
          providerCapabilities,
          runtimeMode: resolvedRuntimePolicy.runtimeMode,
          maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
          interactionMode: resolvedRuntimePolicy.interactionMode,
          telemetry: deltaTelemetry,
          decidedAt: nowIso,
        });
        const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
        const pendingAdaptiveCommit: PendingAdaptiveCommit = {
          scopeKey,
          teamThreadId,
          decision,
          lastTransitionTurnCount: inMemoryState?.lastTransitionTurnCount ?? 0,
          consecutiveCalmTurns: 0,
          rawTelemetry,
          counterObservation,
          existingPersistedTelemetry: existingScratchpad?.telemetry,
          startTelemetryScope: false,
          persistScratchpad:
            hasExistingAdaptiveState || hasExistingScratchpadState || hasExistingChecklistState,
          initialContextInjectionBytes: 0,
          usageSaverSettings,
          telemetryMonitor: input.telemetryMonitor,
        };
        return {
          decision,
          instructionOptions,
          teamContext: undefined,
          adaptiveContextNote: undefined,
          loadFreshSessionOrientation: undefined,
          pendingAdaptiveCommit,
        };
      }

      if (input.activeTeamSlot != null && priorDecision.resolvedMode !== "team") {
        const decision = evaluateAdaptiveExecution({
          prompt: effectiveMessageText,
          settings: {
            ...adaptiveSettings,
            executionMode: "team" as const,
          },
          usageSaver: usageSaverSettings,
          providerCapabilities,
          runtimeMode: resolvedRuntimePolicy.runtimeMode,
          maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
          interactionMode: resolvedRuntimePolicy.interactionMode,
          signalHints: {
            hasExistingScratchpadState,
            hasExistingChecklistState,
            activeChecklistItemCount,
            scratchpadEntryCount: existingScratchpad?.entries?.length ?? 0,
          },
          telemetry: deltaTelemetry,
          decidedAt: nowIso,
        });
        const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
        let teamContext: string | undefined;
        let preinjectedLessons: PreinjectedLessons | undefined;
        let teamContextSimMemory: ReadonlyArray<SimMemoryInjectedRef> = [];
        if (decision.resolvedMode === "team") {
          const root = yield* input.resolveTargetRoot(effectiveMessageText);
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          const selection = yield* input.loadTeamEntryContext({
            decision,
            task: effectiveMessageText,
            root,
            teamScope,
          });
          teamContext = selection.text;
          preinjectedLessons = selection.preinjectedLessons;
          teamContextSimMemory = selection.selectedSimMemory;
        }
        const pendingAdaptiveCommit: PendingAdaptiveCommit = {
          scopeKey,
          teamThreadId,
          decision,
          lastTransitionTurnCount: currentTurnCount,
          consecutiveCalmTurns: 0,
          rawTelemetry,
          counterObservation,
          existingPersistedTelemetry: existingScratchpad?.telemetry,
          startTelemetryScope: true,
          persistScratchpad:
            decision.resolvedMode !== "native" ||
            decision.activatedCapabilities.length > 0 ||
            hasExistingAdaptiveState ||
            hasExistingScratchpadState ||
            hasExistingChecklistState,
          initialContextInjectionBytes: teamContext !== undefined ? utf8ByteLength(teamContext) : 0,
          usageSaverSettings,
          telemetryMonitor: input.telemetryMonitor,
        };
        return {
          decision,
          instructionOptions,
          teamContext,
          teamContextSimMemory,
          preinjectedLessons,
          adaptiveContextNote: undefined,
          ...(decision.resolvedMode !== "team"
            ? { loadFreshSessionOrientation: makeFreshSessionOrientationLoader(decision) }
            : {}),
          pendingAdaptiveCommit,
        };
      }

      let effectiveTransitionSettings = adaptiveSettings;
      if (priorDecision.resolvedMode === "team") {
        const teamSettings =
          input.activeTeamSlot != null
            ? { ...adaptiveSettings, executionMode: "team" as const }
            : adaptiveSettings;
        const runtimeEligible =
          (providerCapabilities.subagents.supportsSubagents ||
            providerCapabilities.tools.supportsMcpTools) &&
          !(
            (resolvedRuntimePolicy.maxRuntimeMode === "approval-required" ||
              resolvedRuntimePolicy.runtimeMode === "approval-required") &&
            providerCapabilities.approvals.approvalsCanOriginateFromSubagents === false
          );
        const modeAllowsTeam =
          teamSettings.executionMode === "team" ||
          (teamSettings.executionMode === "auto" &&
            teamSettings.capabilities.teamPolicy !== "disabled") ||
          (teamSettings.executionMode === "manual" &&
            teamSettings.capabilities.teamPolicy === "enabled");
        if (!runtimeEligible || !modeAllowsTeam) {
          const revalidated = evaluateAdaptiveExecution({
            prompt: effectiveMessageText,
            settings: teamSettings,
            usageSaver: usageSaverSettings,
            providerCapabilities,
            runtimeMode: resolvedRuntimePolicy.runtimeMode,
            maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
            interactionMode: resolvedRuntimePolicy.interactionMode,
            signalHints: {
              hasExistingScratchpadState,
              hasExistingChecklistState,
              activeChecklistItemCount,
              scratchpadEntryCount: existingScratchpad?.entries?.length ?? 0,
            },
            telemetry: deltaTelemetry,
            decidedAt: nowIso,
          });
          const deactivatedCapabilities = priorDecision.activatedCapabilities.filter(
            (cap) => !revalidated.activatedCapabilities.includes(cap),
          );
          const downgradeTransition: ExecutionModeTransition = {
            fromMode: priorDecision.resolvedMode,
            toMode: revalidated.resolvedMode,
            direction: revalidated.resolvedMode === "native" ? "deescalate" : "reconfigure",
            rationaleSummary: revalidated.rationaleSummary,
            reasonCodes: revalidated.reasonCodes,
            activatedCapabilities: revalidated.activatedCapabilities,
            ...(deactivatedCapabilities.length > 0 ? { deactivatedCapabilities } : {}),
            releasedRoles: priorDecision.recommendedRoles ?? [],
            transitionedAt: nowIso,
            turnId: String(run.id),
          };
          const instructionOptions = adaptiveInstructionOptionsFromDecision(revalidated);
          const pendingAdaptiveCommit: PendingAdaptiveCommit = {
            scopeKey,
            teamThreadId,
            decision: revalidated,
            lastTransitionTurnCount: currentTurnCount,
            consecutiveCalmTurns: 0,
            rawTelemetry,
            counterObservation,
            existingPersistedTelemetry: existingScratchpad?.telemetry,
            modeTransition: downgradeTransition,
            startTelemetryScope: true,
            persistScratchpad: true,
            initialContextInjectionBytes: 0,
            usageSaverSettings,
            telemetryMonitor: input.telemetryMonitor,
          };
          return {
            decision: revalidated,
            instructionOptions,
            teamContext: undefined,
            adaptiveContextNote: undefined,
            loadFreshSessionOrientation: makeFreshSessionOrientationLoader(revalidated),
            pendingAdaptiveCommit,
          };
        }
        effectiveTransitionSettings = teamSettings;
      }

      const transitionResult = evaluateInFlightTransition({
        currentDecision: priorDecision,
        settings: effectiveTransitionSettings,
        usageSaver: usageSaverSettings,
        providerCapabilities,
        runtimeMode: resolvedRuntimePolicy.runtimeMode,
        maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
        interactionMode: resolvedRuntimePolicy.interactionMode,
        signals: mergedSignals,
        telemetry: deltaTelemetry,
        ...(contextOccupancyRatio !== undefined ? { contextOccupancyRatio } : {}),
        discoveredDependencyCount,
        activeChecklistItemCount,
        remainingChecklistItemCount: activeChecklistItemCount,
        blockedChecklistItemCount,
        verificationFailureCount: recentVerificationFailures,
        turnsSinceLastTransition,
        turnId: String(run.id),
        transitionedAt: nowIso,
      });

      const decision = transitionResult.nextDecision;
      const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
      const retainedPolicyChanged =
        decision.resolvedMode !== priorDecision.resolvedMode ||
        decision.requestedMode !== priorDecision.requestedMode ||
        !sameCapabilityList(decision.activatedCapabilities, priorDecision.activatedCapabilities) ||
        decision.maxParallelAgents !== priorDecision.maxParallelAgents ||
        decision.usageSaverMode !== priorDecision.usageSaverMode ||
        (decision.recommendedRoles ?? []).length !==
          (priorDecision.recommendedRoles ?? []).length ||
        (decision.recommendedRoles ?? []).some(
          (role, index) => role !== (priorDecision.recommendedRoles ?? [])[index],
        );

      if (transitionResult.shouldTransition && transitionResult.transition !== null) {
        const { adaptiveContextNote } = yield* prepareBoundedTransitionContext(
          decision,
          transitionResult.transition,
        );
        const pendingAdaptiveCommit: PendingAdaptiveCommit = {
          scopeKey,
          teamThreadId,
          decision,
          lastTransitionTurnCount: currentTurnCount,
          consecutiveCalmTurns: 0,
          rawTelemetry,
          counterObservation,
          existingPersistedTelemetry: existingScratchpad?.telemetry,
          modeTransition: transitionResult.transition,
          startTelemetryScope: true,
          persistScratchpad: true,
          initialContextInjectionBytes:
            adaptiveContextNote === undefined ? 0 : utf8ByteLength(adaptiveContextNote),
          usageSaverSettings,
          telemetryMonitor: input.telemetryMonitor,
        };
        return {
          decision,
          instructionOptions,
          teamContext: undefined,
          adaptiveContextNote,
          loadFreshSessionOrientation: undefined,
          loadFreshSoloWorkspaceContext: input.makeFreshSoloWorkspaceContextLoader(decision),
          pendingAdaptiveCommit,
        };
      }

      const hasPersistableState =
        decision.resolvedMode !== "native" ||
        decision.activatedCapabilities.length > 0 ||
        hasExistingAdaptiveState ||
        hasExistingScratchpadState ||
        hasExistingChecklistState;
      const persistScratchpad =
        hasPersistableState &&
        (retainedPolicyChanged ||
          hasFreshCounterDelta ||
          reportingTelemetry.directTokens > 0 ||
          reportingTelemetry.coordinationOverheadTokens > 0 ||
          reportingTelemetry.contextInjectionBytes > 0 ||
          reportingTelemetry.recoveryCount > 0);
      const pendingAdaptiveCommit: PendingAdaptiveCommit = {
        scopeKey,
        teamThreadId,
        decision,
        lastTransitionTurnCount: inMemoryState?.lastTransitionTurnCount ?? 0,
        consecutiveCalmTurns: inMemoryState?.consecutiveCalmTurns ?? 0,
        rawTelemetry,
        counterObservation,
        existingPersistedTelemetry: existingScratchpad?.telemetry,
        startTelemetryScope: false,
        persistScratchpad,
        hasPersistableState,
        initialContextInjectionBytes: 0,
        usageSaverSettings,
        telemetryMonitor: input.telemetryMonitor,
      };
      return {
        decision,
        instructionOptions,
        teamContext: undefined,
        adaptiveContextNote: undefined,
        loadFreshSessionOrientation: makeFreshSessionOrientationLoader(decision),
        loadFreshSoloWorkspaceContext: input.makeFreshSoloWorkspaceContextLoader(decision),
        pendingAdaptiveCommit,
      };
    });

    const evaluateAdaptiveTurnContext = Effect.fn(
      "ProviderTurnStartService.evaluateAdaptiveTurnContext",
    )(function* (input: {
      readonly projection: Pick<
        OrchestrationV2ThreadProjection,
        "thread" | "runs" | "attempts" | "providerTurns" | "messages"
      >;
      readonly run: OrchestrationV2Run;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      readonly providerMessage: OrchestrationV2ThreadProjection["messages"][number];
      readonly firstUserMessage: OrchestrationV2ThreadProjection["messages"][number] | undefined;
      readonly resolvedRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
      readonly isTurnOne: boolean;
      readonly telemetryMonitor: ExecutionTelemetryMonitor.ExecutionTelemetryMonitor["Service"];
      readonly isStartingAttempt: () => Effect.Effect<boolean, unknown>;
      readonly reserveSessionCheckoutBytes?:
        | ((ceilingBytes: number | undefined) => Effect.Effect<number>)
        | undefined;
    }) {
      const { projection, run, providerThread, session, providerMessage, resolvedRuntimePolicy } =
        input;
      const projectLookup = yield* projects.getById(projection.thread.projectId).pipe(
        Effect.map((option) => ({
          resolved: true as const,
          project: Option.getOrUndefined(option),
        })),
        Effect.orElseSucceed(() => ({ resolved: false as const, project: undefined })),
      );
      const project = projectLookup.project;
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const resolvedProjectSettings =
        settings === undefined
          ? undefined
          : resolveProjectSettings(settings, projection.thread.projectId, project).settings;
      const adaptiveSettings =
        resolvedProjectSettings?.adaptiveExecution ?? DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
      const usageSaverSettings =
        resolvedProjectSettings?.usageSaver ??
        adaptiveSettings.usageSaver ??
        DEFAULT_USAGE_SAVER_SETTINGS;
      const capabilityInfo = yield* resolveValidatedCapabilitiesForTurn({
        providerInstanceId: run.providerInstanceId,
        modelSelection: run.modelSelection,
        cwd: resolvedRuntimePolicy.cwd,
        fallbackCapabilities: session.providerSession.capabilities,
      });
      const providerCapabilities = capabilityInfo.capabilities;
      const knownModelWindow =
        session.getModelContextWindow?.(run.modelSelection, resolvedRuntimePolicy.cwd) ??
        capabilityInfo.effectiveContextWindowTokens;
      const existingScratchpad = yield* readExistingTeamScratchpad(projection.thread.id);
      const teamThreadId = existingScratchpad?.teamThreadId ?? projection.thread.id;
      const scopeKey = String(teamThreadId);
      const hasExistingScratchpadState =
        (existingScratchpad?.entries?.length ?? 0) > 0 || (existingScratchpad?.totalBytes ?? 0) > 0;
      const hasExistingChecklistState = (existingScratchpad?.checklist.length ?? 0) > 0;
      const hasExistingAdaptiveState =
        existingScratchpad?.adaptiveDecision !== undefined ||
        (existingScratchpad?.modeTransitions !== undefined &&
          existingScratchpad.modeTransitions.length > 0) ||
        existingScratchpad?.telemetry !== undefined;

      const priorDecisionForTelemetry =
        getThreadAdaptiveState(scopeKey)?.decision ?? existingScratchpad?.adaptiveDecision;
      const isTeamOrchestratorThread =
        priorDecisionForTelemetry?.resolvedMode === "team" ||
        projection.thread.agentRoles !== undefined ||
        projection.thread.agentRoleAssignments !== undefined;

      for (const completedTurn of projection.providerTurns) {
        if (
          completedTurn.status === "completed" &&
          !ProviderAdapter.isPromptUnsent(completedTurn)
        ) {
          yield* input.telemetryMonitor.recordProviderTurnUsage({
            scopeKey,
            isRoot: true,
            ...(isTeamOrchestratorThread ? { role: "orchestrator" } : {}),
            turn: completedTurn,
          });
        }
      }

      const effectiveMessageText = providerMessage.teamRequestText ?? providerMessage.text;
      const activeTeamSlot =
        providerMessage.acceptedTeamSteer !== undefined
          ? providerMessage.acceptedTeamSteer.slot
          : providerMessage.teamSlot;

      const boundRunRoot = boundRunWorkspaceRoot(projection.runs);
      const boundRoot = boundRunRoot ?? undefined;
      const earliestPreparedRun = earliestWorkspacePreparedRun(projection.runs);
      const hasProvenDefaultWorkspaceRoot =
        activeTeamSlot !== undefined &&
        boundRunRoot === null &&
        earliestPreparedRun?.workspacePreparation?.type === "root" &&
        earliestPreparedRun.workspacePreparation.root === undefined &&
        project !== undefined &&
        earliestPreparedRun.lessonRootBinding?.projectId === projection.thread.projectId &&
        earliestPreparedRun.lessonRootBinding.root === project.workspaceRoot;
      const boundWorkspaceRoot = resolveBoundSoloWorkspaceRoot({
        worktreePath: projection.thread.worktreePath,
        boundRunRoot: hasProvenDefaultWorkspaceRoot ? undefined : boundRunRoot,
        projectWorkspaceRoot: project?.workspaceRoot,
        worktreesDir: serverConfig.worktreesDir,
        privateRoots: [serverConfig.stateDir, serverConfig.secretsDir],
      });
      const lessonRootBindingForRoot = (root: string | undefined) =>
        provenLessonRootBinding(projection.runs, projection.thread.projectId, root);
      const resolveTargetRoot = Effect.fn("ProviderTurnStartService.resolveTargetRoot")(function* (
        taskText: string,
      ) {
        return resolveWorkspaceTargetRoot({
          task: taskText,
          worktreeRoot: projection.thread.worktreePath,
          boundRoot,
          projectRoot: project?.workspaceRoot,
          additionalRoots: resolvedProjectSettings?.additionalWorkspaceRoots,
          homeRoot: yield* HostProcess.HomeDirectory,
          allowHomeFallback: projectLookup.resolved,
        });
      });

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const counterObservation = yield* input.telemetryMonitor.observeAdaptiveCounters(scopeKey);
      const rawTelemetry = counterObservation.snapshot;
      const verificationFailDelta = counterObservation.verificationFailDelta;
      const repeatedFileReadDelta = counterObservation.repeatedFileReadDelta;
      const reportingTelemetry = mergeTelemetrySnapshotsWithDeltas(
        rawTelemetry,
        existingScratchpad?.telemetry,
        {
          repeatedFileReadCount: repeatedFileReadDelta,
          verificationFailCount: verificationFailDelta,
        },
      );
      const deltaTelemetry: ExecutionTelemetrySnapshot = {
        ...reportingTelemetry,
        contextInjectionBytes: 0,
        verificationFailCount: verificationFailDelta,
        repeatedFileReadCount: repeatedFileReadDelta,
      };

      const makeFreshSessionOrientationLoader = (targetDecision: AdaptiveExecutionDecision) =>
        isSoloOrientationEligible(targetDecision)
          ? (usedBytes = 0) =>
              Effect.gen(function* () {
                if (!(yield* input.isStartingAttempt())) return undefined;
                const byteBudget = resolveAdaptiveContextByteBudget({
                  resolvedMode: targetDecision.resolvedMode,
                  activatedCapabilities: targetDecision.activatedCapabilities,
                  usageSaver: usageSaverSettings,
                  ...(knownModelWindow !== undefined
                    ? { contextWindowTokens: knownModelWindow }
                    : {}),
                });
                const remainingBudget = Math.max(0, byteBudget - usedBytes);
                if (remainingBudget <= 64) return undefined;
                const scratchpadRoot = targetDecision.activatedCapabilities.includes("scratchpad")
                  ? yield* resolveTargetRoot(effectiveMessageText)
                  : undefined;
                const teamScope = yield* teamScratchpadScope(teamThreadId);
                const loaded = yield* loadSelectiveModeContext({
                  decision: targetDecision,
                  teamScope,
                  taskText: effectiveMessageText,
                  scratchpadRoot,
                  boundWorkspaceRoot,
                  maxBytes: remainingBudget,
                });
                if (loaded === undefined) return undefined;
                const { note, isWorkspaceRootOnly } = loaded;
                const contextInjectionBytes = utf8ByteLength(note);
                const recordTelemetry = Effect.fn(
                  "ProviderTurnStartService.recordFreshOrientationTelemetry",
                )(
                  function* () {
                    if (!(yield* input.isStartingAttempt())) return;
                    const postInjection = yield* input.telemetryMonitor.recordContextInjection({
                      scopeKey,
                      bytes: contextInjectionBytes,
                    });
                    yield* recordAdaptiveStateToScratchpadStore(teamScope, {
                      adaptiveDecision: targetDecision,
                      resolveTelemetry: Effect.fn(
                        "ProviderTurnStartService.resolveFreshOrientationTelemetry",
                      )(function* (persistedTelemetry) {
                        const pendingDeltas = yield* counterObservation.readPendingDeltas();
                        const telemetry = mergeTelemetrySnapshotsWithDeltas(
                          {
                            ...rawTelemetry,
                            contextInjectionBytes: postInjection.contextInjectionBytes,
                          },
                          persistedTelemetry ?? existingScratchpad?.telemetry,
                          pendingDeltas,
                        );
                        return {
                          telemetry,
                          onPublished: () => counterObservation.acknowledge(),
                        };
                      }),
                    }).pipe(
                      Effect.catchCauseIf(
                        (cause) => !Cause.hasInterruptsOnly(cause),
                        () => Effect.void,
                      ),
                    );
                  },
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.provideService(ServerConfig.ServerConfig, serverConfig),
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    () => Effect.void,
                  ),
                );
                return { note, isWorkspaceRootOnly, contextInjectionBytes, recordTelemetry };
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ServerConfig.ServerConfig, serverConfig),
              )
          : undefined;

      const makeFreshSoloWorkspaceContextLoader = (targetDecision: AdaptiveExecutionDecision) => {
        const isSoloEligible =
          activeTeamSlot === null &&
          adaptiveSettings.executionMode !== "native" &&
          targetDecision.resolvedMode !== "team";
        const isNamedTeamEligible =
          activeTeamSlot != null &&
          adaptiveSettings.executionMode !== "native" &&
          targetDecision.resolvedMode === "team";
        if (!isSoloEligible && !isNamedTeamEligible) return undefined;
        return (usedBytes = 0) =>
          Effect.gen(function* () {
            if (!(yield* input.isStartingAttempt())) return undefined;
            if (boundWorkspaceRoot === undefined) return undefined;
            const tightTotalCap = resolveAdaptiveContextCeilingBytes({
              usageSaver: usageSaverSettings,
              ...(knownModelWindow !== undefined ? { contextWindowTokens: knownModelWindow } : {}),
            });
            const availableBytes =
              tightTotalCap === undefined
                ? undefined
                : Math.max(0, tightTotalCap - Math.max(0, usedBytes));
            const loadSelection = (maxBytes: number) =>
              provideLessonSeedStorage(
                loadSimContext(
                  isNamedTeamEligible
                    ? {
                        root: boundWorkspaceRoot,
                        lessonRootBinding: lessonRootBindingForRoot(boundWorkspaceRoot),
                        providerInstanceId: run.providerInstanceId,
                        model: run.modelSelection.model,
                        domain: inferSimMemoryDomain({
                          task: effectiveMessageText,
                          role: "orchestrator",
                        }),
                        task: effectiveMessageText,
                        role: "orchestrator",
                        adaptiveDecision: targetDecision,
                        skipTelemetry: true,
                        maxBytes,
                      }
                    : {
                        root: boundWorkspaceRoot,
                        lessonRootBinding: lessonRootBindingForRoot(boundWorkspaceRoot),
                        providerInstanceId: run.providerInstanceId,
                        model: run.modelSelection.model,
                        domain: inferSimMemoryDomain({ task: effectiveMessageText }),
                        task: effectiveMessageText,
                        solo: true,
                        maxBytes,
                      },
                ),
              ).pipe(Effect.catchCause(() => Effect.undefined));
            const workspaceMaxBytes = resolveSoloWorkspaceContextMaxBytes({
              usageSaver: usageSaverSettings,
              contextWindowTokens: knownModelWindow,
              usedBytes,
              includeGuidanceOverhead: false,
            });
            if (workspaceMaxBytes <= 0) return undefined;
            let selection = yield* loadSelection(workspaceMaxBytes);
            if (
              selection?.text === undefined ||
              !hasPreinjectedWorkspaceContextTag(selection.text)
            ) {
              return undefined;
            }
            if (!(yield* input.isStartingAttempt())) return undefined;
            const needsGuidanceFor = (text: string) =>
              !text.startsWith(PREINJECTED_ROOT_CONTEXT_GUIDANCE) &&
              /(?:^|\n)### (?:AGENTS\.md|Skills \(|Lessons \()/m.test(text);
            let needsGuidance = needsGuidanceFor(selection.text);
            if (
              needsGuidance &&
              availableBytes !== undefined &&
              utf8ByteLength(PREINJECTED_ROOT_CONTEXT_GUIDANCE) +
                2 +
                utf8ByteLength(selection.text) >
                availableBytes
            ) {
              const guidedMaxBytes = resolveSoloWorkspaceContextMaxBytes({
                usageSaver: usageSaverSettings,
                contextWindowTokens: knownModelWindow,
                usedBytes,
                includeGuidanceOverhead: true,
              });
              if (guidedMaxBytes <= 0) {
                return undefined;
              }
              selection = yield* loadSelection(guidedMaxBytes);
              if (
                selection?.text === undefined ||
                !hasPreinjectedWorkspaceContextTag(selection.text)
              ) {
                return undefined;
              }
              if (!(yield* input.isStartingAttempt())) return undefined;
              needsGuidance = needsGuidanceFor(selection.text);
            }
            const rendered = needsGuidance
              ? `${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n${selection.text}`
              : selection.text;
            if (availableBytes !== undefined && utf8ByteLength(rendered) > availableBytes) {
              return undefined;
            }
            const offset = needsGuidance ? PREINJECTED_ROOT_CONTEXT_GUIDANCE.length + 2 : 0;
            return {
              ...selection,
              text: rendered,
              ...(selection.selectedSimMemorySpans === undefined || offset === 0
                ? {}
                : {
                    selectedSimMemorySpans: selection.selectedSimMemorySpans.map((span) => ({
                      ...span,
                      startOffset: span.startOffset + offset,
                      endOffset: span.endOffset + offset,
                    })),
                  }),
            };
          });
      };

      const loadTeamEntryContext = Effect.fn("ProviderTurnStartService.loadTeamEntryContext")(
        function* (entryInput: {
          readonly decision: AdaptiveExecutionDecision;
          readonly task: string;
          readonly root: string | undefined;
          readonly teamScope: TeamScratchpadScope;
        }) {
          const trackingRestricted =
            adaptiveSettings.capabilities.scratchpadPolicy === "disabled" ||
            adaptiveSettings.capabilities.checklistPolicy === "disabled" ||
            (adaptiveSettings.executionMode === "manual" &&
              (adaptiveSettings.capabilities.scratchpadPolicy !== "enabled" ||
                adaptiveSettings.capabilities.checklistPolicy !== "enabled"));
          const hardCeiling = resolveAdaptiveContextCeilingBytes({
            usageSaver: usageSaverSettings,
            ...(knownModelWindow != null ? { contextWindowTokens: knownModelWindow } : {}),
          });
          const checkoutOverheadBytes =
            boundWorkspaceRoot === undefined || input.reserveSessionCheckoutBytes === undefined
              ? 0
              : yield* input.reserveSessionCheckoutBytes(hardCeiling);
          const effectiveHardCeiling =
            hardCeiling === undefined
              ? undefined
              : Math.max(0, hardCeiling - checkoutOverheadBytes);
          if (!trackingRestricted) {
            const unrestricted = yield* provideLessonSeedStorage(
              loadSimContext({
                root: entryInput.root,
                lessonRootBinding: lessonRootBindingForRoot(entryInput.root),
                providerInstanceId: run.providerInstanceId,
                model: run.modelSelection.model,
                domain: inferSimMemoryDomain({ task: entryInput.task, role: "orchestrator" }),
                task: entryInput.task,
                role: "orchestrator",
                teamScope: entryInput.teamScope,
                adaptiveDecision: entryInput.decision,
                usageSaver: usageSaverSettings,
                ...(knownModelWindow != null ? { contextWindowTokens: knownModelWindow } : {}),
                skipTelemetry: true,
              }),
            );
            if (
              effectiveHardCeiling === undefined ||
              unrestricted.text === undefined ||
              utf8ByteLength(unrestricted.text) <= effectiveHardCeiling
            ) {
              return unrestricted;
            }
          }
          const emptyTeamSelection: PreinjectedRootContextSelection = {
            text: undefined,
            selectedSimMemory: [],
          };
          if (effectiveHardCeiling !== undefined && effectiveHardCeiling <= 0) {
            return emptyTeamSelection;
          }
          const rawSelectiveBudget = resolveAdaptiveContextByteBudget({
            resolvedMode: entryInput.decision.resolvedMode,
            activatedCapabilities: entryInput.decision.activatedCapabilities,
            usageSaver: usageSaverSettings,
            ...(knownModelWindow != null ? { contextWindowTokens: knownModelWindow } : {}),
            baseBudgetBytes: 4_096,
          });
          const selectiveBudget =
            effectiveHardCeiling === undefined
              ? rawSelectiveBudget
              : Math.min(effectiveHardCeiling, rawSelectiveBudget);
          const rawSelectiveNote = (yield* provideLessonSeedStorage(
            loadSelectiveModeContext({
              decision: entryInput.decision,
              teamScope: entryInput.teamScope,
              taskText: entryInput.task,
              scratchpadRoot: entryInput.decision.activatedCapabilities.includes("scratchpad")
                ? entryInput.root
                : undefined,
              boundWorkspaceRoot,
              maxBytes: selectiveBudget,
            }),
          ))?.note;
          const selectiveNote =
            rawSelectiveNote !== undefined &&
            (effectiveHardCeiling === undefined ||
              utf8ByteLength(rawSelectiveNote) <= effectiveHardCeiling)
              ? rawSelectiveNote
              : undefined;
          const selectiveBytes = selectiveNote === undefined ? 0 : utf8ByteLength(selectiveNote);
          const separatorBytes = selectiveNote === undefined ? 0 : 2;
          const guidanceOverheadBytes = utf8ByteLength(PREINJECTED_ROOT_CONTEXT_GUIDANCE) + 2;
          const maxWorkspaceBlockBytes =
            effectiveHardCeiling === undefined
              ? undefined
              : Math.max(0, effectiveHardCeiling - selectiveBytes - separatorBytes);
          const workspaceMaxBytes =
            maxWorkspaceBlockBytes === undefined
              ? undefined
              : Math.min(
                  DELEGATED_ROOT_CONTEXT_MAX_BYTES,
                  Math.max(0, maxWorkspaceBlockBytes - guidanceOverheadBytes),
                );
          const workspaceSelection: PreinjectedRootContextSelection =
            entryInput.root === undefined ||
            (workspaceMaxBytes !== undefined && workspaceMaxBytes <= 0)
              ? emptyTeamSelection
              : yield* provideLessonSeedStorage(
                  loadSimContext({
                    root: entryInput.root,
                    lessonRootBinding: lessonRootBindingForRoot(entryInput.root),
                    providerInstanceId: run.providerInstanceId,
                    model: run.modelSelection.model,
                    domain: inferSimMemoryDomain({ task: entryInput.task, role: "orchestrator" }),
                    task: entryInput.task,
                    role: "orchestrator",
                    adaptiveDecision: entryInput.decision,
                    usageSaver: usageSaverSettings,
                    ...(knownModelWindow != null ? { contextWindowTokens: knownModelWindow } : {}),
                    ...(workspaceMaxBytes !== undefined ? { maxBytes: workspaceMaxBytes } : {}),
                    skipTelemetry: true,
                  }),
                );
          const hasWorkspaceText =
            workspaceSelection.text !== undefined && workspaceSelection.text.length > 0;
          const hasGuidance =
            hasWorkspaceText &&
            workspaceSelection.text!.startsWith(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
          const rawWorkspaceBlock = hasWorkspaceText
            ? hasGuidance
              ? workspaceSelection.text!
              : `${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n${workspaceSelection.text!}`
            : undefined;
          const workspaceBlockFits =
            rawWorkspaceBlock !== undefined &&
            (maxWorkspaceBlockBytes === undefined ||
              utf8ByteLength(rawWorkspaceBlock) <= maxWorkspaceBlockBytes);
          const workspaceBlock = workspaceBlockFits ? rawWorkspaceBlock : undefined;
          const guidanceOffset =
            workspaceBlockFits && !hasGuidance ? PREINJECTED_ROOT_CONTEXT_GUIDANCE.length + 2 : 0;
          const renderedText =
            [workspaceBlock, selectiveNote].filter(Boolean).join("\n\n") || undefined;
          if (!workspaceBlockFits) {
            return {
              text: renderedText,
              selectedSimMemory: [],
            } satisfies PreinjectedRootContextSelection;
          }
          return {
            ...workspaceSelection,
            text: renderedText,
            ...(workspaceSelection.selectedSimMemorySpans === undefined || guidanceOffset === 0
              ? {}
              : {
                  selectedSimMemorySpans: workspaceSelection.selectedSimMemorySpans.map((span) => ({
                    ...span,
                    startOffset: span.startOffset + guidanceOffset,
                    endOffset: span.endOffset + guidanceOffset,
                  })),
                }),
          };
        },
      );

      const adaptiveContextCeilingBytes = resolveAdaptiveContextCeilingBytes({
        usageSaver: usageSaverSettings,
        ...(knownModelWindow != null ? { contextWindowTokens: knownModelWindow } : {}),
      });

      if (input.isTurnOne) {
        const effectiveRoles = normalizeAgentRoles(
          projection.thread.agentRoles ??
            resolvedProjectSettings?.agentRoles ??
            DEFAULT_AGENT_ROLES,
        );
        const defaultOrchestratorPrompt = DEFAULT_AGENT_ROLES.find(
          (role) => role.id === "orchestrator",
        )?.prompt;
        const configuredOrchestratorPrompt = effectiveRoles.find(
          (role) => role.id === "orchestrator",
        )?.prompt;
        const teamRequest =
          activeTeamSlot === null
            ? undefined
            : (providerMessage.teamRequestText ??
              initialAgentTeamRequest(providerMessage.text, {
                hasLaunchAssignments:
                  projection.thread.agentRoleAssignments?.orchestrator !== undefined,
                customOrchestratorPrompt:
                  configuredOrchestratorPrompt !== defaultOrchestratorPrompt
                    ? configuredOrchestratorPrompt
                    : undefined,
              }));
        const explicitNamedTeam =
          activeTeamSlot != null && adaptiveSettings.executionMode !== "native";
        const effectiveTurnOneSettings =
          activeTeamSlot === null
            ? resolveSoloExecutionSettings(adaptiveSettings)
            : explicitNamedTeam ||
                (teamRequest !== undefined && adaptiveSettings.executionMode === "auto")
              ? { ...adaptiveSettings, executionMode: "team" as const }
              : adaptiveSettings;
        const rawDecision = evaluateAdaptiveExecution({
          prompt: teamRequest ?? effectiveMessageText,
          settings: effectiveTurnOneSettings,
          usageSaver: usageSaverSettings,
          providerCapabilities,
          runtimeMode: resolvedRuntimePolicy.runtimeMode,
          maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
          interactionMode: resolvedRuntimePolicy.interactionMode,
          signalHints: {
            hasExistingScratchpadState,
            hasExistingChecklistState,
            activeChecklistItemCount:
              existingScratchpad?.checklist.filter((item) => item.status !== "completed").length ??
              0,
            scratchpadEntryCount: existingScratchpad?.entries?.length ?? 0,
          },
          telemetry: deltaTelemetry,
          decidedAt: nowIso,
        });
        const decision =
          activeTeamSlot === null
            ? constrainSoloExecutionDecision(rawDecision, effectiveTurnOneSettings, {
                signals: rawDecision.signals,
                usageSaverMode: usageSaverSettings.mode,
                decidedAt: nowIso,
              })
            : rawDecision;
        const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
        const isPureNative =
          decision.resolvedMode === "native" && decision.activatedCapabilities.length === 0;
        if (activeTeamSlot === null) {
          const pendingAdaptiveCommit: PendingAdaptiveCommit = {
            scopeKey,
            teamThreadId,
            decision,
            lastTransitionTurnCount: 0,
            consecutiveCalmTurns: 0,
            rawTelemetry,
            counterObservation,
            existingPersistedTelemetry: existingScratchpad?.telemetry,
            startTelemetryScope: true,
            persistScratchpad:
              !isPureNative ||
              hasExistingAdaptiveState ||
              hasExistingScratchpadState ||
              hasExistingChecklistState,
            initialContextInjectionBytes: 0,
            usageSaverSettings,
            telemetryMonitor: input.telemetryMonitor,
          };
          return {
            decision,
            instructionOptions,
            teamContext: undefined,
            adaptiveContextNote: undefined,
            ...(!isPureNative
              ? { loadFreshSessionOrientation: makeFreshSessionOrientationLoader(decision) }
              : {}),
            loadFreshSoloWorkspaceContext: makeFreshSoloWorkspaceContextLoader(decision),
            isSoloWorkspaceRoute: true,
            boundWorkspaceRoot,
            activeTeamSlot,
            pendingAdaptiveCommit,
            adaptiveContextCeilingBytes,
          };
        }
        const byteBudget = resolveAdaptiveContextByteBudget({
          resolvedMode: decision.resolvedMode,
          activatedCapabilities: decision.activatedCapabilities,
          usageSaver: usageSaverSettings,
          ...(knownModelWindow != null ? { contextWindowTokens: knownModelWindow } : {}),
        });

        if (decision.resolvedMode === "team") {
          const task = teamRequest ?? effectiveMessageText;
          const root = yield* resolveTargetRoot(task);
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          const {
            text: teamContext,
            selectedSimMemory: teamContextSimMemory,
            preinjectedLessons,
          } = yield* loadTeamEntryContext({
            decision,
            task,
            root,
            teamScope,
          });
          const pendingAdaptiveCommit: PendingAdaptiveCommit = {
            scopeKey,
            teamThreadId,
            decision,
            lastTransitionTurnCount: 0,
            consecutiveCalmTurns: 0,
            rawTelemetry,
            counterObservation,
            existingPersistedTelemetry: existingScratchpad?.telemetry,
            startTelemetryScope: true,
            persistScratchpad: true,
            initialContextInjectionBytes:
              teamContext !== undefined ? utf8ByteLength(teamContext) : 0,
            usageSaverSettings,
            telemetryMonitor: input.telemetryMonitor,
          };
          return {
            decision,
            instructionOptions,
            teamContext,
            teamContextSimMemory,
            preinjectedLessons,
            adaptiveContextNote: undefined,
            boundWorkspaceRoot,
            activeTeamSlot,
            pendingAdaptiveCommit,
            adaptiveContextCeilingBytes,
          };
        }
        if (!isPureNative) {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          const scratchpadRoot = decision.activatedCapabilities.includes("scratchpad")
            ? yield* resolveTargetRoot(effectiveMessageText)
            : undefined;
          const checkoutOverheadBytes =
            boundWorkspaceRoot === undefined || input.reserveSessionCheckoutBytes === undefined
              ? 0
              : yield* input.reserveSessionCheckoutBytes(adaptiveContextCeilingBytes);
          const effectiveByteBudget = Math.max(0, byteBudget - checkoutOverheadBytes);
          const adaptiveContextNote =
            effectiveByteBudget <= 64
              ? undefined
              : (yield* loadSelectiveModeContext({
                  decision,
                  teamScope,
                  taskText: effectiveMessageText,
                  scratchpadRoot,
                  boundWorkspaceRoot,
                  maxBytes: effectiveByteBudget,
                }))?.note;
          const pendingAdaptiveCommit: PendingAdaptiveCommit = {
            scopeKey,
            teamThreadId,
            decision,
            lastTransitionTurnCount: 0,
            consecutiveCalmTurns: 0,
            rawTelemetry,
            counterObservation,
            existingPersistedTelemetry: existingScratchpad?.telemetry,
            startTelemetryScope: true,
            persistScratchpad: true,
            initialContextInjectionBytes:
              adaptiveContextNote !== undefined ? utf8ByteLength(adaptiveContextNote) : 0,
            usageSaverSettings,
            telemetryMonitor: input.telemetryMonitor,
          };
          return {
            decision,
            instructionOptions,
            teamContext: undefined,
            adaptiveContextNote,
            loadFreshSoloWorkspaceContext: makeFreshSoloWorkspaceContextLoader(decision),
            isSoloWorkspaceRoute: false,
            boundWorkspaceRoot,
            activeTeamSlot,
            pendingAdaptiveCommit,
            adaptiveContextCeilingBytes,
          };
        }
        const pendingAdaptiveCommit: PendingAdaptiveCommit = {
          scopeKey,
          teamThreadId,
          decision,
          lastTransitionTurnCount: 0,
          consecutiveCalmTurns: 0,
          rawTelemetry,
          counterObservation,
          existingPersistedTelemetry: existingScratchpad?.telemetry,
          startTelemetryScope: true,
          persistScratchpad:
            hasExistingAdaptiveState || hasExistingScratchpadState || hasExistingChecklistState,
          initialContextInjectionBytes: 0,
          usageSaverSettings,
          telemetryMonitor: input.telemetryMonitor,
        };
        return {
          decision,
          instructionOptions,
          teamContext: undefined,
          adaptiveContextNote: undefined,
          loadFreshSoloWorkspaceContext: makeFreshSoloWorkspaceContextLoader(decision),
          isSoloWorkspaceRoute: false,
          boundWorkspaceRoot,
          activeTeamSlot,
          pendingAdaptiveCommit,
          adaptiveContextCeilingBytes,
        };
      }

      const followUpResult = yield* evaluateFollowUpAdaptiveTransition({
        projection,
        run,
        providerThread,
        providerMessage,
        firstUserMessage: input.firstUserMessage,
        resolvedRuntimePolicy,
        adaptiveSettings,
        usageSaverSettings,
        providerCapabilities,
        knownModelWindow: knownModelWindow ?? undefined,
        existingScratchpad,
        teamThreadId,
        scopeKey,
        hasExistingScratchpadState,
        hasExistingChecklistState,
        hasExistingAdaptiveState,
        rawTelemetry,
        counterObservation,
        reportingTelemetry,
        deltaTelemetry,
        verificationFailDelta,
        repeatedFileReadDelta,
        nowIso,
        activeTeamSlot,
        telemetryMonitor: input.telemetryMonitor,
        resolveTargetRoot,
        boundWorkspaceRoot,
        isStartingAttempt: input.isStartingAttempt,
        lessonRootBindingForRoot,
        makeFreshSessionOrientationLoader,
        makeFreshSoloWorkspaceContextLoader,
        loadTeamEntryContext,
      });
      return {
        ...followUpResult,
        boundWorkspaceRoot,
        activeTeamSlot,
        adaptiveContextCeilingBytes,
      };
    });

    // Build draining callbacks outside startup scope so they cannot retain full thread history.
    const makeRunControls = (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: OrchestrationV2RunAttempt["id"];
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly runOrdinal: number;
      readonly worktreePath: string | null;
      readonly inheritedBackgroundTurnItems: ReturnType<
        typeof RunExecutionService.selectInheritedBackgroundTurnItems
      >;
    }) => {
      const isCurrentAttemptIn = (statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
        projectionStore
          .getRun(input.threadId, input.runId)
          .pipe(
            Effect.map(
              (run) => run?.activeAttemptId === input.attemptId && statuses.includes(run.status),
            ),
          );
      const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
        isCurrentAttemptIn([expectedStatus]);
      return {
        isCurrentAttemptInStatus,
        loadInheritedBackgroundTurnItems: () =>
          projectionStore.getRuntimeRecoveryProjection(input.threadId).pipe(
            Effect.map((current) =>
              RunExecutionService.selectInheritedBackgroundTurnItems({
                threadId: input.threadId,
                currentProviderThreadId: input.providerThreadId,
                currentRunOrdinal: input.runOrdinal,
                runs: current.runs,
                turnItems: current.turnItems,
              }),
            ),
            Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems)),
          ),
        shouldStartProviderTurn: () => isCurrentAttemptInStatus("running"),
        shouldFinalizeRun: () => isCurrentAttemptIn(["starting", "running"]),
        hasUnpairedRunInterruptRequest: () =>
          projectionStore
            .hasUnpairedRunInterruptRequest(
              input.threadId,
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-request",
              }),
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-result",
              }),
            )
            .pipe(Effect.catchCause(() => Effect.succeed(false))),
        hasWorkspaceMoved: () =>
          projectionStore.getRuntimeRecoveryProjection(input.threadId).pipe(
            Effect.map((current) => current.thread.worktreePath !== input.worktreePath),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        loadUnsettledWork: (threadId: ThreadId, nodeIds: ReadonlyArray<NodeId>) =>
          projectionStore
            .getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
              nodeIds,
              subagentIds: nodeIds,
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({ subagents: [], nodes: [], turnItems: [] }),
              }),
            ),
        loadRunInterruptReason: () =>
          projectionStore
            .getThreadRecords(input.threadId, ["turnItems"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemRunIds: [input.runId],
            })
            .pipe(
              Effect.map(({ turnItems }) => {
                const request = turnItems.find((item) => item.type === "run_interrupt_request");
                return request?.type === "run_interrupt_request" ? request.message : undefined;
              }),
              Effect.catchCause(() => Effect.undefined),
            ),
      };
    };

    const makeDeliverySession = (
      session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      startWithHandoffs: (
        input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact?: boolean,
      ) => ReturnType<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>,
    ) => {
      let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
      const start = (
        input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliver !== undefined) return deliver(input, compact);
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              deliver = undefined;
            }),
          ),
        );
      return {
        ...session,
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        ...(session.resumeTurn === undefined
          ? {}
          : {
              resumeTurn: (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
                start(ProviderAdapter.resumeTurnInput(input)),
            }),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
            }),
      };
    };

    const settleRunBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.settleBeforeStart")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly signal: string;
        readonly status: "completed" | "failed" | "queued";
        readonly now: DateTime.Utc;
        readonly startedAt?: DateTime.Utc;
        readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
        readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
        readonly item:
          | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
              "type" | "title" | "input" | "output" | "exitCode"
            >;
        readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
      }) {
        const { run, rootNode, attempt, turnItems, now, status } = input;
        const runId = run.id;
        const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
          threadId: run.threadId,
          runId,
          nodeId: rootNode.id,
          providerThreadId: input.itemProviderThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal:
            Math.max(
              0,
              ...turnItems.filter((item) => item.runId === runId).map((item) => item.ordinal),
            ) + 1,
          status: status === "queued" ? "failed" : status,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...input.item,
        };
        const eventPayloads = [
          { type: "turn-item.updated", payload: item },
          ...(status === "queued"
            ? [
                {
                  type: "run.updated" as const,
                  payload: { ...run, status, queuePosition: 1, queueHeld: true },
                },
              ]
            : [
                {
                  type: "run.updated" as const,
                  payload: { ...run, status, ...started, completedAt: now },
                },
                {
                  type: "run-attempt.updated" as const,
                  payload: { ...attempt, status, ...started, completedAt: now },
                },
                {
                  type: "node.updated" as const,
                  payload: { ...rootNode, status, ...started, completedAt: now },
                },
              ]),
          ...(input.providerThreadUpdate === undefined
            ? []
            : [
                {
                  type: "provider-thread.updated" as const,
                  payload: input.providerThreadUpdate,
                },
              ]),
        ] as const;
        const events = yield* Effect.forEach(eventPayloads, (event) =>
          Effect.gen(function* () {
            return {
              ...event,
              id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
              threadId: run.threadId,
              runId,
              nodeId: rootNode.id,
              providerInstanceId: input.providerInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        const written = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events,
        });
        // A steering restart that cannot start still ends a run whose earlier turns counted.
        if (written.committed && status !== "queued") {
          yield* turnAnalytics.runSettled({
            runId,
            status,
            completedAt: now,
            childrenRunning: false,
          });
        }
      },
    );

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly willRetry?: boolean;
      },
      captureStartingRun: (run: OrchestrationV2Run) => void,
      lease: { readonly worktree: string; readonly canonical: string } | null,
    ) {
      const { runId } = input;
      const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (run.status !== "starting") {
        return;
      }
      captureStartingRun(run);
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      // Older versions also stored subagent replies as history handoffs. Their
      // queued completion messages carry the results without a history budget.
      const subagentResultTransfers = new Set(
        projection.contextTransfers
          .filter((transfer) => transfer.type === "subagent_result")
          .map((transfer) => transfer.id),
      );
      const isLocalThreadHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        handoff.fromProviderThreadIds.length > 0 &&
        handoff.fromProviderThreadIds.every((id) =>
          projection.providerThreads.some((candidate) => candidate.id === id),
        );
      const isSettledLocalHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        (handoff.delivery?.status === "injected" || handoff.delivery?.status === "inline") &&
        isLocalThreadHandoff(handoff);
      const handoffIndexById = new Map(
        projection.contextHandoffs.map((handoff, index) => [handoff.id, index] as const),
      );
      const isCoveredByNewerSameRunSwitchSummary = (handoff: OrchestrationV2ContextHandoff) => {
        if (!isSettledLocalHandoff(handoff)) return false;
        const handoffIndex = handoffIndexById.get(handoff.id) ?? -1;
        return projection.contextHandoffs.some((candidate, candidateIndex) => {
          if (
            candidate.id === handoff.id ||
            candidate.status !== "ready" ||
            candidate.targetRunId !== run.id ||
            candidate.toProviderThreadId !== handoff.toProviderThreadId ||
            candidate.strategy !== "full_thread_summary" ||
            !isLocalThreadHandoff(candidate)
          ) {
            return false;
          }
          const isNewerOrPending =
            candidate.delivery === undefined ||
            candidate.delivery.status === "pending" ||
            candidateIndex > handoffIndex;
          return (
            isNewerOrPending &&
            candidate.coveredRunOrdinals.from <= handoff.coveredRunOrdinals.from &&
            candidate.coveredRunOrdinals.to >= handoff.coveredRunOrdinals.to
          );
        });
      };
      const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyProviderThread = false) =>
        handoff.status === "ready" &&
        ((handoff.targetRunId === run.id &&
          (anyProviderThread ||
            !isLocalThreadHandoff(handoff) ||
            (handoff.toProviderThreadId === run.providerThreadId &&
              !isCoveredByNewerSameRunSwitchSummary(handoff)))) ||
          ((anyProviderThread || handoff.toProviderThreadId === run.providerThreadId) &&
            projection.runs.some(
              (source) =>
                source.id === handoff.targetRunId &&
                // A settled delivery retires history of this thread: the session that took it
                // holds it, and a fresh session starts from a full summary of the thread. That
                // summary lacks another thread's history (a fork source, a merge-back).
                (((source.status === "failed" ||
                  source.status === "interrupted" ||
                  source.status === "cancelled") &&
                  !isSettledLocalHandoff(handoff)) ||
                  (source.status === "completed" &&
                    handoff.delivery === undefined &&
                    // Compaction and /goal turns defer history to the next turn.
                    projection.messages.some(
                      (message) =>
                        message.id === source.userMessageId &&
                        (isCompactionCommandMessage(message) || parseGoalCommand(message) !== null),
                    ))),
            )));
      const isSideChatHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        projection.thread.lineage.sideChat === true &&
        ContextHandoffService.isSideChatContextHandoff(handoff);
      const handoffs = projection.contextHandoffs.filter(
        (handoff) =>
          !isSideChatHandoff(handoff) &&
          (handoff.transferId == null || !subagentResultTransfers.has(handoff.transferId)) &&
          isPendingForRun(handoff),
      );
      // Carried forward until a provider turn accepts them, also after a provider switch. A fresh
      // session starts without them, and an unscheduled fresh run retires them. A schedule's fresh
      // run is a side conversation, so the thread's next turn still gets them.
      const carriedSideChatHandoffs = projection.contextHandoffs.filter(
        (handoff) =>
          isSideChatHandoff(handoff) &&
          handoff.delivery === undefined &&
          isPendingForRun(handoff, true),
      );
      const sideChatHandoff = run.freshContext === true ? undefined : carriedSideChatHandoffs[0];
      const nativeForkTransfer = projection.contextTransfers.find(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.targetThreadId === input.threadId &&
          transfer.targetRunId === run.id &&
          transfer.status === "pending" &&
          transfer.resolution === null,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new ProviderTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      if (
        hasPreparedCheckoutBinding(run) &&
        (lease === null ||
          lease.worktree !== run.preparedWorktreeRoot ||
          !(yield* preparedCheckoutMatches(run, projection.thread, lease.canonical)))
      ) {
        yield* settleRunBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "prepared-checkout-mismatch",
          status: "queued",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Queued provider could not start",
            failure: makeProviderFailure({
              message: CHECKOUT_MISMATCH,
              code: "queued_start_failed",
              class: "validation_error",
              retryable: true,
            }),
          },
        });
        return;
      }
      if (
        carriedSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        const updatedAt = yield* DateTime.now;
        const retired = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(carriedSideChatHandoffs, (handoff) =>
            Effect.map(idAllocator.allocate.event({ threadId: projection.thread.id }), (id) => ({
              id,
              type: "context-handoff.updated" as const,
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, status: "superseded" as const, updatedAt },
            })),
          ),
        });
        if (!retired.committed) return;
      }
      const manualResume =
        run.manualContinuationOfRunId !== undefined &&
        message.text === "" &&
        attempt.reason !== "steering_restart";
      const resumeSource = manualResume
        ? unsentManualContinuationSource(run, projection)
        : undefined;
      const unsentResumeMessage =
        resumeSource !== undefined
          ? projection.messages.find((source) => source.id === resumeSource.userMessageId)
          : undefined;
      const unsentResumeMessageId = unsentResumeMessage?.id;
      const unsentResumeItemId =
        unsentResumeMessageId === undefined
          ? undefined
          : idAllocator.derive.userTurnItem({ messageId: unsentResumeMessageId });
      const isSelectedUnsentResumeItem = (item: OrchestrationV2TurnItem): boolean =>
        unsentResumeMessageId !== undefined &&
        item.type === "user_message" &&
        item.threadId === projection.thread.id &&
        item.messageId === unsentResumeMessageId;
      const providerMessage =
        unsentResumeMessage === undefined
          ? message
          : message.teamSlot !== undefined && message.teamSlot !== unsentResumeMessage.teamSlot
            ? {
                ...unsentResumeMessage,
                ...(unsentResumeMessage.teamRequestText === undefined
                  ? {}
                  : {
                      text: unsentResumeMessage.teamRequestText,
                      teamRequestText: undefined,
                    }),
                teamSlot: message.teamSlot,
                ...(message.teamSlot === null ? { acceptedTeamSteer: undefined } : {}),
              }
            : unsentResumeMessage;
      const delegatedCompletion =
        message.delegatedCompletion ?? providerMessage.delegatedCompletion;
      let delegatedCompletionSubagents: ReadonlyArray<OrchestrationV2Subagent> = [];
      let delegatedCompletionTeamScope: TeamScratchpadScope | undefined;
      if (delegatedCompletion !== undefined) {
        // The turn-start projection only includes provider-native subagents.
        const { subagents } = yield* projectionStore.getThreadRecords(
          input.threadId,
          ["subagents"],
          {
            subagentIds: delegatedCompletion.taskIds,
          },
        );
        delegatedCompletionSubagents = subagents;
        const teamThreadId = yield* resolveTeamThreadIdFromLookup(
          input.threadId,
          projectionStore.getThreadShell,
        );
        if (teamThreadId !== null) {
          const scope = yield* teamScratchpadScope(teamThreadId);
          delegatedCompletionTeamScope = scope;
          yield* Effect.forEach(
            subagents,
            (task) =>
              settleProjectedTeamDelegatedTask(
                scope,
                task,
                task.childThreadId === null
                  ? undefined
                  : projectionStore.getThreadRecords(task.childThreadId, [
                      "runs",
                      "contextTransfers",
                    ]),
              ).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning(
                      "Failed to settle projected team delegated task before turn start",
                      { threadId: input.threadId, taskId: task.id },
                      cause,
                    ),
                ),
              ),
            { discard: true },
          );
        }
      }
      const settleStartFailure = Effect.fn("ProviderTurnStartService.settleStartFailure")(
        function* (failed: {
          readonly signal: string;
          readonly title: string;
          readonly error: Error;
          readonly message?: string;
        }) {
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: failed.signal,
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: failed.title,
              failure: makeProviderFailure({
                cause: failed.error,
                message: failed.message ?? startFailureMessage(failed.error),
                class: "provider_error",
              }),
            },
          });
        },
      );
      if (
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trimStart().startsWith("/")
      ) {
        const isEmptyCompaction =
          providerMessage.text.trim().toLowerCase() === "/compact" && !projection.hasConversation;
        // Preparation may select a new provider; account commands still target the last native session.
        const nativeThreads = new Map(
          projection.providerThreads
            .filter(
              (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
            )
            .map((candidate) => [candidate.id, candidate]),
        );
        const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
          (previous, candidate) =>
            candidate.ordinal < run.ordinal &&
            candidate.providerThreadId !== null &&
            nativeThreads.has(candidate.providerThreadId) &&
            (previous === undefined || candidate.ordinal > previous.ordinal)
              ? candidate
              : previous,
          undefined,
        );
        const nativeThread = nativeThreads.get(
          previousNativeRun?.providerThreadId ??
            projection.thread.activeProviderThreadId ??
            providerThread.id,
        );
        const authInstanceId = nativeThread?.providerInstanceId ?? run.providerInstanceId;
        const authResult = isEmptyCompaction
          ? null
          : yield* Effect.result(
              providerAuth.tryHandlePromptCommand({
                instanceId: authInstanceId,
                text: projectComposerContextForProvider({
                  text: providerMessage.text,
                  records: providerMessage.context?.records ?? [],
                }),
                hasAttachments: false,
                // A scheduled delivery keeps its task author's createdBy.
                sentByPerson:
                  providerMessage.createdBy === "user" &&
                  providerMessage.scheduledTaskId === undefined,
              }),
            );
        if (isEmptyCompaction || authResult?._tag === "Failure" || authResult?.success) {
          const now = yield* DateTime.now;
          const failure = isEmptyCompaction
            ? makeProviderFailure({
                class: "validation_error",
                message: "Start a conversation before compacting this thread.",
              })
            : authResult?._tag === "Failure"
              ? makeProviderFailure({
                  class: "permission_error",
                  message: authResult.failure.detail,
                })
              : undefined;
          const status = failure === undefined ? "completed" : "failed";
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: isEmptyCompaction ? "empty-compaction" : "provider-sign-out",
            status,
            now,
            startedAt: now,
            providerInstanceId: authInstanceId,
            itemProviderThreadId: nativeThread?.id ?? providerThread.id,
            item:
              failure !== undefined
                ? {
                    type: "error",
                    title: isEmptyCompaction
                      ? "Cannot compact an empty thread"
                      : "Provider sign-out failed",
                    failure,
                  }
                : {
                    type: "command_execution",
                    title: "Provider signed out",
                    input: providerMessage.text.trim(),
                    output: "Provider signed out",
                    exitCode: 0,
                  },
            providerThreadUpdate: {
              ...providerThread,
              status:
                providerThread.status === "error"
                  ? "error"
                  : providerThread.nativeThreadRef === null
                    ? "not_loaded"
                    : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      const recreateResult = yield* Effect.result(restoreMissingWorktree(projection.thread));
      if (recreateResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recreateResult.failure;
        yield* settleStartFailure({
          signal: "worktree-recreate-failure",
          title: "Couldn't recreate thread workspace",
          error: recreateResult.failure,
          message: recreateResult.failure.message,
        });
        return;
      }
      const selectInheritedBackgroundItems = (
        current: ProjectionStore.ProjectionRuntimeRecoveryState,
      ): ReturnType<typeof RunExecutionService.selectInheritedBackgroundTurnItems> =>
        RunExecutionService.selectInheritedBackgroundTurnItems({
          threadId: current.thread.id,
          currentProviderThreadId: providerThread.id,
          currentRunOrdinal: run.ordinal,
          runs: current.runs,
          turnItems: current.turnItems,
        });
      const recoveryResult = yield* Effect.result(
        projectionStore.getRuntimeRecoveryProjection(projection.thread.id),
      );
      if (recoveryResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recoveryResult.failure;
        yield* settleStartFailure({
          signal: "runtime-recovery-read-failure",
          title: "Couldn't read thread state",
          error: recoveryResult.failure,
        });
        return;
      }
      const inheritedBackgroundTurnItems = selectInheritedBackgroundItems(recoveryResult.success);
      const providerSessionId = providerThread.providerSessionId;
      const runControls = makeRunControls({
        threadId: projection.thread.id,
        runId: run.id,
        attemptId: attempt.id,
        providerThreadId: providerThread.id,
        runOrdinal: run.ordinal,
        worktreePath: projection.thread.worktreePath,
        inheritedBackgroundTurnItems,
      });
      const { isCurrentAttemptInStatus } = runControls;

      const resolvedPolicy = yield* runtimePolicy
        .resolve({
          thread: projection.thread,
          modelSelection: run.modelSelection,
        })
        .pipe(Effect.result);
      if (resolvedPolicy._tag === "Failure") {
        const error = resolvedPolicy.failure;
        if (error._tag !== "RuntimePolicyAboveCeilingError") return yield* error;
        yield* settleStartFailure({
          signal: "runtime-mode-above-ceiling",
          title: "Thread mode is above the policy limit",
          error,
          message: error.message,
        });
        return;
      }
      const wakeInteractionMode = reactiveWakeInteractionMode(
        projection.thread,
        providerMessage,
        resolvedPolicy.success.interactionMode,
      );
      const resolvedRuntimePolicy =
        wakeInteractionMode === resolvedPolicy.success.interactionMode
          ? resolvedPolicy.success
          : {
              ...resolvedPolicy.success,
              interactionMode: wakeInteractionMode,
            };
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const existingSessionProjection = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      // A run that ended without completing can leave its provider turn projected as
      // running when the agent ignored Stop or an interrupt timed out. Every attempt
      // of such a run owns a possible abandoned turn, including attempts a steering
      // restart superseded, and the session cannot be reused until those turns stop.
      const abandonedTurns = abandonedProviderTurns(projection, run, providerThread.id);
      const abandonedTurn = abandonedTurns.at(-1)?.turn;
      if (abandonedTurn !== undefined) {
        const liveSession = yield* providerSessions.get(providerSessionId);
        if (Option.isSome(liveSession)) {
          // The run already ended without stopping its provider — a failed start, an
          // ignored Stop, or an interrupt that never confirmed. Recover that exact
          // turn before reusing its native conversation.
          const recovered = yield* Effect.result(
            liveSession.value.interruptTurn({
              providerThread,
              providerTurnId: abandonedTurn.id,
              requestRuntimeRestart: true,
            }),
          );
          if (recovered._tag === "Failure") {
            if (input.willRetry === true) return yield* recovered.failure;
            yield* settleStartFailure({
              signal: "provider-turn-recovery-failure",
              title: "Provider turn recovery failed",
              error: recovered.failure,
            });
            return;
          }
        }
        const completedAt = yield* DateTime.now;
        const repaired = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(abandonedTurns, ({ turn, run: abandonedRun }) =>
            Effect.gen(function* () {
              return {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "provider-turn.updated" as const,
                threadId: projection.thread.id,
                runId: abandonedRun.id,
                nodeId: turn.nodeId,
                providerInstanceId: abandonedRun.providerInstanceId,
                occurredAt: completedAt,
                payload: { ...turn, status: "interrupted" as const, completedAt },
              };
            }),
          ),
        });
        if (!repaired.committed) return;
      }
      // Opening a session does not prompt the provider, so the workspace is still unchanged.
      const baseline = yield* runExecution.forkBaseline({
        appThread: projection.thread,
        run,
        checkpointScope,
      });
      const brokenNativeThread = providerThread.status === "error";
      // Opened without the broken native id, a session that was not live starts fresh.
      const opensFreshSession =
        brokenNativeThread &&
        providerThread.nativeThreadRef !== null &&
        !(yield* providerSessions.isLive(providerSessionId));
      const sessionResult = yield* Effect.result(
        providerSessions.open({
          threadId: projection.thread.id,
          providerSessionId,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          ...(existingSessionProjection === undefined
            ? {}
            : { resumeFromSession: existingSessionProjection }),
          ...(providerThread.nativeThreadRef?.nativeId == null || brokenNativeThread
            ? {}
            : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
          ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialProviderItemIdentityVersion:
                  providerThread.nativeMetadata.itemIdentityVersion,
              }),
        }),
      );
      if (sessionResult._tag === "Failure") {
        const failure = sessionResult.failure;
        const requiresSignIn =
          "cause" in failure &&
          isProviderAdapterOpenSessionError(failure.cause) &&
          failure.cause.requiresSignIn === true;
        if (input.willRetry === true && !requiresSignIn) return yield* failure;
        yield* settleStartFailure({
          signal: "provider-session-open-failure",
          title: "Provider session failed to open",
          error: sessionResult.failure,
        });
        return;
      }
      const session = sessionResult.success;
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const loadFromProvider = Effect.fn("ProviderTurnStartService.loadFromProvider")(function* (
        load: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterV2Error>,
      ) {
        const loaded = yield* Effect.result(load);
        if (loaded._tag === "Success") return loaded.success;
        if (input.willRetry === true) return yield* loaded.failure;
        yield* settleStartFailure({
          signal: "provider-thread-load-failure",
          title: "Provider turn failed to start",
          error: loaded.failure,
        });
        return undefined;
      });
      let effectiveHandoffs = handoffs;
      let resumeFellBack = false;
      let replayOriginalPrompt:
        | {
            readonly handoffId: OrchestrationV2ContextHandoff["id"];
            readonly itemId: OrchestrationV2TurnItem["id"];
            readonly text: string;
          }
        | undefined;
      const firstUserMessage = projection.messages.find((candidate) => candidate.role === "user");
      const canReadThreads = !isLeafInspectorPrompt(firstUserMessage?.text ?? providerMessage.text);
      // Native goal commands go verbatim; handoff history waits a turn.
      const goalDriver =
        session.driver === "codex" ||
        session.driver === "claudeAgent" ||
        session.providerSession.capabilities.turns.supportsNativeGoals === true;
      const goalCommand = goalDriver && parseGoalCommand(providerMessage) !== null;
      const deliveredProviderTurns = projection.providerTurns.filter(
        (turn) => !ProviderAdapter.isPromptUnsent(turn),
      );
      // The provider turn marks cancellation work delivered; restart continuations use their own text or resume natively.
      const noteContinuation = isRestartNoteContinuation(
        run,
        projection.runs,
        deliveredProviderTurns,
        projection.attempts,
      );
      const restartCancelledWork = pendingRestartCancelledBackgroundWork({
        runs: projection.runs,
        providerTurns: deliveredProviderTurns,
        compactionMessageIds: new Set(
          projection.messages
            .filter(
              (candidate) =>
                isCompactionCommandMessage(candidate) ||
                (goalDriver && parseGoalCommand(candidate) !== null),
            )
            .map((candidate) => candidate.id),
        ),
        run,
        attempts: projection.attempts,
      });
      const restartNote =
        restartCancelledWork.length === 0
          ? ""
          : restartCancelledBackgroundWorkNote(restartCancelledWork);
      const modelSwitchNote = deliveredModelSwitchNote({
        run,
        runs: projection.runs,
        providerTurns: deliveredProviderTurns,
        attempts: projection.attempts,
      });
      let teamContext: string | undefined;
      let preinjectedLessons: PreinjectedLessons | undefined;
      let teamContextSimMemory: ReadonlyArray<SimMemoryInjectedRef> = [];
      let adaptiveContextNote: string | undefined;
      // Shared checkouts already carry workspace context and skip the worktree loader below.
      let adaptiveInstructionOptions = isDelegatedAppThread(projection.thread)
        ? delegatedInstructionOptions(delegatedRoleFromPrompt(firstUserMessage?.text))
        : undefined;
      let hostEnvironmentNote: string | undefined;
      let sessionCheckoutNote: string | undefined;
      let sessionCheckoutProbed = false;
      let observedSessionCheckout: { readonly branch: string; readonly head: string } | undefined;
      let adaptiveContextCeilingBytes: number | undefined;
      const targetRun = resumeSource ?? run;
      const firstRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
        (earliest, candidate) =>
          earliest === undefined || candidate.ordinal < earliest.ordinal ? candidate : earliest,
        undefined,
      );
      const isSlashCommand = isSlashCommandPrompt(
        providerMessage.teamRequestText ?? providerMessage.text,
      );
      const isPromptlessNativeResume = manualResume && unsentResumeMessage === undefined;
      const isTurnOne =
        firstUserMessage?.id === providerMessage.id &&
        firstRun?.id === targetRun.id &&
        deliveredProviderTurns.length === 0;
      const sessionCheckoutCwd =
        resolvedRuntimePolicy.cwd?.trim() ||
        projection.thread.worktreePath?.trim() ||
        boundRunWorkspaceRoot(projection.runs)?.trim() ||
        undefined;
      const sessionCheckoutWorktree = projection.thread.worktreePath?.trim() || "none";
      let sessionCheckoutShellResolved = false;
      let resolvedSessionCheckoutShell: string | undefined;
      const resolveSessionCheckoutShell = Effect.fn(
        "ProviderTurnStartService.resolveSessionCheckoutShell",
      )(function* () {
        if (sessionCheckoutShellResolved) {
          return resolvedSessionCheckoutShell!;
        }
        sessionCheckoutShellResolved = true;
        const probedShell = yield* loadHostEnvironmentShell;
        if (probedShell !== undefined && probedShell.length > 0) {
          resolvedSessionCheckoutShell = probedShell;
          return resolvedSessionCheckoutShell;
        }
        const env = yield* HostProcess.Environment;
        const envShell = env.SHELL?.trim();
        if (envShell !== undefined && envShell.length > 0) {
          resolvedSessionCheckoutShell = envShell;
          return resolvedSessionCheckoutShell;
        }
        const platform = yield* HostProcess.Platform;
        resolvedSessionCheckoutShell = platform === "win32" ? "powershell" : "sh";
        return resolvedSessionCheckoutShell;
      });
      let sessionCheckoutAssignedFilesResolved = false;
      let resolvedSessionCheckoutAssignedFiles: ReadonlyArray<string> | undefined;
      let sharedDelegatedTaskContextLoaded = false;
      let sharedDelegatedTaskContextReadFailed = false;
      let cachedDelegatedTaskRecord:
        | Effect.Success<ReturnType<typeof readTeamDelegatedTaskContext>>
        | undefined;
      const hasPreinjectedWorkspaceDocs = (text: string | undefined): boolean =>
        text !== undefined &&
        hasPreinjectedWorkspaceContextTag(text) &&
        /(?:^|\n)### (?:AGENTS\.md|Skills \(|Lessons \()/m.test(text);
      const loadDelegatedTaskContextOnce = Effect.fn(
        "ProviderTurnStartService.loadDelegatedTaskContextOnce",
      )(function* (
        teamScope: TeamScratchpadScope | undefined,
        delegatedTaskId: NodeId | undefined,
      ) {
        if (sharedDelegatedTaskContextLoaded) {
          return {
            taskContext: cachedDelegatedTaskRecord,
            readFailed: sharedDelegatedTaskContextReadFailed,
          };
        }
        sharedDelegatedTaskContextLoaded = true;
        if (teamScope === undefined) {
          return { taskContext: undefined, readFailed: false };
        }
        if (delegatedTaskId !== undefined) {
          cachedDelegatedTaskRecord = yield* provideLessonSeedStorage(
            readTeamDelegatedTaskContext(teamScope, delegatedTaskId),
          ).pipe(
            Effect.catchCause(() => {
              sharedDelegatedTaskContextReadFailed = true;
              return Effect.undefined;
            }),
          );
          return {
            taskContext: cachedDelegatedTaskRecord,
            readFailed: sharedDelegatedTaskContextReadFailed,
          };
        }
        cachedDelegatedTaskRecord = yield* provideLessonSeedStorage(
          findTeamDelegatedTaskContextByChildThread(teamScope, input.threadId),
        ).pipe(
          Effect.catchCause(() => {
            sharedDelegatedTaskContextReadFailed = true;
            return Effect.undefined;
          }),
        );
        return {
          taskContext: cachedDelegatedTaskRecord,
          readFailed: sharedDelegatedTaskContextReadFailed,
        };
      });
      const resolveSessionCheckoutAssignedFiles = Effect.fn(
        "ProviderTurnStartService.resolveSessionCheckoutAssignedFiles",
      )(function* () {
        if (sessionCheckoutAssignedFilesResolved) {
          return resolvedSessionCheckoutAssignedFiles;
        }
        sessionCheckoutAssignedFilesResolved = true;
        if (!isDelegatedAppThread(projection.thread)) {
          return undefined;
        }
        const teamThreadId = yield* resolveTeamThreadIdFromLookup(
          input.threadId,
          projectionStore.getThreadShell,
        ).pipe(Effect.orElseSucceed(() => null));
        const effectiveTeamThreadId =
          teamThreadId !== null && teamThreadId !== input.threadId
            ? teamThreadId
            : (projection.thread.lineage.rootThreadId ??
              projection.thread.lineage.parentThreadId ??
              teamThreadId);
        if (effectiveTeamThreadId === null) {
          return undefined;
        }
        const teamScope = yield* provideLessonSeedStorage(
          teamScratchpadScope(effectiveTeamThreadId),
        ).pipe(Effect.catchCause(() => Effect.undefined));
        if (teamScope === undefined) {
          return undefined;
        }
        const delegatedTaskId = effectiveDelegatedTaskId(run, projection.thread);
        const { taskContext } = yield* loadDelegatedTaskContextOnce(teamScope, delegatedTaskId);
        const checklistItemId = taskContext?.checklistItemId?.trim() || undefined;
        if (checklistItemId === undefined) {
          return undefined;
        }
        const checklist = yield* provideLessonSeedStorage(readTeamChecklist(teamScope)).pipe(
          Effect.catchCause(() => Effect.undefined),
        );
        const assignedItem = checklist?.items.find((item) => item.id === checklistItemId);
        const assignedFiles = assignedItem?.files;
        if (
          assignedItem === undefined ||
          assignedFiles === undefined ||
          assignedFiles.length === 0
        ) {
          return undefined;
        }
        if (assignedItem.root !== undefined && assignedItem.root.trim().length > 0) {
          const itemRoot = normalizeProjectPathForComparison(assignedItem.root.trim());
          const trustedRoots = new Set<string>();
          if (sessionCheckoutCwd !== undefined && sessionCheckoutCwd.length > 0) {
            trustedRoots.add(normalizeProjectPathForComparison(sessionCheckoutCwd));
          }
          const project = yield* projects.getById(projection.thread.projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
          if (project?.workspaceRoot !== undefined && project.workspaceRoot.trim().length > 0) {
            trustedRoots.add(normalizeProjectPathForComparison(project.workspaceRoot.trim()));
          }
          if (!trustedRoots.has(itemRoot)) {
            return undefined;
          }
        }
        resolvedSessionCheckoutAssignedFiles = assignedFiles;
        return resolvedSessionCheckoutAssignedFiles;
      });
      const baseCanInjectSessionCheckout =
        Option.isSome(layerVcsProcess) &&
        providerMessage.role === "user" &&
        projection.thread.lineage.sideChat !== true &&
        !manualResume &&
        providerMessage.text.trim().length > 0 &&
        !goalCommand &&
        !isCompactionCommandMessage(providerMessage) &&
        !isSlashCommand &&
        sessionCheckoutCwd !== undefined &&
        sessionCheckoutCwd.length > 0;
      const minSessionCheckoutBytes =
        sessionCheckoutCwd !== undefined && sessionCheckoutCwd.length > 0
          ? utf8ByteLength(formatSessionCheckoutLine({ cwd: sessionCheckoutCwd, branch: "x" }))
          : undefined;
      const ensureSessionCheckoutNote = Effect.fn(
        "ProviderTurnStartService.ensureSessionCheckoutNote",
      )(function* (maxBytes?: number) {
        if (!baseCanInjectSessionCheckout || sessionCheckoutCwd === undefined) {
          return undefined;
        }
        const effectiveMaxBytes =
          maxBytes === undefined
            ? SESSION_CHECKOUT_DEFAULT_MAX_BYTES
            : Math.min(SESSION_CHECKOUT_DEFAULT_MAX_BYTES, Math.max(0, Math.floor(maxBytes)));
        if (
          effectiveMaxBytes <= 0 ||
          (minSessionCheckoutBytes !== undefined &&
            (minSessionCheckoutBytes === 0 || minSessionCheckoutBytes > effectiveMaxBytes))
        ) {
          sessionCheckoutNote = undefined;
          return undefined;
        }
        if (!sessionCheckoutProbed) {
          sessionCheckoutProbed = true;
          observedSessionCheckout = yield* observeSessionGitCheckout(sessionCheckoutCwd);
        }
        if (observedSessionCheckout !== undefined) {
          const shell = yield* resolveSessionCheckoutShell();
          const assignedFiles = yield* resolveSessionCheckoutAssignedFiles();
          const formatted = formatSessionCheckoutLine({
            cwd: sessionCheckoutCwd,
            worktree: sessionCheckoutWorktree,
            branch: observedSessionCheckout.branch,
            head: observedSessionCheckout.head,
            shell,
            interactionMode:
              resolvedRuntimePolicy.interactionMode ??
              projection.thread.interactionMode ??
              "default",
            runtimeMode:
              resolvedRuntimePolicy.runtimeMode ?? projection.thread.runtimeMode ?? "unknown",
            assignedFiles,
            maxBytes: effectiveMaxBytes,
          });
          sessionCheckoutNote = formatted.length > 0 ? formatted : undefined;
        }
        return sessionCheckoutNote;
      });
      const isFreshNativeSessionCandidate =
        providerThread.nativeThreadRef === null && deliveredProviderTurns.length === 0;
      const telemetryMonitor = yield* resolveTelemetryMonitor;
      let loadFreshSessionOrientation:
        | ((usedBytes?: number) => Effect.Effect<
            | {
                readonly note: string;
                readonly isWorkspaceRootOnly: boolean;
                readonly contextInjectionBytes: number;
                readonly recordTelemetry: () => Effect.Effect<void, unknown>;
              }
            | undefined,
            unknown
          >)
        | undefined;
      let loadFreshSoloWorkspaceContext:
        | ((
            usedBytes?: number,
          ) => Effect.Effect<PreinjectedRootContextSelection | undefined, unknown>)
        | undefined;
      let isSoloWorkspaceRoute = false;
      let isPureNativeAdaptive = false;
      let adaptiveBoundWorkspaceRoot: string | undefined;
      let authorizedTeamSlot: string | null = null;
      let pendingAdaptiveCommit: PendingAdaptiveCommit | undefined;
      let pendingContextInjectionBytes = 0;
      let pendingPersistScratchpad = false;
      const isRootUserTurn =
        projection.thread.lineage.parentThreadId === null &&
        projection.thread.lineage.sideChat !== true &&
        !isDelegatedAppThread(projection.thread) &&
        !goalCommand &&
        !isCompactionCommandMessage(providerMessage) &&
        !isSlashCommand &&
        !isPromptlessNativeResume &&
        providerMessage.role === "user";
      if (isRootUserTurn) {
        const adaptiveResult = yield* evaluateAdaptiveTurnContext({
          projection,
          run,
          providerThread,
          session,
          providerMessage,
          firstUserMessage,
          resolvedRuntimePolicy,
          isTurnOne,
          telemetryMonitor,
          isStartingAttempt: () => isCurrentAttemptInStatus("starting"),
          ...(isFreshNativeSessionCandidate && baseCanInjectSessionCheckout
            ? {
                reserveSessionCheckoutBytes: (ceilingBytes: number | undefined) =>
                  ensureSessionCheckoutNote(ceilingBytes).pipe(
                    Effect.map((line) => (line === undefined ? 0 : utf8ByteLength(line) + 2)),
                  ),
              }
            : {}),
        });
        adaptiveContextCeilingBytes = adaptiveResult.adaptiveContextCeilingBytes;
        teamContext = adaptiveResult.teamContext;
        preinjectedLessons =
          "preinjectedLessons" in adaptiveResult ? adaptiveResult.preinjectedLessons : undefined;
        teamContextSimMemory =
          "teamContextSimMemory" in adaptiveResult
            ? (adaptiveResult.teamContextSimMemory ?? [])
            : [];
        adaptiveContextNote = adaptiveResult.adaptiveContextNote;
        adaptiveInstructionOptions = adaptiveResult.instructionOptions;
        loadFreshSessionOrientation =
          "loadFreshSessionOrientation" in adaptiveResult
            ? adaptiveResult.loadFreshSessionOrientation
            : undefined;
        loadFreshSoloWorkspaceContext =
          "loadFreshSoloWorkspaceContext" in adaptiveResult
            ? adaptiveResult.loadFreshSoloWorkspaceContext
            : undefined;
        isSoloWorkspaceRoute =
          "isSoloWorkspaceRoute" in adaptiveResult && adaptiveResult.isSoloWorkspaceRoute === true;
        isPureNativeAdaptive =
          adaptiveResult.decision.resolvedMode === "native" &&
          adaptiveResult.decision.activatedCapabilities.length === 0;
        adaptiveBoundWorkspaceRoot =
          "boundWorkspaceRoot" in adaptiveResult ? adaptiveResult.boundWorkspaceRoot : undefined;
        authorizedTeamSlot =
          adaptiveResult.decision.resolvedMode === "team" && adaptiveResult.activeTeamSlot != null
            ? adaptiveResult.activeTeamSlot
            : null;
        pendingAdaptiveCommit =
          "pendingAdaptiveCommit" in adaptiveResult
            ? adaptiveResult.pendingAdaptiveCommit
            : undefined;
        pendingContextInjectionBytes = pendingAdaptiveCommit?.initialContextInjectionBytes ?? 0;
        pendingPersistScratchpad = pendingAdaptiveCommit?.persistScratchpad ?? false;
      }
      type UserTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
      const cachedMessagesByThread = new Map<
        ThreadId,
        Map<OrchestrationV2ConversationMessage["id"], OrchestrationV2ConversationMessage>
      >([
        [
          input.threadId,
          new Map(projection.messages.map((candidate) => [candidate.id, candidate] as const)),
        ],
      ]);
      const missingMessagesByThread = new Map<
        ThreadId,
        Set<OrchestrationV2ConversationMessage["id"]>
      >();
      const cachedUserItemsByThread = new Map<
        ThreadId,
        Map<OrchestrationV2TurnItem["id"], UserTurnItem>
      >([
        [
          input.threadId,
          new Map(
            projection.turnItems
              .filter((candidate): candidate is UserTurnItem => candidate.type === "user_message")
              .map((candidate) => [candidate.id, candidate] as const),
          ),
        ],
      ]);
      const loadedUserItemRunsByThread = new Map<ThreadId, Set<RunId | null>>();

      const recordCachedUserItems = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
        for (const item of items) {
          if (item.type !== "user_message") continue;
          let byId = cachedUserItemsByThread.get(item.threadId);
          if (byId === undefined) {
            byId = new Map();
            cachedUserItemsByThread.set(item.threadId, byId);
          }
          byId.set(item.id, item);
        }
      };

      const lookupMessagesByIdForThread = Effect.fn(
        "ProviderTurnStartService.lookupMessagesByIdForThread",
      )(function* (
        targetThreadId: ThreadId,
        messageIds: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>,
      ) {
        let map = cachedMessagesByThread.get(targetThreadId);
        if (map === undefined) {
          map = new Map();
          cachedMessagesByThread.set(targetThreadId, map);
        }
        let missingSet = missingMessagesByThread.get(targetThreadId);
        if (missingSet === undefined) {
          missingSet = new Set();
          missingMessagesByThread.set(targetThreadId, missingSet);
        }
        const missing = Array.from(new Set(messageIds)).filter(
          (id) => !map.has(id) && !missingSet.has(id),
        );
        if (missing.length > 0) {
          const loaded = yield* projectionStore.getMessagesById(targetThreadId, missing);
          for (const [id, msg] of loaded) {
            map.set(id, msg);
          }
          for (const id of missing) {
            if (!map.has(id)) missingSet.add(id);
          }
        }
        return map;
      });
      const lookupMessagesById = (
        messageIds: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>,
      ) => lookupMessagesByIdForThread(input.threadId, messageIds);
      let acceptedSteerRosterPrefix: string | undefined;
      if (
        isRootUserTurn &&
        authorizedTeamSlot !== null &&
        providerMessage.acceptedTeamSteer?.slot === authorizedTeamSlot &&
        providerMessage.teamSlot !== authorizedTeamSlot
      ) {
        const steerMessageId = providerMessage.acceptedTeamSteer.messageId;
        const steerMessages = yield* lookupMessagesById([steerMessageId]);
        acceptedSteerRosterPrefix = extractServerTeamRosterPrefix(
          steerMessages.get(steerMessageId),
        );
      }
      const outboundProviderMessageText = resolveRootOutboundMessageText({
        message: providerMessage,
        authorizedTeamSlot,
        acceptedSteerRosterPrefix,
      });
      const projectedComposerText = projectComposerContextForProvider({
        text: outboundProviderMessageText,
        records: providerMessage.context?.records ?? [],
      });
      const startDriver = session.driver ?? providerThread.driver;
      const hasStartComposerContext = (providerMessage.context?.records?.length ?? 0) > 0;
      const expectedUserItemId = idAllocator.derive.userTurnItem({
        messageId: providerMessage.id,
      });
      const persistedUserItem = projection.turnItems.find(
        (candidate) =>
          candidate.type === "user_message" &&
          candidate.id === expectedUserItemId &&
          candidate.threadId === input.threadId &&
          candidate.messageId === providerMessage.id,
      );
      const startMessageCanProject =
        persistedUserItem?.type === "user_message" &&
        outboundProviderMessageText === providerMessage.text &&
        projectedComposerText === providerMessage.text &&
        persistedUserItem.text === projectedComposerText &&
        isCodexAgentMessageCandidate({
          driver: startDriver,
          message: providerMessage,
          text: projectedComposerText,
          hasComposerContext: hasStartComposerContext,
        });
      const canReadStartMessage = startMessageCanProject
        ? yield* McpToolAccess.canDelegatedCallerReadReference({
            callerThreadId: input.threadId,
            threads: projectionStore,
            caller: projection.thread,
            target: { tool: "ec_thread_read", threadId: input.threadId },
          })
        : false;
      const baseUserText = projectCodexAgentMessageText({
        driver: startDriver,
        message: providerMessage,
        text: projectedComposerText,
        threadId: input.threadId,
        itemId: persistedUserItem?.id,
        persistedText:
          persistedUserItem?.type === "user_message" ? persistedUserItem.text : undefined,
        hasComposerContext: hasStartComposerContext,
        retrievable: canReadStartMessage,
      }).text;
      const userText =
        delegatedCompletion === undefined || delegatedCompletionSubagents.length === 0
          ? baseUserText
          : yield* buildDelegatedCompletionBanner({
              threadId: input.threadId,
              taskIds: delegatedCompletion.taskIds,
              subagents: delegatedCompletionSubagents,
              teamScope: delegatedCompletionTeamScope,
              driver: session.driver ?? providerThread.driver,
              fallbackText: baseUserText,
            });
      const canInjectDelegatedWorktreeContext =
        providerMessage.role === "user" &&
        !goalCommand &&
        !isCompactionCommandMessage(providerMessage) &&
        !isSlashCommand &&
        !hasPreinjectedWorkspaceContextTag(providerMessage.text) &&
        isDelegatedAppThread(projection.thread);
      let delegatedContextAttempted = false;
      const loadDelegatedWorktreeContext = Effect.fn(
        "ProviderTurnStartService.loadDelegatedWorktreeContext",
      )(function* () {
        if (!canInjectDelegatedWorktreeContext || delegatedContextAttempted) {
          return undefined;
        }
        delegatedContextAttempted = true;
        if (!hasHostEnvironmentTag(providerMessage.text)) {
          const hostEnvironmentXml = yield* loadHostEnvironmentXml;
          hostEnvironmentNote =
            hostEnvironmentXml === undefined
              ? undefined
              : `${HOST_ENVIRONMENT_GUIDANCE}\n\n${hostEnvironmentXml}`;
        }
        // Worktree-isolated and remote delegates dispatch before their checkout binds,
        // so the workspace root context lands here on Turn 1 and on fresh failover
        // provider sessions instead of baking the parent's root into the stored prompt.
        const project = yield* projects.getById(projection.thread.projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        const primaryRoot =
          projection.thread.worktreePath ??
          boundRunWorkspaceRoot(projection.runs) ??
          project?.workspaceRoot;
        if (primaryRoot === undefined) {
          return undefined;
        }
        const contextTask = firstUserMessage?.text ?? providerMessage.text;
        const effectiveRoles = normalizeAgentRoles(
          projection.thread.agentRoles ?? DEFAULT_AGENT_ROLES,
        );
        const nonOrchestratorRoles = effectiveRoles.filter((role) => role.id !== "orchestrator");
        const threadTitle = projection.thread.title?.trim() ?? "";
        const inferredDelegatedRole =
          normalizeDelegatedRole(delegatedRoleFromPrompt(contextTask))?.toLowerCase() ??
          resolveDelegationFallbackRole(effectiveRoles, undefined, contextTask)?.id.toLowerCase() ??
          (threadTitle.length > 0
            ? (resolveDelegationFallbackRole(
                effectiveRoles,
                undefined,
                threadTitle,
              )?.id.toLowerCase() ??
              findDelegatedRole(nonOrchestratorRoles, threadTitle.toLowerCase())?.id.toLowerCase())
            : undefined);
        const binding = provenLessonRootBinding(
          projection.runs,
          projection.thread.projectId,
          primaryRoot,
        );
        const teamThreadId = yield* resolveTeamThreadIdFromLookup(
          input.threadId,
          projectionStore.getThreadShell,
        ).pipe(Effect.orElseSucceed(() => null));
        const teamScope =
          teamThreadId !== null
            ? yield* teamScratchpadScope(teamThreadId).pipe(
                Effect.catchCause(() => Effect.undefined),
              )
            : undefined;
        const delegatedTaskId = effectiveDelegatedTaskId(run, projection.thread);
        const { taskContext, readFailed: taskContextReadFailed } =
          delegatedTaskId !== undefined
            ? yield* loadDelegatedTaskContextOnce(teamScope, delegatedTaskId)
            : { taskContext: undefined, readFailed: false };
        let lineageIndependentReviewer = false;
        let lineageRoleFromParent: string | undefined;
        let lineageLookupFailed = false;
        let currentLineageThread:
          | Pick<OrchestrationV2ThreadShell, "id" | "title" | "lineage" | "delegatedFrom">
          | undefined = projection.thread;
        const visitedLineage = new Set<ThreadId>();
        for (
          let depth = 0;
          depth <= MAX_LINEAGE_DEPTH && currentLineageThread !== undefined;
          depth += 1
        ) {
          const currentId: ThreadId = currentLineageThread.id;
          if (visitedLineage.has(currentId)) break;
          visitedLineage.add(currentId);
          if (currentLineageThread.delegatedFrom != null) {
            let openingPrompt: string | undefined;
            if (depth === 0) {
              openingPrompt = contextTask;
            } else {
              const promptRecord = yield* projectionStore
                .getThreadRecords(currentId, ["messages"], { messageRoles: ["user"] })
                .pipe(
                  Effect.catchCause(() => {
                    lineageLookupFailed = true;
                    return Effect.undefined;
                  }),
                );
              openingPrompt = promptRecord?.messages[0]?.text;
            }
            if (openingPrompt === undefined) {
              lineageLookupFailed = true;
            } else if (
              isIndependentReviewerRole(
                delegatedRoleFromPrompt(openingPrompt),
                openingPrompt,
                currentLineageThread.title,
              )
            ) {
              lineageIndependentReviewer = true;
            } else if (depth === 0) {
              lineageRoleFromParent = normalizeDelegatedRole(
                delegatedRoleFromPrompt(openingPrompt),
              )?.toLowerCase();
            }
            break;
          }
          if (currentLineageThread.lineage.relationshipToParent !== "subagent") break;
          const parentId: ThreadId | null = currentLineageThread.lineage.parentThreadId;
          if (parentId === null || depth === MAX_LINEAGE_DEPTH || visitedLineage.has(parentId)) {
            lineageLookupFailed = true;
            break;
          }
          const parentRecord:
            | {
                readonly thread: Pick<
                  OrchestrationV2ThreadShell,
                  "id" | "title" | "lineage" | "delegatedFrom"
                >;
                readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
              }
            | undefined = yield* projectionStore
            .getThreadRecords(parentId, ["subagents"], { subagentChildThreadIds: [currentId] })
            .pipe(
              Effect.catchCause(() => {
                lineageLookupFailed = true;
                return Effect.undefined;
              }),
            );
          if (parentRecord === undefined || parentRecord.thread.id !== parentId) {
            lineageLookupFailed = true;
            break;
          }
          const matchedTask =
            parentRecord.subagents.find(
              (task) => task.origin === "app_owned" && task.childThreadId === currentId,
            ) ??
            (depth === 0 && delegatedTaskId !== undefined
              ? parentRecord.subagents.find(
                  (task) => task.origin === "app_owned" && task.id === delegatedTaskId,
                )
              : undefined);
          if (matchedTask === undefined) {
            lineageLookupFailed = true;
            break;
          }
          if (
            isIndependentReviewerTask(matchedTask, matchedTask.title ?? currentLineageThread.title)
          ) {
            lineageIndependentReviewer = true;
            if (depth === 0 && matchedTask.assignedRole !== undefined) {
              const normalizedAssigned = matchedTask.assignedRole.trim().toLowerCase();
              if (normalizedAssigned.length > 0) lineageRoleFromParent = normalizedAssigned;
            }
            break;
          }
          if (depth === 0) {
            const evidence = delegatedRoleEvidence(matchedTask, currentLineageThread.title);
            const normalizedAssigned = matchedTask.assignedRole?.trim().toLowerCase();
            lineageRoleFromParent =
              normalizeDelegatedRole(
                evidence.role ?? delegatedRoleFromPrompt(evidence.prompt),
              )?.toLowerCase() ??
              (normalizedAssigned !== undefined && normalizedAssigned.length > 0
                ? normalizedAssigned
                : undefined);
          }
          currentLineageThread = parentRecord.thread;
        }
        const resolvedDelegatedRole = lineageIndependentReviewer
          ? lineageRoleFromParent !== undefined && isIndependentReviewerRole(lineageRoleFromParent)
            ? lineageRoleFromParent
            : "reviewer"
          : (taskContext?.ownerRole ?? lineageRoleFromParent ?? inferredDelegatedRole);
        const roleEstablished =
          resolvedDelegatedRole !== undefined &&
          !lineageLookupFailed &&
          (!taskContextReadFailed || lineageRoleFromParent !== undefined);
        const omitPeerNotes = lineageIndependentReviewer || !roleEstablished;
        if (lineageIndependentReviewer || roleEstablished) {
          adaptiveInstructionOptions = delegatedInstructionOptions(resolvedDelegatedRole);
        }
        const lessonRole = isLessonRole(resolvedDelegatedRole)
          ? resolvedDelegatedRole
          : lineageIndependentReviewer
            ? "reviewer"
            : undefined;
        const selection = yield* loadSimContext({
          root: primaryRoot,
          ...(teamScope === undefined ? {} : { teamScope, skipTelemetry: true }),
          omitEmptyTeamState: true,
          omitPeerNotes,
          activeChecklistItemId: taskContext?.checklistItemId,
          delegatedRole: resolvedDelegatedRole,
          lessonRootBinding: binding,
          providerInstanceId: run.providerInstanceId,
          model: run.modelSelection.model,
          domain: inferSimMemoryDomain({ task: contextTask, role: resolvedDelegatedRole }),
          fallbackRoot: project?.workspaceRoot,
          task: contextTask,
          role: lessonRole,
        }).pipe(Effect.catchCause(() => Effect.undefined));
        if (
          selection?.text !== undefined &&
          (hasPreinjectedWorkspaceContextTag(selection.text) ||
            selection.text.includes("<preinjected_team_state"))
        ) {
          teamContextSimMemory = selection.selectedSimMemory;
          preinjectedLessons = selection.preinjectedLessons;
          const rendered =
            selection.text.startsWith(PREINJECTED_ROOT_CONTEXT_GUIDANCE) ||
            !hasPreinjectedWorkspaceDocs(selection.text)
              ? selection.text
              : `${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n${selection.text}`;
          const parentScopeKey = String(
            projection.thread.lineage.parentThreadId ?? projection.thread.id,
          );
          yield* telemetryMonitor.recordContextInjection({
            scopeKey: parentScopeKey,
            agentId: String(projection.thread.id),
            bytes: utf8ByteLength(rendered),
          });
          return rendered;
        }
        return undefined;
      });
      if (
        teamContext === undefined &&
        canInjectDelegatedWorktreeContext &&
        providerThread.nativeThreadRef === null
      ) {
        teamContext = yield* loadDelegatedWorktreeContext();
      }
      let compactionLedgerNote: string | undefined;
      const buildPromptNote = () =>
        [
          restartNote,
          modelSwitchNote,
          hostEnvironmentNote,
          sessionCheckoutNote,
          teamContext,
          adaptiveContextNote,
          compactionLedgerNote,
        ]
          .filter(Boolean)
          .join("\n\n");
      const tokenCap = yield* handoffTokenCapConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
      );
      const readFullTurnStartHistory = yield* Effect.cached(
        projectionStore.getTurnStartHistory(input.threadId),
      );
      const readFreshBoundaryState = yield* Effect.cached(
        Effect.gen(function* () {
          const freshContextRuns = projection.runs.filter(
            (candidate) => candidate.freshContext === true,
          );
          if (freshContextRuns.length === 0) {
            return {
              boundaryOrdinal: 0,
              turnItems: projection.turnItems,
            };
          }
          const missingFreshRunIds = freshContextRuns
            .filter((candidate) => candidate.id !== run.id)
            .map((candidate) => candidate.id);
          const freshRunItems =
            missingFreshRunIds.length === 0
              ? projection.turnItems
              : yield* projectionStore
                  .getThreadRecords(input.threadId, ["turnItems"], {
                    turnItemTypes: ["user_message"],
                    turnItemRunIds: missingFreshRunIds,
                  })
                  .pipe(
                    Effect.map((records) => [...projection.turnItems, ...records.turnItems]),
                    Effect.catchCause(() => Effect.succeed(projection.turnItems)),
                  );
          return {
            boundaryOrdinal: contextBoundaryOrdinal({
              runs: projection.runs,
              turnItems: freshRunItems,
            }),
            turnItems: freshRunItems,
          };
        }),
      );
      const runsById = new Map(
        projection.runs.map((candidate) => [candidate.id, candidate] as const),
      );
      const attemptsById = new Map(
        projection.attempts.map((candidate) => [candidate.id, candidate] as const),
      );
      const providerThreadsById = new Map(
        projection.providerThreads.map((candidate) => [candidate.id, candidate] as const),
      );
      const contextTransfersById = new Map(
        projection.contextTransfers.map((candidate) => [candidate.id, candidate] as const),
      );
      const deliveredAttemptIds = new Set(deliveredProviderTurns.map((turn) => turn.runAttemptId));
      const deliveredTurnIdsByAttemptId = new Map<
        RunAttemptId,
        Array<OrchestrationV2ThreadProjection["providerTurns"][number]["id"]>
      >();
      for (const turn of deliveredProviderTurns) {
        if (turn.runAttemptId === null) continue;
        let list = deliveredTurnIdsByAttemptId.get(turn.runAttemptId);
        if (list === undefined) {
          list = [];
          deliveredTurnIdsByAttemptId.set(turn.runAttemptId, list);
        }
        list.push(turn.id);
      }
      const latestAcceptedAttemptOrdinalByRun = new Map<RunId, number>();
      for (const candidateAttempt of projection.attempts) {
        if (!deliveredAttemptIds.has(candidateAttempt.id)) continue;
        const previous = latestAcceptedAttemptOrdinalByRun.get(candidateAttempt.runId) ?? 0;
        if (candidateAttempt.attemptOrdinal > previous) {
          latestAcceptedAttemptOrdinalByRun.set(
            candidateAttempt.runId,
            candidateAttempt.attemptOrdinal,
          );
        }
      }
      const isMixedSteeringMissedRun = (source: OrchestrationV2Run): boolean => {
        const active =
          source.activeAttemptId === null ? undefined : attemptsById.get(source.activeAttemptId);
        if (active === undefined || active.reason !== "steering_restart") return false;
        if (deliveredAttemptIds.has(active.id)) return false;
        const latestAccepted = latestAcceptedAttemptOrdinalByRun.get(source.id) ?? 0;
        return latestAccepted > 0 && active.attemptOrdinal > latestAccepted;
      };
      const isUndeliveredSteeringUserItem = (
        item: OrchestrationV2TurnItem,
        source: OrchestrationV2Run,
      ): boolean =>
        item.type === "user_message" &&
        item.messageId === source.userMessageId &&
        (source.rootNodeId === null || item.nodeId === null || item.nodeId === source.rootNodeId);
      const isUndeliveredSteeringAttemptItem = (
        item: OrchestrationV2TurnItem,
        source: OrchestrationV2Run,
      ): boolean =>
        isUndeliveredSteeringUserItem(item, source) ||
        (source.rootNodeId !== null && item.nodeId === source.rootNodeId);
      const isEarlierConfirmedAttempt = (
        candidateRun: OrchestrationV2Run,
        candidateAttempt: OrchestrationV2RunAttempt,
      ): boolean =>
        candidateRun.ordinal < run.ordinal ||
        (candidateRun.id === run.id && candidateAttempt.attemptOrdinal < attempt.attemptOrdinal);
      const buildDestinationAcceptedByRun = (params: {
        readonly matchingAttempts: ReadonlyArray<OrchestrationV2RunAttempt>;
        readonly freshBoundaryOrdinal: number;
        readonly mixedSteeringByRunId: ReadonlyMap<RunId, OrchestrationV2Run>;
      }) => {
        const destAcceptedByRun = new Map<
          RunId,
          {
            readonly rootNodeIds: Set<OrchestrationV2RunAttempt["rootNodeId"]>;
            readonly turnIds: Set<OrchestrationV2ThreadProjection["providerTurns"][number]["id"]>;
          }
        >();
        for (const candidateAttempt of params.matchingAttempts) {
          const source = runsById.get(candidateAttempt.runId);
          if (
            source === undefined ||
            !isEarlierConfirmedAttempt(source, candidateAttempt) ||
            source.ordinal < params.freshBoundaryOrdinal ||
            source.status === "rolled_back"
          ) {
            continue;
          }
          let entry = destAcceptedByRun.get(source.id);
          if (entry === undefined) {
            entry = { rootNodeIds: new Set(), turnIds: new Set() };
            destAcceptedByRun.set(source.id, entry);
          }
          const mixed =
            params.mixedSteeringByRunId.get(source.id) ??
            (isMixedSteeringMissedRun(source) ? source : undefined);
          if (mixed === undefined || candidateAttempt.rootNodeId !== mixed.rootNodeId) {
            entry.rootNodeIds.add(candidateAttempt.rootNodeId);
          }
          for (const turnId of deliveredTurnIdsByAttemptId.get(candidateAttempt.id) ?? []) {
            entry.turnIds.add(turnId);
          }
        }
        return destAcceptedByRun;
      };
      const isItemAcceptedOnDestinationRun = (params: {
        readonly item: OrchestrationV2TurnItem;
        readonly destAcceptedByRun: ReturnType<typeof buildDestinationAcceptedByRun>;
        readonly stoppedUnsent: Effect.Success<typeof readStoppedUnsentInputState>;
        readonly mixedSteeringByRunId: ReadonlyMap<RunId, OrchestrationV2Run>;
      }): boolean => {
        const { item, destAcceptedByRun, stoppedUnsent, mixedSteeringByRunId } = params;
        if (item.threadId !== projection.thread.id || item.runId === null) return false;
        if (stoppedUnsent.isStoppedUnsentAttemptItem(item)) return false;
        const runAccepted = destAcceptedByRun.get(item.runId);
        if (runAccepted === undefined) return false;
        const source = runsById.get(item.runId);
        if (source === undefined) return false;
        const mixed =
          mixedSteeringByRunId.get(source.id) ??
          (isMixedSteeringMissedRun(source) ? source : undefined);
        if (mixed !== undefined && isUndeliveredSteeringAttemptItem(item, mixed)) {
          return false;
        }
        const matchesRoot = item.nodeId !== null && runAccepted.rootNodeIds.has(item.nodeId);
        const matchesTurn =
          item.providerTurnId !== null && runAccepted.turnIds.has(item.providerTurnId);
        return matchesRoot || matchesTurn;
      };
      const isRetiredByAttachmentReceipt = (
        item: UserTurnItem,
        freshBoundaryOrdinal: number,
      ): boolean => {
        const acceptedAttemptId = item.retryAttachmentsAcceptedByAttemptId;
        if (acceptedAttemptId === undefined) return false;
        const acceptedAttempt = attemptsById.get(acceptedAttemptId);
        if (acceptedAttempt === undefined) return false;
        if (!deliveredAttemptIds.has(acceptedAttempt.id)) return false;
        if (acceptedAttempt.retryAttachmentPolicy === "deferred") return false;
        const acceptedRun = runsById.get(acceptedAttempt.runId);
        if (
          acceptedRun === undefined ||
          acceptedRun.status === "rolled_back" ||
          !isEarlierConfirmedAttempt(acceptedRun, acceptedAttempt) ||
          acceptedRun.ordinal < freshBoundaryOrdinal
        ) {
          return false;
        }
        return true;
      };
      const readStoppedUnsentInputState = yield* Effect.cached(
        Effect.gen(function* () {
          interface StoppedUnsentInput {
            readonly run: OrchestrationV2Run;
            readonly attemptRootNodeId: OrchestrationV2RunAttempt["rootNodeId"] | null;
            readonly messageId: OrchestrationV2ConversationMessage["id"];
            readonly itemId: OrchestrationV2TurnItem["id"];
            readonly interruptResultItemId: OrchestrationV2TurnItem["id"];
            readonly hasEarlierAcceptedAttempt: boolean;
          }
          const byRunId = new Map<RunId, StoppedUnsentInput>();
          const eligibleStoppedRuns = projection.runs.filter(
            (source) =>
              source.ordinal < run.ordinal &&
              source.status !== "rolled_back" &&
              (source.status === "failed" ||
                source.status === "interrupted" ||
                source.status === "cancelled") &&
              (source.activeAttemptId === null || !deliveredAttemptIds.has(source.activeAttemptId)),
          );
          if (eligibleStoppedRuns.length > 0) {
            const eligibleRunIds = eligibleStoppedRuns.map((source) => source.id);
            const { turnItems: localStopRequests } = yield* projectionStore
              .getThreadRecords(input.threadId, ["turnItems"], {
                turnItemTypes: ["run_interrupt_request"],
                turnItemRunIds: eligibleRunIds,
              })
              .pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () =>
                    Effect.succeed({ turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem> }),
                }),
              );
            const recordStopped = (
              source: OrchestrationV2Run,
              attemptRootNodeId: OrchestrationV2RunAttempt["rootNodeId"] | null,
            ) => {
              byRunId.set(source.id, {
                run: source,
                attemptRootNodeId,
                messageId: source.userMessageId,
                itemId: idAllocator.derive.userTurnItem({ messageId: source.userMessageId }),
                interruptResultItemId: idAllocator.derive.runSignalTurnItem({
                  runId: source.id,
                  signal: "interrupt-result",
                }),
                hasEarlierAcceptedAttempt:
                  (latestAcceptedAttemptOrdinalByRun.get(source.id) ?? 0) > 0,
              });
            };
            const parentCandidates: Array<{
              readonly source: OrchestrationV2Run;
              readonly attemptRootNodeId: OrchestrationV2RunAttempt["rootNodeId"] | null;
              readonly taskId: NodeId;
            }> = [];
            for (const source of eligibleStoppedRuns) {
              const activeAttempt =
                source.activeAttemptId === null
                  ? undefined
                  : attemptsById.get(source.activeAttemptId);
              const attemptRootNodeId = activeAttempt?.rootNodeId ?? source.rootNodeId;
              const hasEarlierAccepted =
                (latestAcceptedAttemptOrdinalByRun.get(source.id) ?? 0) > 0;
              const locallyStopped = localStopRequests.some(
                (req) =>
                  req.type === "run_interrupt_request" &&
                  req.threadId === projection.thread.id &&
                  req.runId === source.id &&
                  (req.nodeId === null
                    ? attemptRootNodeId === null || !hasEarlierAccepted
                    : attemptRootNodeId !== null && req.nodeId === attemptRootNodeId),
              );
              if (locallyStopped) {
                recordStopped(source, attemptRootNodeId);
                continue;
              }
              if (
                projection.thread.lineage.relationshipToParent === "subagent" &&
                projection.thread.lineage.parentThreadId !== null
              ) {
                const taskId =
                  source.delegatedTaskId ??
                  (projection.thread.forkedFrom?.type === "node"
                    ? projection.thread.forkedFrom.nodeId
                    : undefined);
                if (taskId !== undefined) {
                  parentCandidates.push({ source, attemptRootNodeId, taskId });
                }
              }
            }
            if (parentCandidates.length > 0 && projection.thread.lineage.parentThreadId !== null) {
              const parentThreadId = projection.thread.lineage.parentThreadId;
              const taskIds = Array.from(
                new Set(parentCandidates.map((candidate) => candidate.taskId)),
              );
              const { subagents: parentSubagents } = yield* projectionStore
                .getThreadRecords(parentThreadId, ["subagents"], {
                  subagentIds: taskIds,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () =>
                      Effect.succeed({ subagents: [] as ReadonlyArray<OrchestrationV2Subagent> }),
                  }),
                );
              const activeTaskById = new Map<NodeId, OrchestrationV2Subagent>();
              for (const task of parentSubagents) {
                if (
                  task.runId !== null &&
                  task.result === null &&
                  isOrchestrationV2WorkActive(task.status)
                ) {
                  activeTaskById.set(task.id, task);
                }
              }
              const activeParentRunIds = Array.from(
                new Set(
                  Array.from(activeTaskById.values()).flatMap((task) =>
                    task.runId === null ? [] : [task.runId],
                  ),
                ),
              );
              if (activeParentRunIds.length > 0) {
                const { turnItems: parentStopRequests } = yield* projectionStore
                  .getThreadRecords(parentThreadId, ["turnItems"], {
                    turnItemTypes: ["run_interrupt_request"],
                    turnItemRunIds: activeParentRunIds,
                  })
                  .pipe(
                    Effect.catchTags({
                      ProjectionStoreThreadNotFoundError: () =>
                        Effect.succeed({ turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem> }),
                    }),
                  );
                const stoppedParentRunIds = new Set(
                  parentStopRequests
                    .filter(
                      (req) =>
                        req.type === "run_interrupt_request" &&
                        req.threadId === parentThreadId &&
                        req.runId !== null,
                    )
                    .map((req) => req.runId!),
                );
                for (const candidate of parentCandidates) {
                  const task = activeTaskById.get(candidate.taskId);
                  if (
                    task !== undefined &&
                    task.runId !== null &&
                    stoppedParentRunIds.has(task.runId)
                  ) {
                    recordStopped(candidate.source, candidate.attemptRootNodeId);
                  }
                }
              }
            }
          }
          const isStoppedUnsentUserItem = (item: OrchestrationV2TurnItem): boolean => {
            if (item.threadId !== projection.thread.id || item.type !== "user_message") {
              return false;
            }
            const entry = item.runId === null ? undefined : byRunId.get(item.runId);
            if (entry === undefined) return false;
            if (item.id !== entry.itemId && item.messageId !== entry.messageId) return false;
            return (
              entry.attemptRootNodeId === null ||
              item.nodeId === null ||
              item.nodeId === entry.attemptRootNodeId
            );
          };
          const isStoppedUnsentAttemptItem = (item: OrchestrationV2TurnItem): boolean => {
            if (isStoppedUnsentUserItem(item)) return true;
            if (item.threadId !== projection.thread.id || item.runId === null) return false;
            const entry = byRunId.get(item.runId);
            if (entry === undefined) return false;
            if (entry.attemptRootNodeId !== null && item.nodeId === entry.attemptRootNodeId) {
              return true;
            }
            return (
              !entry.hasEarlierAcceptedAttempt &&
              item.nodeId === null &&
              item.type !== "user_message"
            );
          };
          const isStoppedUnsentHandoffEntry = (
            entry: NonNullable<OrchestrationV2ContextHandoff["history"]>["messages"][number],
            resolvedUserItem?: UserTurnItem,
          ): boolean => {
            if (entry.threadId !== projection.thread.id || entry.runId === null) return false;
            const stopped = byRunId.get(entry.runId);
            if (stopped === undefined) return false;
            if (entry.role === "user" && entry.kind === "user_message") {
              if (entry.itemId === stopped.itemId) return true;
              return resolvedUserItem !== undefined && isStoppedUnsentUserItem(resolvedUserItem);
            }
            if (!stopped.hasEarlierAcceptedAttempt) return true;
            return (
              entry.kind === "run_interrupt_result" &&
              entry.itemId === stopped.interruptResultItemId
            );
          };
          return {
            byRunId,
            isStoppedUnsentUserItem,
            isStoppedUnsentAttemptItem,
            isStoppedUnsentHandoffEntry,
          };
        }),
      );

      interface AcceptedResumeCoverageEntry {
        readonly sourceThreadId: ThreadId;
        readonly sourceRunId: RunId;
        readonly sourceRunOrdinal: number;
        readonly sourceMessageId: OrchestrationV2ConversationMessage["id"];
        readonly sourceItemId: OrchestrationV2TurnItem["id"];
        readonly continuationRunId: RunId;
        readonly continuationRunOrdinal: number;
        readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        readonly nativeThreadId: string | undefined;
      }

      const readAcceptedResumeCoverage = yield* Effect.cached(
        Effect.gen(function* () {
          const candidateContinuations: Array<{
            readonly continuationRun: OrchestrationV2Run;
            readonly continuationAttempt: OrchestrationV2RunAttempt;
            readonly unsentSource: OrchestrationV2Run;
          }> = [];
          for (const candidateAttempt of projection.attempts) {
            if (
              candidateAttempt.reason === "steering_restart" ||
              !deliveredAttemptIds.has(candidateAttempt.id)
            ) {
              continue;
            }
            const continuationRun = runsById.get(candidateAttempt.runId);
            if (
              continuationRun === undefined ||
              !isEarlierConfirmedAttempt(continuationRun, candidateAttempt) ||
              continuationRun.status === "rolled_back" ||
              continuationRun.manualContinuationOfRunId === undefined
            ) {
              continue;
            }
            const unsentSource = unsentManualContinuationSource(continuationRun, projection);
            if (
              unsentSource === undefined ||
              unsentSource.status === "rolled_back" ||
              unsentSource.ordinal >= run.ordinal
            ) {
              continue;
            }
            candidateContinuations.push({
              continuationRun,
              continuationAttempt: candidateAttempt,
              unsentSource,
            });
          }

          const entries: Array<AcceptedResumeCoverageEntry> = [];
          const bySourceRunId = new Map<RunId, Array<AcceptedResumeCoverageEntry>>();

          if (candidateContinuations.length > 0) {
            const unsteered = candidateContinuations.filter(
              ({ continuationRun, continuationAttempt }) =>
                continuationRun.rootNodeId === continuationAttempt.rootNodeId,
            );
            const steered = candidateContinuations.filter(
              ({ continuationRun, continuationAttempt }) =>
                continuationRun.rootNodeId !== continuationAttempt.rootNodeId,
            );

            const resolvedMessages = new Map<
              OrchestrationV2ConversationMessage["id"],
              OrchestrationV2ConversationMessage
            >();
            if (unsteered.length > 0) {
              const unsteeredMessages = yield* lookupMessagesById(
                unsteered.map(({ continuationRun }) => continuationRun.userMessageId),
              );
              for (const [id, msg] of unsteeredMessages) {
                resolvedMessages.set(id, msg);
              }
            }

            const steeredMessageByAttemptId = new Map<
              RunAttemptId,
              OrchestrationV2ConversationMessage
            >();
            if (steered.length > 0) {
              const steeredRunIds = Array.from(
                new Set(steered.map(({ continuationRun }) => continuationRun.id)),
              );
              const { messages: steeredRunUserMessages } = yield* projectionStore
                .getThreadRecords(input.threadId, ["messages"], {
                  messageRoles: ["user"],
                  messageRunIds: steeredRunIds,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () =>
                      Effect.succeed({
                        messages: [] as ReadonlyArray<OrchestrationV2ConversationMessage>,
                      }),
                  }),
                );
              const unresolvedSteered: Array<(typeof steered)[number]> = [];
              for (const entry of steered) {
                const matched = steeredRunUserMessages.find(
                  (msg) =>
                    msg.threadId === projection.thread.id &&
                    msg.runId === entry.continuationRun.id &&
                    msg.nodeId === entry.continuationAttempt.rootNodeId,
                );
                if (matched !== undefined) {
                  steeredMessageByAttemptId.set(entry.continuationAttempt.id, matched);
                } else {
                  unresolvedSteered.push(entry);
                }
              }
              if (unresolvedSteered.length > 0) {
                const fallbackRunIds = Array.from(
                  new Set(unresolvedSteered.map(({ continuationRun }) => continuationRun.id)),
                );
                const loadedRuns = loadedUserItemRunsByThread.get(input.threadId);
                const runsToFetch = fallbackRunIds.filter(
                  (candidateRunId) => !loadedRuns?.has(candidateRunId),
                );
                if (runsToFetch.length > 0) {
                  let targetLoadedRuns = loadedRuns;
                  if (targetLoadedRuns === undefined) {
                    targetLoadedRuns = new Set();
                    loadedUserItemRunsByThread.set(input.threadId, targetLoadedRuns);
                  }
                  for (const candidateRunId of runsToFetch) {
                    targetLoadedRuns.add(candidateRunId);
                  }
                  const { turnItems: continuationUserItems } = yield* projectionStore
                    .getThreadRecords(input.threadId, ["turnItems"], {
                      turnItemTypes: ["user_message"],
                      turnItemRunIds: runsToFetch,
                    })
                    .pipe(
                      Effect.catchTags({
                        ProjectionStoreThreadNotFoundError: () =>
                          Effect.succeed({
                            turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem>,
                          }),
                      }),
                    );
                  recordCachedUserItems(continuationUserItems);
                }
                const cachedThreadUserItems = Array.from(
                  cachedUserItemsByThread.get(input.threadId)?.values() ?? [],
                );
                const fallbackMatched = unresolvedSteered.flatMap((entry) => {
                  const messageId = cachedThreadUserItems.find(
                    (item) =>
                      item.runId === entry.continuationRun.id &&
                      item.nodeId === entry.continuationAttempt.rootNodeId,
                  )?.messageId;
                  return messageId === undefined ? [] : [{ entry, messageId }];
                });
                if (fallbackMatched.length > 0) {
                  const fallbackMessages = yield* lookupMessagesById(
                    fallbackMatched.map(({ messageId }) => messageId),
                  );
                  for (const { entry, messageId } of fallbackMatched) {
                    const msg = fallbackMessages.get(messageId);
                    if (msg !== undefined) {
                      steeredMessageByAttemptId.set(entry.continuationAttempt.id, msg);
                    }
                  }
                }
              }
            }

            for (const entry of candidateContinuations) {
              const continuationMessage =
                entry.continuationRun.rootNodeId === entry.continuationAttempt.rootNodeId
                  ? resolvedMessages.get(entry.continuationRun.userMessageId)
                  : steeredMessageByAttemptId.get(entry.continuationAttempt.id);
              if (
                continuationMessage === undefined ||
                continuationMessage.role !== "user" ||
                continuationMessage.text !== ""
              ) {
                continue;
              }
              const record: AcceptedResumeCoverageEntry = {
                sourceThreadId: projection.thread.id,
                sourceRunId: entry.unsentSource.id,
                sourceRunOrdinal: entry.unsentSource.ordinal,
                sourceMessageId: entry.unsentSource.userMessageId,
                sourceItemId: idAllocator.derive.userTurnItem({
                  messageId: entry.unsentSource.userMessageId,
                }),
                continuationRunId: entry.continuationRun.id,
                continuationRunOrdinal: entry.continuationRun.ordinal,
                providerThreadId: entry.continuationAttempt.providerThreadId,
                nativeThreadId: entry.continuationAttempt.nativeThreadId,
              };
              entries.push(record);
              let list = bySourceRunId.get(record.sourceRunId);
              if (list === undefined) {
                list = [];
                bySourceRunId.set(record.sourceRunId, list);
              }
              list.push(record);
            }
          }

          const matchesSource = (
            cov: AcceptedResumeCoverageEntry,
            source: {
              readonly threadId: ThreadId;
              readonly runId: RunId | null;
              readonly itemId: OrchestrationV2TurnItem["id"];
              readonly messageId?: OrchestrationV2ConversationMessage["id"] | undefined;
            },
            minOrdinal: number,
          ): boolean =>
            source.threadId === cov.sourceThreadId &&
            source.runId === cov.sourceRunId &&
            cov.sourceRunOrdinal >= minOrdinal &&
            cov.continuationRunOrdinal >= minOrdinal &&
            (source.itemId === cov.sourceItemId ||
              (source.messageId !== undefined && source.messageId === cov.sourceMessageId));

          const isAcceptedForHistory = (
            source: {
              readonly threadId: ThreadId;
              readonly runId: RunId | null;
              readonly itemId: OrchestrationV2TurnItem["id"];
              readonly messageId?: OrchestrationV2ConversationMessage["id"] | undefined;
            },
            minOrdinal: number,
          ): boolean => {
            if (source.runId === null) return false;
            const list = bySourceRunId.get(source.runId);
            return list !== undefined && list.some((cov) => matchesSource(cov, source, minOrdinal));
          };

          const isAcceptedOnDestination = (
            source: {
              readonly threadId: ThreadId;
              readonly runId: RunId | null;
              readonly itemId: OrchestrationV2TurnItem["id"];
              readonly messageId?: OrchestrationV2ConversationMessage["id"] | undefined;
            },
            targetProviderThreadId: OrchestrationV2ProviderThread["id"],
            targetNativeThreadId: string | undefined,
            minOrdinal: number,
          ): boolean => {
            if (source.runId === null || targetNativeThreadId === undefined) return false;
            const list = bySourceRunId.get(source.runId);
            return (
              list !== undefined &&
              list.some(
                (cov) =>
                  matchesSource(cov, source, minOrdinal) &&
                  cov.providerThreadId === targetProviderThreadId &&
                  cov.nativeThreadId !== undefined &&
                  cov.nativeThreadId === targetNativeThreadId,
              )
            );
          };

          const acceptedItemIdsForDestination = (
            targetProviderThreadId: OrchestrationV2ProviderThread["id"],
            targetNativeThreadId: string | undefined,
            minOrdinal: number,
          ): ReadonlyArray<OrchestrationV2TurnItem["id"]> => {
            if (targetNativeThreadId === undefined || entries.length === 0) return [];
            const ids: Array<OrchestrationV2TurnItem["id"]> = [];
            for (const cov of entries) {
              if (
                cov.sourceRunOrdinal >= minOrdinal &&
                cov.continuationRunOrdinal >= minOrdinal &&
                cov.providerThreadId === targetProviderThreadId &&
                cov.nativeThreadId !== undefined &&
                cov.nativeThreadId === targetNativeThreadId
              ) {
                ids.push(cov.sourceItemId);
              }
            }
            return ids;
          };

          return {
            entries,
            isAcceptedForHistory,
            isAcceptedOnDestination,
            acceptedItemIdsForDestination,
          };
        }),
      );

      const handoffContextForThread = (
        loadedProviderThread: OrchestrationV2ProviderThread,
        stoppedUnsent: Effect.Success<typeof readStoppedUnsentInputState>,
      ) => {
        const acceptedAttempts = projection.attempts.filter(
          (source) =>
            source.providerThreadId === providerThread.id && deliveredAttemptIds.has(source.id),
        );
        const acceptedRunIds = new Set(acceptedAttempts.map((source) => source.runId));
        const measuredContext = latestNativeContextUsage(projection, providerThread);
        const previousSelection =
          measuredContext?.modelSelection ??
          projection.runs.findLast(
            (source) =>
              source.ordinal < run.ordinal &&
              source.startedAt !== null &&
              source.providerThreadId === providerThread.id &&
              (source.status === "completed" ||
                acceptedRunIds.has(source.id) ||
                !projection.providerTurns.some(
                  (turn) =>
                    turn.runAttemptId === source.activeAttemptId &&
                    ProviderAdapter.isPromptUnsent(turn),
                )),
          )?.modelSelection;
        const sameSelection =
          previousSelection === undefined ||
          modelSelectionsEqual(previousSelection, run.modelSelection);
        const sameNativeThread =
          loadedProviderThread.nativeThreadRef?.nativeId ===
          providerThread.nativeThreadRef?.nativeId;
        const threadUsage = loadedProviderThread.contextUsage ?? providerThread.contextUsage;
        const previousUsage = measuredContext
          ? { ...threadUsage, ...measuredContext.usage }
          : threadUsage;
        const reuseTelemetry =
          sameSelection ||
          (previousSelection !== undefined &&
            session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);
        const knownModelWindow = session.getModelContextWindow?.(
          run.modelSelection,
          resolvedRuntimePolicy.cwd,
        );
        const handoffUsage = contextUsageForHandoff({
          sameNativeThread,
          sameSelection,
          reuseTelemetry,
          previousUsage,
          knownModelWindow,
        });
        const targetNativeThreadId = loadedProviderThread.nativeThreadRef?.nativeId ?? undefined;
        const settledHandoffs = projection.contextHandoffs.filter(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === targetNativeThreadId &&
            handoff.delivery?.status !== "pending",
        );
        const deliveredItemIds = new Set(
          settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
        );
        const coveredItemIds = new Set([
          ...deliveredItemIds,
          ...settledHandoffs.flatMap((handoff) => handoff.delivery?.omittedItemIds ?? []),
        ]);
        const matchingDestAcceptedAttempts =
          targetNativeThreadId === undefined
            ? []
            : acceptedAttempts.filter(
                (source) =>
                  source.nativeThreadId !== undefined &&
                  source.nativeThreadId === targetNativeThreadId,
              );
        const nativeInputRunIds = new Set(
          matchingDestAcceptedAttempts.map((source) => source.runId),
        );
        const legacyInputRunIds = new Set(
          acceptedAttempts
            .filter((source) => source.nativeThreadId === undefined)
            .map((source) => source.runId),
        );
        const legacyRecoveredRunIds = new Set(
          projection.runs
            .filter(
              (source) =>
                source.providerThreadId === providerThread.id &&
                settledHandoffs.some(
                  (handoff) =>
                    handoff.strategy === "full_thread_summary" &&
                    handoff.fromProviderThreadIds.includes(providerThread.id) &&
                    source.ordinal >= handoff.coveredRunOrdinals.from &&
                    source.ordinal <= handoff.coveredRunOrdinals.to,
                ),
            )
            .map((source) => source.id),
        );
        const missedRuns = projection.runs.filter(
          (source) =>
            source.ordinal < run.ordinal &&
            source.providerThreadId === providerThread.id &&
            (source.status === "failed" || source.status === "interrupted") &&
            !deliveredAttemptIds.has(source.activeAttemptId) &&
            !stoppedUnsent.byRunId.has(source.id),
        );
        const missedRunIds = new Set(missedRuns.map((source) => source.id));
        const mixedSteeringMissedRunById = new Map(
          missedRuns.filter(isMixedSteeringMissedRun).map((source) => [source.id, source] as const),
        );
        // Row identity survives recovery; only accepted native input and delivered history occupy the new session.
        const nativeContextEstimate = Effect.gen(function* () {
          if (!sameNativeThread) return 0;
          const [history, { boundaryOrdinal: freshBoundaryOrdinal }, acceptedResumeCoverage] =
            yield* Effect.all([
              readFullTurnStartHistory,
              readFreshBoundaryState,
              stoppedUnsent.byRunId.size > 0 ? readAcceptedResumeCoverage : Effect.undefined,
            ]);
          const destAcceptedByRun = buildDestinationAcceptedByRun({
            matchingAttempts: matchingDestAcceptedAttempts,
            freshBoundaryOrdinal,
            mixedSteeringByRunId: mixedSteeringMissedRunById,
          });
          return history.reduce((sum, item) => {
            const isCurrentAttemptItem =
              item.runId === run.id &&
              (item.nodeId === attempt.rootNodeId ||
                (item.type === "user_message" &&
                  item.messageId === run.userMessageId &&
                  (item.nodeId === null || item.nodeId === attempt.rootNodeId)));
            if (isCurrentAttemptItem) return sum;
            const mixedSource =
              item.runId === null ? undefined : mixedSteeringMissedRunById.get(item.runId);
            const refusedSteeringAttemptItem =
              (mixedSource !== undefined && isUndeliveredSteeringAttemptItem(item, mixedSource)) ||
              stoppedUnsent.isStoppedUnsentAttemptItem(item);
            const acceptedByAttempt = isItemAcceptedOnDestinationRun({
              item,
              destAcceptedByRun,
              stoppedUnsent,
              mixedSteeringByRunId: mixedSteeringMissedRunById,
            });
            const acceptedViaResume =
              !acceptedByAttempt &&
              item.type === "user_message" &&
              acceptedResumeCoverage !== undefined &&
              acceptedResumeCoverage.isAcceptedOnDestination(
                {
                  threadId: item.threadId,
                  runId: item.runId,
                  itemId: item.id,
                  messageId: item.messageId,
                },
                providerThread.id,
                targetNativeThreadId,
                freshBoundaryOrdinal,
              );
            const acceptedUnlinkedHistorical =
              !acceptedByAttempt &&
              !acceptedViaResume &&
              !refusedSteeringAttemptItem &&
              item.runId !== null &&
              item.runId !== run.id &&
              item.nodeId === null &&
              item.providerTurnId === null &&
              item.providerThreadId === providerThread.id &&
              destAcceptedByRun.has(item.runId);
            const legacyAcceptedNatively =
              !acceptedByAttempt &&
              !acceptedViaResume &&
              !acceptedUnlinkedHistorical &&
              !refusedSteeringAttemptItem &&
              item.runId !== null &&
              item.runId !== run.id &&
              item.providerThreadId === providerThread.id &&
              legacyInputRunIds.has(item.runId) &&
              (runsById.get(item.runId)?.ordinal ?? 0) >= freshBoundaryOrdinal &&
              !coveredItemIds.has(item.id) &&
              !legacyRecoveredRunIds.has(item.runId);
            const acceptedNatively =
              acceptedByAttempt ||
              acceptedViaResume ||
              acceptedUnlinkedHistorical ||
              legacyAcceptedNatively;
            if (!acceptedNatively && !deliveredItemIds.has(item.id)) return sum;
            const historical = historicalMessage(item);
            const nativeAttachments =
              item.type === "user_message" && acceptedNatively
                ? attachmentTokenAllowance(item.attachments)
                : 0;
            return (
              sum +
              (historical === null ? 0 : estimateTextTokens(historical.text)) +
              nativeAttachments
            );
          }, 0);
        });
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
        const budgetProviderThread = {
          ...loadedProviderThread,
          contextUsage: handoffUsage,
        };
        return {
          sameNativeThread,
          targetNativeThreadId,
          settledHandoffs,
          handoffUsage,
          deliveredItemIds,
          coveredItemIds,
          acceptedAttempts,
          matchingDestAcceptedAttempts,
          nativeInputRunIds,
          legacyInputRunIds,
          missedRuns,
          missedRunIds,
          mixedSteeringMissedRunById,
          stoppedUnsent,
          budget: Effect.fn("ProviderTurnStartService.handoffBudget")(function* (
            carriedAttachments: OrchestrationV2ConversationMessage["attachments"] = [],
          ) {
            const currentPromptNote = buildPromptNote();
            const promptAttachments =
              isCompactionCommandMessage(providerMessage) ||
              goalCommand ||
              carriedAttachments.length === 0
                ? providerMessage.attachments
                : [
                    ...carriedAttachments.filter(
                      (carried) =>
                        !providerMessage.attachments.some((current) => current.id === carried.id),
                    ),
                    ...providerMessage.attachments,
                  ];
            return handoffBudget({
              tokenCap,
              modelContextWindow,
              userText: currentPromptNote === "" ? userText : `${currentPromptNote}\n\n${userText}`,
              attachments: promptAttachments,
              providerThread: budgetProviderThread,
              nativeContextEstimate:
                budgetProviderThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate
                  : 0,
            });
          }),
        };
      };
      const sanitizeHistoricalUserItems = Effect.fn(
        "ProviderTurnStartService.sanitizeHistoricalUserItems",
      )(function* (items: ReadonlyArray<OrchestrationV2TurnItem>) {
        if (items.length === 0) return items;
        recordCachedUserItems(items);
        const idsByThread = new Map<ThreadId, Array<OrchestrationV2ConversationMessage["id"]>>();
        for (const item of items) {
          if (item.type !== "user_message") continue;
          let list = idsByThread.get(item.threadId);
          if (list === undefined) {
            list = [];
            idsByThread.set(item.threadId, list);
          }
          list.push(item.messageId);
        }
        if (idsByThread.size === 0) return items;
        const messagesByThread = new Map<
          ThreadId,
          ReadonlyMap<OrchestrationV2ConversationMessage["id"], OrchestrationV2ConversationMessage>
        >();
        for (const [sourceThreadId, messageIds] of idsByThread) {
          messagesByThread.set(
            sourceThreadId,
            yield* lookupMessagesByIdForThread(sourceThreadId, messageIds),
          );
        }
        return items.map((item) => {
          if (item.type !== "user_message") return item;
          const stored = messagesByThread.get(item.threadId)?.get(item.messageId);
          if (stored?.teamRequestText === undefined) return item;
          return { ...item, text: stored.teamRequestText };
        });
      });

      const reconcileStructuredHandoffsForDelivery = Effect.fn(
        "ProviderTurnStartService.reconcileStructuredHandoffsForDelivery",
      )(function* (
        rawHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
        nativeThreadId: string | undefined,
        replayHandoffId?: OrchestrationV2ContextHandoff["id"],
      ) {
        const stoppedUnsent = yield* readStoppedUnsentInputState;
        const { boundaryOrdinal: freshBoundaryOrdinal } = yield* readFreshBoundaryState;
        const acceptedResumeCoverage =
          stoppedUnsent.byRunId.size > 0 ? yield* readAcceptedResumeCoverage : undefined;
        const originalHistoryById = new Map<
          OrchestrationV2ContextHandoff["id"],
          NonNullable<OrchestrationV2ContextHandoff["history"]>
        >();
        const excludedResumeItemIdsByHandoffId = new Map<
          OrchestrationV2ContextHandoff["id"],
          ReadonlyArray<OrchestrationV2TurnItem["id"]>
        >();
        const excludedStoppedItemIdsByHandoffId = new Map<
          OrchestrationV2ContextHandoff["id"],
          ReadonlyArray<OrchestrationV2TurnItem["id"]>
        >();
        const supersededResumeOnlyHandoffs: Array<OrchestrationV2ContextHandoff> = [];
        const supersededStoppedOnlyHandoffs: Array<OrchestrationV2ContextHandoff> = [];

        const isPendingDelivery = (handoff: OrchestrationV2ContextHandoff) =>
          handoff.history !== undefined &&
          handoff.id !== replayHandoffId &&
          (nativeThreadId === undefined ||
            handoff.delivery?.nativeThreadId !== nativeThreadId ||
            handoff.delivery.status === "pending");

        const missingResumedByHandoffId = new Map<
          OrchestrationV2ContextHandoff["id"],
          Array<AcceptedResumeCoverageEntry>
        >();
        if (acceptedResumeCoverage !== undefined && acceptedResumeCoverage.entries.length > 0) {
          const allHandoffItemIds = new Set<OrchestrationV2TurnItem["id"]>();
          for (const handoff of rawHandoffs) {
            for (const entry of handoff.history?.messages ?? []) {
              allHandoffItemIds.add(entry.itemId);
            }
          }
          const assignedSourceItemIds = new Set<OrchestrationV2TurnItem["id"]>();
          for (const handoff of rawHandoffs) {
            if (!isPendingDelivery(handoff)) continue;
            for (const cov of acceptedResumeCoverage.entries) {
              if (
                !stoppedUnsent.byRunId.has(cov.sourceRunId) ||
                cov.sourceRunOrdinal < freshBoundaryOrdinal ||
                cov.continuationRunOrdinal < freshBoundaryOrdinal ||
                allHandoffItemIds.has(cov.sourceItemId) ||
                assignedSourceItemIds.has(cov.sourceItemId) ||
                !handoff.fromProviderThreadIds.includes(cov.providerThreadId) ||
                cov.continuationRunOrdinal < handoff.coveredRunOrdinals.from ||
                cov.continuationRunOrdinal > handoff.coveredRunOrdinals.to
              ) {
                continue;
              }
              if (
                unsentResumeMessageId !== undefined &&
                cov.sourceThreadId === projection.thread.id &&
                (cov.sourceItemId === unsentResumeItemId ||
                  cov.sourceMessageId === unsentResumeMessageId)
              ) {
                continue;
              }
              if (
                acceptedResumeCoverage.isAcceptedOnDestination(
                  {
                    threadId: cov.sourceThreadId,
                    runId: cov.sourceRunId,
                    itemId: cov.sourceItemId,
                    messageId: cov.sourceMessageId,
                  },
                  providerThread.id,
                  nativeThreadId,
                  freshBoundaryOrdinal,
                )
              ) {
                continue;
              }
              assignedSourceItemIds.add(cov.sourceItemId);
              let list = missingResumedByHandoffId.get(handoff.id);
              if (list === undefined) {
                list = [];
                missingResumedByHandoffId.set(handoff.id, list);
              }
              list.push(cov);
            }
          }
        }

        const isPendingStructured = (handoff: OrchestrationV2ContextHandoff) =>
          isPendingDelivery(handoff) &&
          ((handoff.history?.messages.length ?? 0) > 0 ||
            missingResumedByHandoffId.has(handoff.id));

        const runsToLoadByThread = new Map<ThreadId, Set<RunId | null>>();
        let hasInspectableMessages = false;
        const queueRunLoad = (sourceThreadId: ThreadId, candidateRunId: RunId | null) => {
          const loadedRuns = loadedUserItemRunsByThread.get(sourceThreadId);
          if (loadedRuns?.has(candidateRunId)) return;
          let pendingRuns = runsToLoadByThread.get(sourceThreadId);
          if (pendingRuns === undefined) {
            pendingRuns = new Set();
            runsToLoadByThread.set(sourceThreadId, pendingRuns);
          }
          pendingRuns.add(candidateRunId);
        };
        for (const handoff of rawHandoffs) {
          if (!isPendingStructured(handoff)) continue;
          const missingEntries = missingResumedByHandoffId.get(handoff.id);
          if (missingEntries !== undefined && missingEntries.length > 0) {
            hasInspectableMessages = true;
            for (const cov of missingEntries) {
              if (!cachedUserItemsByThread.get(cov.sourceThreadId)?.has(cov.sourceItemId)) {
                queueRunLoad(cov.sourceThreadId, cov.sourceRunId);
              }
            }
          }
          for (const entry of handoff.history!.messages) {
            if (
              entry.threadId === projection.thread.id &&
              entry.runId !== null &&
              stoppedUnsent.byRunId.has(entry.runId)
            ) {
              hasInspectableMessages = true;
            }
            if (entry.role !== "user" || entry.kind !== "user_message") continue;
            hasInspectableMessages = true;
            if (cachedUserItemsByThread.get(entry.threadId)?.has(entry.itemId)) continue;
            queueRunLoad(entry.threadId, entry.runId);
          }
        }
        if (!hasInspectableMessages) {
          return {
            handoffs: rawHandoffs,
            originalHistoryById,
            excludedResumeItemIdsByHandoffId,
            excludedStoppedItemIdsByHandoffId,
            supersededResumeOnlyHandoffs,
            supersededStoppedOnlyHandoffs,
          };
        }

        for (const [sourceThreadId, runIds] of runsToLoadByThread) {
          let loadedRuns = loadedUserItemRunsByThread.get(sourceThreadId);
          if (loadedRuns === undefined) {
            loadedRuns = new Set();
            loadedUserItemRunsByThread.set(sourceThreadId, loadedRuns);
          }
          const runIdList = Array.from(runIds);
          for (const candidateRunId of runIdList) {
            loadedRuns.add(candidateRunId);
          }
          const { turnItems } = yield* projectionStore
            .getThreadRecords(sourceThreadId, ["turnItems"], {
              turnItemTypes: ["user_message"],
              turnItemRunIds: runIdList,
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({ turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem> }),
              }),
            );
          recordCachedUserItems(turnItems);
        }

        const messageIdsByThread = new Map<
          ThreadId,
          Array<OrchestrationV2ConversationMessage["id"]>
        >();
        const queueMessageId = (
          sourceThreadId: ThreadId,
          messageId: OrchestrationV2ConversationMessage["id"],
        ) => {
          let list = messageIdsByThread.get(sourceThreadId);
          if (list === undefined) {
            list = [];
            messageIdsByThread.set(sourceThreadId, list);
          }
          list.push(messageId);
        };
        for (const handoff of rawHandoffs) {
          if (!isPendingStructured(handoff)) continue;
          for (const cov of missingResumedByHandoffId.get(handoff.id) ?? []) {
            const resolvedItem = cachedUserItemsByThread
              .get(cov.sourceThreadId)
              ?.get(cov.sourceItemId);
            if (resolvedItem !== undefined) {
              queueMessageId(cov.sourceThreadId, resolvedItem.messageId);
            }
          }
          for (const entry of handoff.history!.messages) {
            if (entry.role !== "user" || entry.kind !== "user_message") continue;
            const resolvedItem = cachedUserItemsByThread.get(entry.threadId)?.get(entry.itemId);
            if (resolvedItem === undefined) continue;
            queueMessageId(entry.threadId, resolvedItem.messageId);
          }
        }
        const messagesByThread = new Map<
          ThreadId,
          ReadonlyMap<OrchestrationV2ConversationMessage["id"], OrchestrationV2ConversationMessage>
        >();
        for (const [sourceThreadId, messageIds] of messageIdsByThread) {
          messagesByThread.set(
            sourceThreadId,
            yield* lookupMessagesByIdForThread(sourceThreadId, messageIds),
          );
        }

        const reconciled: Array<OrchestrationV2ContextHandoff> = [];
        for (const handoff of rawHandoffs) {
          if (!isPendingStructured(handoff)) {
            reconciled.push(handoff);
            continue;
          }
          const originalHistory = handoff.history!;
          let changed = false;
          const excludedResumeIds: Array<OrchestrationV2TurnItem["id"]> = [];
          const excludedStoppedIds: Array<OrchestrationV2TurnItem["id"]> = [];
          const nextMessages: Array<(typeof originalHistory.messages)[number]> = [];
          let cachedCanReadSelfMessage: boolean | undefined;
          for (const entry of originalHistory.messages) {
            if (entry.role !== "user" || entry.kind !== "user_message") {
              if (stoppedUnsent.isStoppedUnsentHandoffEntry(entry)) {
                changed = true;
                excludedStoppedIds.push(entry.itemId);
                continue;
              }
              nextMessages.push(entry);
              continue;
            }
            const resolvedItem = cachedUserItemsByThread.get(entry.threadId)?.get(entry.itemId);
            const matchesSelectedResume =
              unsentResumeMessageId !== undefined &&
              entry.threadId === projection.thread.id &&
              (entry.itemId === unsentResumeItemId ||
                resolvedItem?.messageId === unsentResumeMessageId);
            if (matchesSelectedResume) {
              changed = true;
              excludedResumeIds.push(entry.itemId);
              continue;
            }
            if (stoppedUnsent.isStoppedUnsentHandoffEntry(entry, resolvedItem)) {
              const sourceRef = {
                threadId: entry.threadId,
                runId: entry.runId,
                itemId: entry.itemId,
                messageId: resolvedItem?.messageId,
              };
              const acceptedForDestination =
                acceptedResumeCoverage !== undefined &&
                acceptedResumeCoverage.isAcceptedForHistory(sourceRef, freshBoundaryOrdinal) &&
                !acceptedResumeCoverage.isAcceptedOnDestination(
                  sourceRef,
                  providerThread.id,
                  nativeThreadId,
                  freshBoundaryOrdinal,
                );
              if (!acceptedForDestination) {
                changed = true;
                excludedStoppedIds.push(entry.itemId);
                continue;
              }
            }
            if (resolvedItem === undefined) {
              nextMessages.push(entry);
              continue;
            }
            const stored = messagesByThread.get(entry.threadId)?.get(resolvedItem.messageId);
            if (stored?.teamRequestText === undefined) {
              nextMessages.push(entry);
              continue;
            }
            const restartDriver = session.driver ?? providerThread.driver;
            const hasRestartComposerContext = (stored.context?.records?.length ?? 0) > 0;
            const restartMessageCanProject =
              entry.threadId === projection.thread.id &&
              resolvedItem.threadId === projection.thread.id &&
              resolvedItem.text === stored.teamRequestText &&
              isCodexAgentMessageCandidate({
                driver: restartDriver,
                message: resolvedItem,
                text: stored.teamRequestText,
                hasComposerContext: hasRestartComposerContext,
              });
            if (restartMessageCanProject && cachedCanReadSelfMessage === undefined) {
              cachedCanReadSelfMessage = yield* McpToolAccess.canDelegatedCallerReadReference({
                callerThreadId: projection.thread.id,
                threads: projectionStore,
                caller: projection.thread,
                target: { tool: "ec_thread_read", threadId: projection.thread.id },
              });
            }
            const sanitizedText = projectCodexAgentMessageText({
              driver: restartDriver,
              message: resolvedItem,
              text: stored.teamRequestText,
              threadId: entry.threadId,
              itemId: entry.itemId,
              persistedText: resolvedItem.text,
              hasComposerContext: hasRestartComposerContext,
              retrievable: restartMessageCanProject && cachedCanReadSelfMessage === true,
            }).text;
            if (sanitizedText !== entry.text) {
              changed = true;
              nextMessages.push({ ...entry, text: sanitizedText });
            } else {
              nextMessages.push(entry);
            }
          }
          for (const cov of missingResumedByHandoffId.get(handoff.id) ?? []) {
            const sourceItem = cachedUserItemsByThread
              .get(cov.sourceThreadId)
              ?.get(cov.sourceItemId);
            if (sourceItem === undefined) continue;
            const stored = messagesByThread.get(sourceItem.threadId)?.get(sourceItem.messageId);
            const sanitizedItem =
              stored?.teamRequestText === undefined
                ? sourceItem
                : { ...sourceItem, text: stored.teamRequestText };
            const materialized = historicalMessage(sanitizedItem);
            if (materialized === null) continue;
            const insertIndex = nextMessages.findIndex(
              (candidate) => candidate.runId === cov.continuationRunId,
            );
            if (insertIndex === -1) {
              nextMessages.unshift(materialized);
            } else {
              nextMessages.splice(insertIndex, 0, materialized);
            }
            changed = true;
          }
          if (
            (excludedResumeIds.length > 0 || excludedStoppedIds.length > 0) &&
            nextMessages.length === 0 &&
            originalHistory.omittedItems === 0
          ) {
            if (excludedResumeIds.length > 0) {
              supersededResumeOnlyHandoffs.push(handoff);
            } else {
              supersededStoppedOnlyHandoffs.push(handoff);
            }
            continue;
          }
          if (!changed) {
            reconciled.push(handoff);
            continue;
          }
          originalHistoryById.set(handoff.id, originalHistory);
          if (excludedResumeIds.length > 0) {
            excludedResumeItemIdsByHandoffId.set(handoff.id, excludedResumeIds);
          }
          if (excludedStoppedIds.length > 0) {
            excludedStoppedItemIdsByHandoffId.set(handoff.id, excludedStoppedIds);
          }
          reconciled.push({
            ...handoff,
            history: {
              ...originalHistory,
              messages: nextMessages,
            },
          });
        }

        return {
          handoffs: reconciled,
          originalHistoryById,
          excludedResumeItemIdsByHandoffId,
          excludedStoppedItemIdsByHandoffId,
          supersededResumeOnlyHandoffs,
          supersededStoppedOnlyHandoffs,
        };
      });

      const prepareRetryHandoff = Effect.fn("ProviderTurnStartService.prepareRetryHandoff")(
        function* (context: ReturnType<typeof handoffContextForThread>) {
          const {
            missedRunIds,
            coveredItemIds,
            matchingDestAcceptedAttempts,
            targetNativeThreadId,
            settledHandoffs,
            mixedSteeringMissedRunById,
            stoppedUnsent,
          } = context;
          const freshBoundary = yield* readFreshBoundaryState;
          const freshBoundaryOrdinal = freshBoundary.boundaryOrdinal;
          const authorizingSwitchHandoffs = projection.contextHandoffs.filter((handoff) => {
            if (
              handoff.threadId !== projection.thread.id ||
              handoff.toProviderThreadId !== providerThread.id ||
              handoff.status !== "ready" ||
              handoff.transferId == null
            ) {
              return false;
            }
            const transfer = contextTransfersById.get(handoff.transferId);
            if (
              transfer === undefined ||
              transfer.type !== "provider_handoff" ||
              transfer.sourceThreadId !== projection.thread.id ||
              transfer.targetThreadId !== projection.thread.id
            ) {
              return false;
            }
            if (handoff.coveredRunOrdinals.to < freshBoundaryOrdinal) return false;
            const targetRun = runsById.get(handoff.targetRunId);
            if (targetRun !== undefined && targetRun.ordinal < freshBoundaryOrdinal) return false;
            return true;
          });
          const earliestAuthorizingTargetOrdinalByRunId = new Map<RunId, number>();
          const switchMissedRuns: Array<OrchestrationV2Run> = [];
          for (const source of projection.runs) {
            if (
              source.ordinal >= run.ordinal ||
              source.ordinal < freshBoundaryOrdinal ||
              source.providerThreadId === null ||
              source.providerThreadId === providerThread.id ||
              (source.status !== "failed" && source.status !== "interrupted") ||
              deliveredAttemptIds.has(source.activeAttemptId) ||
              stoppedUnsent.byRunId.has(source.id)
            ) {
              continue;
            }
            let earliestTargetOrdinal: number | undefined;
            for (const handoff of authorizingSwitchHandoffs) {
              if (
                handoff.fromProviderThreadIds.includes(source.providerThreadId) &&
                source.ordinal >= handoff.coveredRunOrdinals.from &&
                source.ordinal <= handoff.coveredRunOrdinals.to
              ) {
                const targetOrdinal = runsById.get(handoff.targetRunId)?.ordinal ?? run.ordinal;
                if (earliestTargetOrdinal === undefined || targetOrdinal < earliestTargetOrdinal) {
                  earliestTargetOrdinal = targetOrdinal;
                }
              }
            }
            if (earliestTargetOrdinal !== undefined) {
              switchMissedRuns.push(source);
              earliestAuthorizingTargetOrdinalByRunId.set(source.id, earliestTargetOrdinal);
            }
          }
          const switchMissedRunIds = new Set(switchMissedRuns.map((source) => source.id));

          // A natively injected handoff from a refused manual resume leaves its withheld
          // resume item uncovered; recover cross-provider withheld items if not covered later.
          const uncoveredInjectedItemIds = new Set<OrchestrationV2TurnItem["id"]>();
          const uncoveredInjectedRunIds = new Set<RunId>();
          for (const handoff of settledHandoffs) {
            if (handoff.delivery?.status !== "injected" || handoff.history === undefined) continue;
            for (const entry of handoff.history.messages) {
              if (
                entry.threadId !== projection.thread.id ||
                entry.role !== "user" ||
                entry.kind !== "user_message" ||
                entry.runId === null ||
                coveredItemIds.has(entry.itemId) ||
                missedRunIds.has(entry.runId) ||
                stoppedUnsent.isStoppedUnsentHandoffEntry(entry)
              ) {
                continue;
              }
              const source = runsById.get(entry.runId);
              if (
                source === undefined ||
                source.status === "rolled_back" ||
                source.ordinal < freshBoundaryOrdinal ||
                source.ordinal >= run.ordinal
              ) {
                continue;
              }
              uncoveredInjectedItemIds.add(entry.itemId);
              uncoveredInjectedRunIds.add(entry.runId);
            }
          }

          const matchingDestAcceptedRunIds = new Set(
            matchingDestAcceptedAttempts.map((candidate) => candidate.runId),
          );
          const pendingSwitchAcceptedRunIds = new Set<RunId>();
          if (matchingDestAcceptedRunIds.size > 0) {
            for (const handoff of effectiveHandoffs) {
              if (handoff.history === undefined) continue;
              for (const entry of handoff.history.messages) {
                if (
                  entry.threadId === projection.thread.id &&
                  entry.runId !== null &&
                  matchingDestAcceptedRunIds.has(entry.runId)
                ) {
                  pendingSwitchAcceptedRunIds.add(entry.runId);
                }
              }
            }
          }

          const candidateRunIds = Array.from(
            new Set([
              ...missedRunIds,
              ...switchMissedRunIds,
              ...uncoveredInjectedRunIds,
              ...pendingSwitchAcceptedRunIds,
            ]),
          );
          const candidateHistory =
            candidateRunIds.length === 0
              ? []
              : yield* projectionStore.getTurnStartHistory(input.threadId, candidateRunIds);

          const allMixedSteeringRunById = new Map(mixedSteeringMissedRunById);
          for (const source of switchMissedRuns) {
            if (isMixedSteeringMissedRun(source)) {
              allMixedSteeringRunById.set(source.id, source);
            }
          }
          const nativeAcceptedItemIds = new Set<OrchestrationV2TurnItem["id"]>();
          if (matchingDestAcceptedAttempts.length > 0 && candidateHistory.length > 0) {
            const destAcceptedByRun = buildDestinationAcceptedByRun({
              matchingAttempts: matchingDestAcceptedAttempts,
              freshBoundaryOrdinal,
              mixedSteeringByRunId: allMixedSteeringRunById,
            });
            for (const item of candidateHistory) {
              if (
                isItemAcceptedOnDestinationRun({
                  item,
                  destAcceptedByRun,
                  stoppedUnsent,
                  mixedSteeringByRunId: allMixedSteeringRunById,
                })
              ) {
                nativeAcceptedItemIds.add(item.id);
              }
            }
          }
          if (targetNativeThreadId !== undefined) {
            const acceptedResumeCoverage = yield* readAcceptedResumeCoverage;
            for (const coveredId of acceptedResumeCoverage.acceptedItemIdsForDestination(
              providerThread.id,
              targetNativeThreadId,
              freshBoundaryOrdinal,
            )) {
              nativeAcceptedItemIds.add(coveredId);
            }
          }
          const filteredCandidateHistory = candidateHistory.filter((item) => {
            if (item.runId === null) return false;
            if (stoppedUnsent.isStoppedUnsentAttemptItem(item)) return false;
            const mixedSource = allMixedSteeringRunById.get(item.runId);
            if (mixedSource === undefined) return true;
            return isUndeliveredSteeringUserItem(item, mixedSource);
          });
          const missedHistory = filteredCandidateHistory.filter(
            (item) =>
              item.runId !== null &&
              (missedRunIds.has(item.runId) || uncoveredInjectedItemIds.has(item.id)),
          );

          // Derive exact source-item coverage from earlier accepted empty manual continuations
          // on this app thread, provider thread, and recorded native conversation.
          const resumeCoveredItemIds = new Set<OrchestrationV2TurnItem["id"]>();
          const candidateMissedUserItems = missedHistory.filter(
            (item): item is UserTurnItem =>
              item.type === "user_message" &&
              item.threadId === projection.thread.id &&
              item.runId !== null &&
              !coveredItemIds.has(item.id) &&
              !nativeAcceptedItemIds.has(item.id) &&
              !isSelectedUnsentResumeItem(item),
          );
          if (targetNativeThreadId !== undefined && candidateMissedUserItems.length > 0) {
            const acceptedResumeCoverage = yield* readAcceptedResumeCoverage;
            for (const missedItem of candidateMissedUserItems) {
              if (
                acceptedResumeCoverage.isAcceptedOnDestination(
                  {
                    threadId: missedItem.threadId,
                    runId: missedItem.runId,
                    itemId: missedItem.id,
                    messageId: missedItem.messageId,
                  },
                  providerThread.id,
                  targetNativeThreadId,
                  freshBoundaryOrdinal,
                )
              ) {
                resumeCoveredItemIds.add(missedItem.id);
              }
            }
          }

          const rawMissedItems = missedHistory.filter(
            (item) =>
              !coveredItemIds.has(item.id) &&
              !nativeAcceptedItemIds.has(item.id) &&
              !resumeCoveredItemIds.has(item.id) &&
              !isSelectedUnsentResumeItem(item) &&
              historicalMessage(item) !== null,
          );
          const missedItems = yield* sanitizeHistoricalUserItems(rawMissedItems);
          const coveredMissedOrdinals = missedItems
            .flatMap((item) => {
              const source = item.runId === null ? undefined : runsById.get(item.runId);
              return source === undefined ? [] : [source.ordinal];
            })
            .toSorted((left, right) => left - right);
          // The resume fallback summary already covers every earlier run in order. A
          // retry copy after it would rank older missed requests as the newest history.
          const handoffs =
            missedItems.length === 0 || resumeFellBack || coveredMissedOrdinals.length === 0
              ? []
              : [
                  yield* contextHandoffService.prepareProviderHandoff({
                    threadId: projection.thread.id,
                    targetRunId: run.id,
                    transferId: null,
                    fromProviderThreadIds: [providerThread.id],
                    toProviderThreadId: providerThread.id,
                    fromProviderInstanceId: run.providerInstanceId,
                    toProviderInstanceId: run.providerInstanceId,
                    coveredRunOrdinals: {
                      from: coveredMissedOrdinals[0]!,
                      to: coveredMissedOrdinals.at(-1)!,
                    },
                    strategy: "delta_since_target_last_seen",
                    items: missedItems,
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ];

          // History delivery (inline or injected) is text only, so missed images ride on prompts
          // until an eligible per-item receipt retires them. Legacy attempts lacking
          // retryAttachmentPolicy fall back to ordinal inference using source-bound capabilities
          // and targeted empty-resume lookup.
          const allMissedRunIds = new Set([...missedRunIds, ...switchMissedRunIds]);
          const providerSessionsById = new Map(
            projection.providerSessions.map((candidate) => [candidate.id, candidate] as const),
          );
          const isGoalDriverForProviderThread = (
            candidateProviderThreadId: OrchestrationV2ProviderThread["id"],
          ) => {
            if (candidateProviderThreadId === providerThread.id) return goalDriver;
            const candidateThread = providerThreadsById.get(candidateProviderThreadId);
            if (candidateThread === undefined) return false;
            if (candidateThread.driver === "codex" || candidateThread.driver === "claudeAgent") {
              return true;
            }
            const candidateSession =
              candidateThread.providerSessionId === null
                ? undefined
                : providerSessionsById.get(candidateThread.providerSessionId);
            return candidateSession?.capabilities.turns.supportsNativeGoals === true;
          };
          const legacyCandidateAttempts: Array<{
            readonly candidateAttempt: OrchestrationV2RunAttempt;
            readonly source: OrchestrationV2Run;
          }> = [];
          const legacyContinuationMessageIds: Array<OrchestrationV2ConversationMessage["id"]> = [];
          for (const candidateAttempt of projection.attempts) {
            if (!deliveredAttemptIds.has(candidateAttempt.id)) continue;
            if (allMissedRunIds.has(candidateAttempt.runId)) continue;
            // Recorded attempts use exact per-item receipts or explicit deferral; never use ordinal inference.
            if (candidateAttempt.retryAttachmentPolicy !== undefined) continue;
            const source = runsById.get(candidateAttempt.runId);
            if (
              source === undefined ||
              source.ordinal >= run.ordinal ||
              source.status === "rolled_back" ||
              isScheduledFreshRun(source, freshBoundary.turnItems)
            ) {
              continue;
            }
            legacyCandidateAttempts.push({ candidateAttempt, source });
            if (
              source.manualContinuationOfRunId !== undefined &&
              candidateAttempt.reason !== "steering_restart" &&
              !projection.messages.some((candidate) => candidate.id === source.userMessageId)
            ) {
              legacyContinuationMessageIds.push(source.userMessageId);
            }
          }
          const legacyContinuationMessages =
            legacyContinuationMessageIds.length === 0
              ? new Map<
                  OrchestrationV2ConversationMessage["id"],
                  OrchestrationV2ConversationMessage
                >()
              : yield* lookupMessagesById(legacyContinuationMessageIds);
          const lastPromptOrdinalByProviderThread = new Map<
            OrchestrationV2ProviderThread["id"],
            number
          >();
          const acceptedDestPromptOrdinals: Array<number> = [];
          for (const { candidateAttempt, source } of legacyCandidateAttempts) {
            const sourceMessage =
              projection.messages.find((candidate) => candidate.id === source.userMessageId) ??
              legacyContinuationMessages.get(source.userMessageId);
            if (
              sourceMessage !== undefined &&
              (isCompactionCommandMessage(sourceMessage) ||
                (isGoalDriverForProviderThread(candidateAttempt.providerThreadId) &&
                  parseGoalCommand(sourceMessage) !== null) ||
                (source.manualContinuationOfRunId !== undefined &&
                  candidateAttempt.reason !== "steering_restart" &&
                  sourceMessage.text === "" &&
                  sourceMessage.attachments.length === 0 &&
                  unsentManualContinuationSource(source, projection) === undefined))
            ) {
              continue;
            }
            const previousOrdinal =
              lastPromptOrdinalByProviderThread.get(candidateAttempt.providerThreadId) ?? 0;
            if (source.ordinal > previousOrdinal) {
              lastPromptOrdinalByProviderThread.set(
                candidateAttempt.providerThreadId,
                source.ordinal,
              );
            }
            if (candidateAttempt.providerThreadId === providerThread.id) {
              acceptedDestPromptOrdinals.push(source.ordinal);
            }
          }
          const lastSameProviderPromptOrdinal =
            lastPromptOrdinalByProviderThread.get(providerThread.id) ?? 0;
          const attachmentSourceItems: Array<UserTurnItem> = [];
          const seenAttachmentIds = new Set<string>();
          const attachments: Array<OrchestrationV2ConversationMessage["attachments"][number]> = [];
          for (const item of filteredCandidateHistory) {
            if (
              item.type !== "user_message" ||
              item.attachments.length === 0 ||
              item.runId === null
            ) {
              continue;
            }
            if (stoppedUnsent.isStoppedUnsentUserItem(item)) continue;
            if (isRetiredByAttachmentReceipt(item, freshBoundaryOrdinal)) continue;
            const source = runsById.get(item.runId);
            if (
              source === undefined ||
              source.status === "rolled_back" ||
              source.ordinal < freshBoundaryOrdinal
            ) {
              continue;
            }
            const eligibleSameProvider =
              missedRunIds.has(source.id) && source.ordinal > lastSameProviderPromptOrdinal;
            const earliestAuthTargetOrdinal = earliestAuthorizingTargetOrdinalByRunId.get(
              source.id,
            );
            const eligibleSwitch =
              earliestAuthTargetOrdinal !== undefined &&
              source.providerThreadId !== null &&
              source.ordinal >
                (lastPromptOrdinalByProviderThread.get(source.providerThreadId) ?? 0) &&
              !acceptedDestPromptOrdinals.some((ordinal) => ordinal >= earliestAuthTargetOrdinal);
            if (!eligibleSameProvider && !eligibleSwitch) continue;
            attachmentSourceItems.push(item);
            for (const attachment of item.attachments) {
              if (seenAttachmentIds.has(attachment.id)) continue;
              seenAttachmentIds.add(attachment.id);
              attachments.push(attachment);
            }
          }
          return { handoffs, attachments, attachmentSourceItems, nativeAcceptedItemIds };
        },
      );
      const prepareRecoveryHandoff = Effect.fn("ProviderTurnStartService.prepareRecoveryHandoff")(
        function* () {
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "provider_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
          const history = yield* readFullTurnStartHistory;
          const stoppedUnsent = yield* readStoppedUnsentInputState;
          const acceptedResumeCoverage =
            stoppedUnsent.byRunId.size > 0 ? yield* readAcceptedResumeCoverage : undefined;
          const boundary = contextBoundaryOrdinal({ runs: projection.runs, turnItems: history });
          const from = Math.max(1, boundary);
          const earlierCurrentRunAcceptedAttempts = projection.attempts.filter(
            (candidateAttempt) =>
              candidateAttempt.runId === run.id &&
              candidateAttempt.attemptOrdinal < attempt.attemptOrdinal &&
              deliveredAttemptIds.has(candidateAttempt.id),
          );
          const currentRunAcceptedByRun =
            earlierCurrentRunAcceptedAttempts.length === 0
              ? undefined
              : buildDestinationAcceptedByRun({
                  matchingAttempts: earlierCurrentRunAcceptedAttempts,
                  freshBoundaryOrdinal: boundary,
                  mixedSteeringByRunId: new Map(),
                });
          const hasAcceptedInitialCurrentRunAttempt = earlierCurrentRunAcceptedAttempts.some(
            (candidateAttempt) => candidateAttempt.reason !== "steering_restart",
          );
          const isCurrentAttemptItem = (item: OrchestrationV2TurnItem): boolean =>
            item.runId === run.id &&
            (item.nodeId === attempt.rootNodeId ||
              (item.type === "user_message" &&
                item.messageId === run.userMessageId &&
                (item.nodeId === null || item.nodeId === attempt.rootNodeId)));
          const isEarlierAcceptedCurrentRunItem = (item: OrchestrationV2TurnItem): boolean => {
            if (
              currentRunAcceptedByRun === undefined ||
              item.runId !== run.id ||
              run.ordinal < boundary ||
              run.status === "rolled_back" ||
              isCurrentAttemptItem(item)
            ) {
              return false;
            }
            if (
              isItemAcceptedOnDestinationRun({
                item,
                destAcceptedByRun: currentRunAcceptedByRun,
                stoppedUnsent,
                mixedSteeringByRunId: new Map(),
              })
            ) {
              return true;
            }
            return (
              hasAcceptedInitialCurrentRunAttempt &&
              item.type === "user_message" &&
              item.nodeId === null &&
              item.providerTurnId === null &&
              item.messageId !== run.userMessageId
            );
          };
          const rawItems = [
            ...(boundary === 0
              ? yield* ContextHandoffService.readInheritedHandoffItems(
                  projectionStore,
                  projection.thread,
                )
              : []),
            ...history.filter((item) =>
              item.runId === null
                ? boundary === 0
                : item.runId === run.id
                  ? isEarlierAcceptedCurrentRunItem(item)
                  : projection.runs.some(
                      (source) =>
                        source.id === item.runId &&
                        source.ordinal >= boundary &&
                        source.ordinal < run.ordinal &&
                        source.status !== "rolled_back",
                    ),
            ),
          ].filter((item) => {
            if (isSelectedUnsentResumeItem(item)) return false;
            if (!stoppedUnsent.isStoppedUnsentAttemptItem(item)) return true;
            return (
              item.type === "user_message" &&
              stoppedUnsent.isStoppedUnsentUserItem(item) &&
              acceptedResumeCoverage !== undefined &&
              acceptedResumeCoverage.isAcceptedForHistory(
                {
                  threadId: item.threadId,
                  runId: item.runId,
                  itemId: item.id,
                  messageId: item.messageId,
                },
                boundary,
              )
            );
          });
          const items = yield* sanitizeHistoricalUserItems(rawItems);
          const coveredTo =
            earlierCurrentRunAcceptedAttempts.length > 0 && run.ordinal >= boundary
              ? Math.max(from, run.ordinal)
              : Math.max(from, run.ordinal - 1);
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: providerThread.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: { from, to: coveredTo },
            strategy: "full_thread_summary",
            runs: projection.runs,
            items,
            createdAt,
          });
          return { handoff, transferId, createdAt, replayPrompt: zeroOutputReplayPrompt(items) };
        },
      );
      const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
      const withRecoveryHandoff = (handoff: OrchestrationV2ContextHandoff) => {
        // Delivery ranks later handoffs as newer history. Pending earlier-run handoffs
        // predate this summary; unsettled current-run handoffs stay last. Settled local
        // handoffs belong to an earlier native session and must keep immutable receipts.
        const activeHandoffs = effectiveHandoffs.filter(
          (candidate) => !isSettledLocalHandoff(candidate),
        );
        return [
          ...activeHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
          handoff,
          ...activeHandoffs.filter((candidate) => candidate.targetRunId === run.id),
        ];
      };
      let resumedRetryHandoff: Effect.Success<ReturnType<typeof prepareRetryHandoff>> | undefined;
      let resumedHandoffContext: ReturnType<typeof handoffContextForThread> | undefined;
      let portableForkFallback: OrchestrationV2ContextHandoff | undefined;
      let recoveryTurnItem: OrchestrationV2TurnItem | undefined;
      const loadedProviderThread = yield* Effect.gen(function* () {
        if (nativeForkTransfer !== undefined) {
          let sourceProjection = yield* projectionStore.getThreadRecords(
            nativeForkTransfer.sourceThreadId,
            ["runs", "providerThreads", "attempts", "providerTurns"],
          );
          const sourceRun = sourceProjection.runs.find(
            (candidate) => candidate.id === nativeForkTransfer.sourcePoint.runId,
          );
          const sourceProviderThread = sourceProjection.providerThreads.find(
            (candidate) => candidate.id === sourceRun?.providerThreadId,
          );
          const sourceAttempt = sourceProjection.attempts.find(
            (candidate) => candidate.id === sourceRun?.activeAttemptId,
          );
          const sourceProviderTurn =
            latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceAttempt?.id) ??
            sourceProjection.providerTurns.find(
              (candidate) => candidate.id === sourceAttempt?.providerTurnId,
            );
          if (sourceRun === undefined || sourceProviderThread === undefined) {
            return yield* new ProviderTurnStartError({
              runId,
              cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
            });
          }
          // The source may have started a turn after dispatch planned this fork.
          const sourceBusy = sourceProjection.runs.some(
            (candidate) => candidate.ordinal > sourceRun.ordinal && isActiveRun(candidate),
          );
          let nativeForkFailure: string | undefined;
          if (
            (sourceRun.status === "completed" || sourceRun.status === "waiting") &&
            (!sourceBusy ||
              canForkBusySourceNatively(
                session.providerSession.capabilities,
                sourceProviderTurn?.nativeTurnRef != null,
              ))
          ) {
            // Rolled-back turns are no longer in the source conversation, so they cannot bound a fork.
            const rolledBackAttemptIds = new Set(
              sourceProjection.attempts
                .filter((attempt) =>
                  sourceProjection.runs.some(
                    (candidate) =>
                      candidate.id === attempt.runId && candidate.status === "rolled_back",
                  ),
                )
                .map((attempt) => attempt.id),
            );
            const forked = yield* Effect.result(
              session.forkThread({
                sourceProviderThread,
                sourceProviderTurns: sourceProjection.providerTurns.filter(
                  (turn) =>
                    !ProviderAdapter.isPromptUnsent(turn) &&
                    (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
                ),
                targetThreadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                ...(sourceProviderTurn === undefined
                  ? {}
                  : { providerTurnId: sourceProviderTurn.id }),
              }),
            );
            if (forked._tag === "Success") return forked.success;
            if (input.willRetry === true) return yield* forked.failure;
            if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
            // Retries are spent (e.g. the source's native session is gone): start fresh with portable history.
            yield* Effect.logWarning("Starting a native fork in a fresh native session", {
              driver: session.driver,
              providerThreadId: providerThread.id,
              sourceProviderThreadId: sourceProviderThread.id,
              runId,
              errorTag: forked.failure._tag,
            });
            nativeForkFailure = makeProviderFailure({
              cause: forked.failure,
              message: startFailureMessage(forked.failure),
              class: "provider_error",
            }).message;
            sourceProjection = {
              ...sourceProjection,
              ...(yield* projectionStore.getThreadRecords(nativeForkTransfer.sourceThreadId, [
                "runs",
                "attempts",
              ])),
            };
          }
          const nativeForkFailed = nativeForkFailure !== undefined;
          const rawSourceItems = yield* ContextHandoffService.readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
          );
          const sourceItems = yield* sanitizeHistoricalUserItems(rawSourceItems);
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId: nativeForkTransfer.id,
            fromProviderThreadIds: [sourceProviderThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: sourceRun.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: ContextHandoffService.visibleDeltaRunOrdinals(
              sourceProjection,
              sourceItems,
            ),
            strategy: "full_thread_summary",
            items: sourceItems,
            runs: sourceProjection.runs,
            createdAt,
          });
          const loaded = yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: nativeForkFailed
                ? { ...providerThread, nativeThreadRef: null, forkedFrom: null }
                : { ...providerThread, forkedFrom: null },
              // The failed fork may have left the adapter's session half-switched.
              ...(nativeForkFailed ? { forceNewNativeThread: true } : {}),
            }),
          );
          if (loaded === undefined) return undefined;
          portableForkFallback = handoff;
          effectiveHandoffs = [handoff, ...effectiveHandoffs];
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: handoff,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  status: "resolved_portable",
                  resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                  error: null,
                  updatedAt: createdAt,
                },
              },
              ...(nativeForkFailure === undefined
                ? []
                : [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                      type: "turn-item.updated" as const,
                      threadId: projection.thread.id,
                      runId: run.id,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: createdAt,
                      payload: {
                        id: idAllocator.derive.runSignalTurnItem({
                          runId,
                          signal: "native-fork-fallback",
                        }),
                        threadId: projection.thread.id,
                        runId,
                        nodeId: rootNode.id,
                        providerThreadId: providerThread.id,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal:
                          Math.max(
                            0,
                            ...projection.turnItems
                              .filter((item) => item.runId === runId)
                              .map((item) => item.ordinal),
                          ) + 1,
                        status: "completed" as const,
                        title: "Native fork failed",
                        startedAt: createdAt,
                        completedAt: createdAt,
                        updatedAt: createdAt,
                        type: "system_notice" as const,
                        message: `Could not fork the source conversation natively (${nativeForkFailure}). Started a fresh session with its history.`,
                      },
                    },
                  ]),
            ],
          });
          return loaded;
        }
        if (providerThread.nativeThreadRef === null) {
          // Pass the stored provider row for adoption; adapter-minted duplicates make activeProviderThreadId flap.
          return yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: providerThread,
            }),
          );
        }
        const uncertainDelivery = projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status === "pending",
        );
        // A provider that cannot truncate rolls back into a fresh native session holding none of the kept turns.
        const nativeSessionLacksKeptTurns =
          !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
          nativeSessionMissesKeptTurns(projection, providerThread, run);
        const resumed = yield* Effect.result(
          uncertainDelivery || nativeSessionLacksKeptTurns
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause: uncertainDelivery
                    ? "Uncertain native history injection"
                    : "Native session holds none of the kept conversation",
                }),
              )
            : session.resumeThread({
                providerThread,
                threadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
              }),
        );
        const previousRun = projection.runs.findLast(
          (candidate) =>
            candidate.providerThreadId === providerThread.id &&
            candidate.ordinal < run.ordinal &&
            candidate.startedAt !== null,
        );
        const previousAcceptedAttempt = projection.attempts.findLast(
          (candidate) =>
            candidate.runId === run.id &&
            candidate.attemptOrdinal < attempt.attemptOrdinal &&
            candidate.providerThreadId === providerThread.id &&
            deliveredAttemptIds.has(candidate.id),
        );
        const hasSettledHandoffOnPreviousNative = projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status !== "pending",
        );
        const rotatedThread =
          resumed._tag === "Success" &&
          providerThread.nativeThreadRef?.nativeId != null &&
          resumed.success.nativeThreadRef?.nativeId != null &&
          resumed.success.nativeThreadRef.nativeId !== providerThread.nativeThreadRef.nativeId &&
          (previousRun !== undefined ||
            previousAcceptedAttempt !== undefined ||
            hasSettledHandoffOnPreviousNative)
            ? resumed.success
            : undefined;
        if (resumed._tag === "Success" && rotatedThread === undefined) {
          const stoppedUnsent = yield* readStoppedUnsentInputState;
          const context = handoffContextForThread(resumed.success, stoppedUnsent);
          resumedHandoffContext = context;
          resumedRetryHandoff = yield* prepareRetryHandoff(context);
          const probeHandoffs = (yield* reconcileStructuredHandoffsForDelivery(
            [...handoffs, ...resumedRetryHandoff.handoffs],
            resumed.success.nativeThreadRef?.nativeId ?? undefined,
          )).handoffs;
          const probeBudget = yield* Effect.cached(context.budget(resumedRetryHandoff.attachments));
          const fits = yield* deliverContextHandoffs({
            handoffs: probeHandoffs,
            providerThread: { ...resumed.success, id: providerThread.id },
            budget: probeBudget,
            deferInline: isCompactionCommandMessage(providerMessage) || goalCommand,
            alreadyDeliveredItemIds: new Set([
              ...context.deliveredItemIds,
              ...resumedRetryHandoff.nativeAcceptedItemIds,
            ]),
            canReadThreads,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (fits) return resumed.success;
          const freshThread = { ...resumed.success, nativeThreadRef: null };
          const freshContext = handoffContextForThread(freshThread, stoppedUnsent);
          const { handoff, replayPrompt } = yield* recoveryHandoff;
          const freshProbeHandoffs = (yield* reconcileStructuredHandoffsForDelivery(
            withRecoveryHandoff(handoff),
            undefined,
            replayPrompt === undefined ? undefined : handoff.id,
          )).handoffs;
          const fitsFresh = yield* deliverContextHandoffs({
            handoffs: freshProbeHandoffs,
            providerThread: freshThread,
            budget: freshContext.budget(resumedRetryHandoff.attachments),
            alreadyDeliveredItemIds: freshContext.deliveredItemIds,
            canReadThreads,
            replayOriginalPrompt:
              replayPrompt === undefined
                ? undefined
                : { handoffId: handoff.id, text: replayPrompt.text },
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (!fitsFresh) return resumed.success;
          const hasPendingWork = yield* (
            session.hasPendingBackgroundWorkForThread?.(resumed.success, {
              includeSubagents: true,
            }) ??
              session.hasPendingBackgroundWork ??
              Effect.succeed(false)
          );
          if (hasPendingWork) {
            return yield* loadFromProvider(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause: new ContextHandoffBackgroundWorkError(),
                }),
              ),
            );
          }
        }
        resumedHandoffContext = undefined;
        resumedRetryHandoff = undefined;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
        // Another client is still writing to the native thread. A fresh
        // session here would silently split the conversation from it.
        if (
          resumed._tag === "Failure" &&
          resumed.failure._tag === "ProviderAdapterThreadInUseError"
        ) {
          return yield* loadFromProvider(Effect.fail(resumed.failure));
        }

        yield* Effect.logWarning("Recovering provider context in a fresh native session", {
          driver: session.driver,
          providerThreadId: providerThread.id,
          runId,
          reason: uncertainDelivery
            ? "uncertain_history_delivery"
            : nativeSessionLacksKeptTurns
              ? "native_session_lacks_kept_turns"
              : rotatedThread !== undefined
                ? "native_session_rotated"
                : resumed._tag === "Success"
                  ? "handoff_budget_exhausted"
                  : "resume_failed",
          errorTag:
            resumed._tag === "Failure"
              ? resumed.failure._tag
              : rotatedThread !== undefined
                ? "NativeSessionRotated"
                : "ContextHandoffBudgetError",
        });
        const replacement =
          rotatedThread ??
          (yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              // Clear the native ref to force a fresh session while preserving row identity.
              existingProviderThread: { ...providerThread, nativeThreadRef: null },
              // A fresh session that never loaded the broken history needs no replacement.
              ...(opensFreshSession && resumed._tag === "Failure"
                ? {}
                : { forceNewNativeThread: true }),
            }),
          ));
        if (replacement === undefined) return undefined;
        if (
          replacement.nativeThreadRef?.nativeId != null &&
          replacement.nativeThreadRef.driver === providerThread.nativeThreadRef?.driver &&
          replacement.nativeThreadRef.nativeId === providerThread.nativeThreadRef.nativeId
        ) {
          // Never retried. Forget the load first, or the next turn would skip resume and start on
          // the reused session without this error or the recovery handoff.
          yield* providerSessions.forgetLoadedProviderThread({
            providerSessionId: session.providerSessionId,
            threadId: projection.thread.id,
            providerThread: replacement,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
          });
          yield* settleStartFailure({
            signal: "provider-thread-load-failure",
            title: "Provider turn failed to start",
            error: new ProviderAdapter.ProviderAdapterProtocolError({
              driver: session.driver,
              detail:
                "the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session",
            }),
          });
          return undefined;
        }
        const { handoff, transferId, createdAt, replayPrompt } = yield* recoveryHandoff;
        // Stable per run so a retried start reuses the reserved run-start position.
        const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
          runId,
          signal: "resume-fallback-handoff",
        });
        const handoffTurnItem: OrchestrationV2TurnItem = {
          id: handoffTurnItemId,
          threadId: projection.thread.id,
          runId,
          nodeId: rootNode.id,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // The summary is delivered ahead of this run's own handoffs and message.
          ordinal: yield* turnItemPositions.allocate({
            threadId: projection.thread.id,
            turnItemId: handoffTurnItemId,
            runId,
            runOrdinal: run.ordinal,
            placement: "run_start",
          }),
          status: "completed",
          title: "Recovered context",
          startedAt: createdAt,
          completedAt: createdAt,
          updatedAt: createdAt,
          type: "handoff",
          contextHandoffId: handoff.id,
          fromProviderThreadIds: handoff.fromProviderThreadIds,
          toProviderThreadId: handoff.toProviderThreadId,
          fromProviderInstanceIds: [providerThread.providerInstanceId],
          toProviderInstanceId: run.providerInstanceId,
          fromModelSelections:
            previousRun !== undefined
              ? [previousRun.modelSelection]
              : previousAcceptedAttempt !== undefined
                ? [run.modelSelection]
                : [],
          toModel: run.modelSelection.model,
          strategy: handoff.strategy,
          summary: handoff.summaryText,
        };
        const replacementWrite = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: createdAt,
              payload: handoff,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "context-transfer.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: createdAt,
              payload: {
                id: transferId,
                type: "provider_handoff",
                sourceThreadId: projection.thread.id,
                targetThreadId: projection.thread.id,
                sourcePoint: { threadId: projection.thread.id },
                basePoint: null,
                sourceProviderInstanceId: providerThread.providerInstanceId,
                targetProviderInstanceId: run.providerInstanceId,
                targetRunId: run.id,
                status: "resolved_portable",
                resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                createdBy: "system",
                error: null,
                createdAt,
                updatedAt: createdAt,
                consumedAt: null,
              },
            },
          ],
        });
        if (!replacementWrite.committed) return undefined;
        effectiveHandoffs = withRecoveryHandoff(handoff);
        // A zero-output failover replays the original prompt verbatim: a retry
        // of that same message collapses to the bare prompt in withInlineContext,
        // and a new message gets the raw prompt as context, not a summary wrap.
        replayOriginalPrompt =
          replayPrompt === undefined
            ? undefined
            : { handoffId: handoff.id, itemId: replayPrompt.itemId, text: replayPrompt.text };
        resumeFellBack = true;
        recoveryTurnItem = handoffTurnItem;
        return replacement;
      });
      if (loadedProviderThread === undefined) return;
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      const now = yield* DateTime.now;
      const handoffContext =
        resumedHandoffContext ??
        handoffContextForThread(loadedProviderThread, yield* readStoppedUnsentInputState);
      const {
        sameNativeThread,
        handoffUsage,
        deliveredItemIds,
        acceptedAttempts,
        nativeInputRunIds,
        legacyInputRunIds,
        budget,
      } = handoffContext;
      const nativeThreadHasTurns =
        nativeInputRunIds.size > 0 ||
        (legacyInputRunIds.size > 0 &&
          sameNativeThread &&
          !acceptedAttempts.some((source) => source.nativeThreadId !== undefined));
      if (teamContext === undefined && canInjectDelegatedWorktreeContext && !nativeThreadHasTurns) {
        teamContext = yield* loadDelegatedWorktreeContext();
      }
      // Root turns get the host block once per native session; Mode A records no injection bytes.
      if (
        isRootUserTurn &&
        !nativeThreadHasTurns &&
        ![teamContext, adaptiveContextNote].some(
          (part) => part !== undefined && hasHostEnvironmentTag(part),
        )
      ) {
        const hostEnvironmentXml = yield* loadHostEnvironmentXml;
        hostEnvironmentNote =
          hostEnvironmentXml === undefined
            ? undefined
            : `${HOST_ENVIRONMENT_GUIDANCE}\n\n${hostEnvironmentXml}`;
      }
      // Deliver one concise checkout line (actual cwd + observed git branch) per fresh native session
      // without extra FS stat probes or exceeding tight adaptive context ceilings.
      const nativeSessionHasDeliveredTurn =
        nativeThreadHasTurns ||
        (sameNativeThread &&
          deliveredProviderTurns.some((turn) => turn.providerThreadId === providerThread.id));
      const skipNoProbeSessionCheckout =
        isRootUserTurn && (isPureNativeAdaptive || adaptiveBoundWorkspaceRoot === undefined);
      if (
        nativeSessionHasDeliveredTurn ||
        skipNoProbeSessionCheckout ||
        userText.trim().length === 0
      ) {
        sessionCheckoutNote = undefined;
      } else if (baseCanInjectSessionCheckout) {
        const existingCoordinationText = [teamContext, adaptiveContextNote]
          .filter(Boolean)
          .join("\n\n");
        const existingCoordinationBytes =
          existingCoordinationText.length === 0 ? 0 : utf8ByteLength(existingCoordinationText) + 2;
        const remainingForCheckout =
          adaptiveContextCeilingBytes === undefined
            ? SESSION_CHECKOUT_DEFAULT_MAX_BYTES
            : Math.min(
                SESSION_CHECKOUT_DEFAULT_MAX_BYTES,
                Math.max(0, adaptiveContextCeilingBytes - existingCoordinationBytes),
              );
        yield* ensureSessionCheckoutNote(remainingForCheckout);
      }
      const sessionCheckoutUsedBytes =
        sessionCheckoutNote === undefined ? 0 : utf8ByteLength(sessionCheckoutNote) + 2;
      let pendingWorkspaceOnlyOrientation:
        | {
            readonly note: string;
            readonly contextInjectionBytes: number;
            readonly recordTelemetry: () => Effect.Effect<void, unknown>;
          }
        | undefined;
      if (
        isRootUserTurn &&
        !nativeThreadHasTurns &&
        loadFreshSessionOrientation !== undefined &&
        (adaptiveContextNote === undefined ||
          !adaptiveContextNote.includes("<preinjected_team_state"))
      ) {
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          return;
        }
        const freshOrientation = yield* loadFreshSessionOrientation(
          (adaptiveContextNote === undefined ? 0 : utf8ByteLength(adaptiveContextNote) + 2) +
            sessionCheckoutUsedBytes,
        );
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          return;
        }
        if (freshOrientation !== undefined) {
          if (
            loadFreshSoloWorkspaceContext !== undefined &&
            teamContext === undefined &&
            freshOrientation.isWorkspaceRootOnly
          ) {
            pendingWorkspaceOnlyOrientation = freshOrientation;
          } else {
            adaptiveContextNote = [adaptiveContextNote, freshOrientation.note]
              .filter(Boolean)
              .join("\n\n");
            if (pendingAdaptiveCommit !== undefined) {
              pendingContextInjectionBytes += freshOrientation.contextInjectionBytes;
              pendingPersistScratchpad = true;
            } else {
              yield* freshOrientation.recordTelemetry();
            }
          }
        }
      }
      if (
        isRootUserTurn &&
        !nativeThreadHasTurns &&
        teamContext === undefined &&
        loadFreshSoloWorkspaceContext !== undefined &&
        !(
          adaptiveContextNote !== undefined &&
          hasPreinjectedWorkspaceContextTag(adaptiveContextNote)
        )
      ) {
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          return;
        }
        const usedStateBytes =
          (adaptiveContextNote === undefined ? 0 : utf8ByteLength(adaptiveContextNote) + 2) +
          sessionCheckoutUsedBytes;
        const soloSelection = yield* loadFreshSoloWorkspaceContext(usedStateBytes);
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          return;
        }
        if (soloSelection !== undefined) {
          teamContext = soloSelection.text;
          preinjectedLessons = soloSelection.preinjectedLessons;
          teamContextSimMemory = soloSelection.selectedSimMemory;
          if (pendingAdaptiveCommit !== undefined && soloSelection.text !== undefined) {
            pendingContextInjectionBytes += utf8ByteLength(soloSelection.text);
            if (
              pendingAdaptiveCommit.hasPersistableState ??
              pendingAdaptiveCommit.persistScratchpad
            ) {
              pendingPersistScratchpad = true;
            }
          }
        }
      }
      if (teamContext === undefined && pendingWorkspaceOnlyOrientation !== undefined) {
        adaptiveContextNote = [adaptiveContextNote, pendingWorkspaceOnlyOrientation.note]
          .filter(Boolean)
          .join("\n\n");
        if (pendingAdaptiveCommit !== undefined) {
          pendingContextInjectionBytes += pendingWorkspaceOnlyOrientation.contextInjectionBytes;
          pendingPersistScratchpad = true;
        } else {
          yield* pendingWorkspaceOnlyOrientation.recordTelemetry();
        }
      }
      if (manualResume && unsentResumeMessage === undefined && session.resumeTurn === undefined) {
        yield* settleStartFailure({
          signal: "resume-unsupported",
          title: "Native resume is unavailable",
          error: new ProviderAdapter.ProviderResumeUnsupportedError({
            driver: session.driver,
            providerThreadId: providerThread.id,
          }),
        });
        return;
      }
      const workspaceRunState = yield* resolveWorkspaceRunState({
        layerService: layerWorkspaceRunState,
        fallbackStateDir: serverConfig.stateDir,
      });
      const { boundaryOrdinal: workspaceBoundaryOrdinal } = yield* readFreshBoundaryState;
      if (workspaceBoundaryOrdinal > 0) {
        workspaceRunState.syncThreadContextBoundary(projection.thread.id, workspaceBoundaryOrdinal);
      }
      if (
        !isCompactionCommandMessage(providerMessage) &&
        !goalCommand &&
        workspaceRunState.hasThreadState(projection.thread.id)
      ) {
        const runOrdinalById = new Map(
          projection.runs.map((candidate) => [candidate.id, candidate.ordinal] as const),
        );
        const persistedCompactions = yield* projectionStore
          .getThreadRecords(input.threadId, ["turnItems"], {
            turnItemTypes: ["compaction"],
            turnItemStatuses: ["completed"],
          })
          .pipe(
            Effect.map((records) => records.turnItems),
            Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<OrchestrationV2TurnItem>)),
          );
        const compactionItemsById = new Map<string, OrchestrationV2TurnItem>();
        for (const item of [...projection.turnItems, ...persistedCompactions]) {
          if (item.type !== "compaction" || item.status !== "completed") continue;
          const itemRunOrdinal = item.runId === null ? 0 : (runOrdinalById.get(item.runId) ?? 0);
          if (workspaceBoundaryOrdinal > 0 && itemRunOrdinal < workspaceBoundaryOrdinal) continue;
          compactionItemsById.set(item.id, item);
        }
        let latestCompaction: OrchestrationV2TurnItem | undefined;
        for (const item of compactionItemsById.values()) {
          if (
            latestCompaction === undefined ||
            item.ordinal > latestCompaction.ordinal ||
            (item.ordinal === latestCompaction.ordinal && item.id > latestCompaction.id)
          ) {
            latestCompaction = item;
          }
        }
        if (latestCompaction !== undefined) {
          compactionLedgerNote = workspaceRunState.consumeCompactionLedger(
            projection.thread.id,
            `compaction:${latestCompaction.id}:${latestCompaction.ordinal}`,
          );
        }
        if (compactionLedgerNote === undefined) {
          const recoveryHandoffMarker =
            resumeFellBack && recoveryTurnItem?.type === "handoff"
              ? `handoff:${recoveryTurnItem.contextHandoffId}`
              : (() => {
                  const eligibleHandoff = effectiveHandoffs.findLast(
                    (handoff) =>
                      handoff.strategy === "full_thread_summary" ||
                      handoff.strategy === "checkpoint_summary" ||
                      ((!sameNativeThread || providerThread.nativeThreadRef === null) &&
                        handoff.strategy !== "fork_delta_summary" &&
                        handoff.strategy !== "manual_context"),
                  );
                  return eligibleHandoff === undefined
                    ? undefined
                    : `handoff:${eligibleHandoff.id}`;
                })();
          if (recoveryHandoffMarker !== undefined) {
            compactionLedgerNote = workspaceRunState.consumeCompactionLedger(
              projection.thread.id,
              recoveryHandoffMarker,
            );
          }
        }
      }
      const retryHandoff = resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext));
      const runningProviderThread: OrchestrationV2ProviderThread = {
        ...loadedProviderThread,
        contextUsage: handoffUsage,
        id: providerThread.id,
        driver: session.driver,
        providerInstanceId: run.providerInstanceId,
        providerSessionId,
        appThreadId: projection.thread.id,
        ownerNodeId: providerThread.ownerNodeId,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds:
          portableForkFallback === undefined
            ? providerThread.handoffIds
            : [...providerThread.handoffIds, portableForkFallback.id],
        forkedFrom: portableForkFallback === undefined ? providerThread.forkedFrom : null,
        status: "active",
        createdAt: providerThread.createdAt,
        updatedAt: now,
      };
      const runningRunStartedAt =
        run.startedAt !== null &&
        (run.ordinal < 2 ||
          DateTime.toEpochMillis(run.startedAt) >= DateTime.toEpochMillis(run.requestedAt))
          ? run.startedAt
          : now;
      const runningRun: OrchestrationV2Run = {
        ...run,
        status: "running",
        startedAt: runningRunStartedAt,
      };
      const isDeferredControlTurn = isCompactionCommandMessage(providerMessage) || goalCommand;
      const isPromptlessResumeAttempt =
        isPromptlessNativeResume &&
        session.resumeTurn !== undefined &&
        retryHandoff.attachments.length === 0 &&
        buildPromptNote() === "" &&
        sideChatHandoff === undefined &&
        ((effectiveHandoffs.length === 0 && retryHandoff.handoffs.length === 0) ||
          session.injectHistory !== undefined);
      const retryAttachmentPolicy: OrchestrationV2RunAttemptRetryAttachmentPolicy =
        isDeferredControlTurn || isPromptlessResumeAttempt ? "deferred" : "per_item";
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningProviderThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
        retryAttachmentPolicy,
        status: "running",
        startedAt: now,
      };
      let currentRunningAttempt: OrchestrationV2RunAttempt = runningAttempt;
      const runningRootNode: OrchestrationV2ExecutionNode = {
        ...rootNode,
        status: "running",
        startedAt: now,
      };
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: yield* idAllocator.allocate.event({
            threadId: projection.thread.id,
            providerSessionId,
          }),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: session.providerSession,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningProviderThread,
        },
        ...(nativeForkTransfer === undefined ||
        portableForkFallback !== undefined ||
        runningProviderThread.nativeThreadRef === null
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                driver: session.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "consumed" as const,
                  resolution: {
                    strategy: "native_fork" as const,
                    providerThreadRef: runningProviderThread.nativeThreadRef,
                  },
                  error: null,
                  updatedAt: now,
                  consumedAt: now,
                },
              },
            ]),
        // Shown only once the replacement session commits with the running transition.
        ...(recoveryTurnItem === undefined
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: recoveryTurnItem,
              },
            ]),
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRun,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run-attempt.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningAttempt,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "node.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRootNode,
        },
      ];
      const runningWrite = yield* eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        events,
      });
      if (!runningWrite.committed) {
        return;
      }
      // Delegated (app_owned) children run their own runs; routing them here ingests their items twice.
      const routableSubagents = projection.subagents.filter(
        (subagent) =>
          subagent.origin === "provider_native" &&
          RunExecutionService.canRouteRelatedSubagent(subagent.status),
      );
      const persistHandoff = Effect.fn("ProviderTurnStartService.persist")(function* (
        handoff: OrchestrationV2ContextHandoff,
      ) {
        const updatedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({
                threadId: projection.thread.id,
              }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, updatedAt },
            },
          ],
        });
      });
      const delegatedTaskId = effectiveDelegatedTaskId(run, projection.thread);
      const delegatedSimMemory =
        teamContextSimMemory.length === 0 &&
        isDelegatedAppThread(projection.thread) &&
        delegatedTaskId !== undefined &&
        (firstUserMessage?.id === providerMessage.id || replayOriginalPrompt !== undefined) &&
        hasPreinjectedWorkspaceContextTag(providerMessage.text)
          ? yield* readDelegatedSimSelection(delegatedTaskId, projection.thread.id)
          : [];
      const hasPendingSimMemorySelection =
        teamContextSimMemory.length > 0 || delegatedSimMemory.length > 0;
      let adaptiveCommitted = false;
      const commitAdaptiveStateOnce = Effect.fn("ProviderTurnStartService.commitAdaptiveStateOnce")(
        function* () {
          if (pendingAdaptiveCommit === undefined || adaptiveCommitted) return;
          adaptiveCommitted = true;
          const pending = pendingAdaptiveCommit;
          setThreadAdaptiveState(pending.scopeKey, {
            decision: pending.decision,
            lastTransitionTurnCount: pending.lastTransitionTurnCount,
            consecutiveCalmTurns: pending.consecutiveCalmTurns,
          });
          if (pending.startTelemetryScope) {
            yield* pending.telemetryMonitor.startScope(pending.scopeKey, {
              mode: pending.decision.resolvedMode,
              usageSaver: pending.usageSaverSettings,
            });
          }
          const postInjectionRawTelemetry =
            pendingContextInjectionBytes > 0
              ? yield* pending.telemetryMonitor.recordContextInjection({
                  scopeKey: pending.scopeKey,
                  bytes: pendingContextInjectionBytes,
                })
              : undefined;
          const latestRawTelemetry =
            postInjectionRawTelemetry ??
            (yield* pending.telemetryMonitor.getSnapshot(pending.scopeKey));
          const latestRecoveryCount = Math.max(
            pending.rawTelemetry.recoveryCount,
            latestRawTelemetry.recoveryCount,
          );
          const shouldPersistScratchpad =
            pendingPersistScratchpad ||
            ((pending.hasPersistableState ?? pending.persistScratchpad) &&
              latestRecoveryCount > (pending.existingPersistedTelemetry?.recoveryCount ?? 0));
          if (shouldPersistScratchpad) {
            const teamScope = yield* teamScratchpadScope(pending.teamThreadId);
            const reportingBase: ExecutionTelemetrySnapshot = {
              ...pending.rawTelemetry,
              recoveryCount: latestRecoveryCount,
              ...(postInjectionRawTelemetry !== undefined
                ? { contextInjectionBytes: postInjectionRawTelemetry.contextInjectionBytes }
                : {}),
            };
            yield* recordAdaptiveStateToScratchpadStore(teamScope, {
              adaptiveDecision: pending.decision,
              ...(pending.modeTransition !== undefined
                ? { modeTransition: pending.modeTransition }
                : {}),
              resolveTelemetry: Effect.fn(
                "ProviderTurnStartService.resolveAdaptiveCommitTelemetry",
              )(function* (persistedTelemetry) {
                const pendingDeltas = yield* pending.counterObservation.readPendingDeltas();
                const telemetry = mergeTelemetrySnapshotsWithDeltas(
                  reportingBase,
                  persistedTelemetry ?? pending.existingPersistedTelemetry,
                  pendingDeltas,
                );
                return {
                  telemetry,
                  onPublished: () => pending.counterObservation.acknowledge(),
                };
              }),
            });
          } else {
            yield* pending.counterObservation.acknowledge();
          }
        },
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.provideService(ProviderAdapter.ProviderPromptDelivery, undefined),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to commit accepted adaptive state", {
            runId: run.id,
            cause,
          }),
        ),
      );
      const makePromptDeliveryReceipt = (handlers: {
        readonly onAccepted: () => Effect.Effect<void>;
        readonly onUnsent?: () => Effect.Effect<void>;
        readonly outerSettle?: ProviderAdapter.ProviderPromptDeliverySettle | undefined;
      }) => {
        let claimed = false;
        let settled = false;
        const settleOnce = (
          outcome: ProviderAdapter.ProviderPromptDeliveryOutcome,
        ): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (settled) return Effect.void;
            settled = true;
            const forwardOuter = handlers.outerSettle?.(outcome) ?? Effect.void;
            if (outcome === "accepted") {
              return forwardOuter.pipe(
                Effect.andThen(handlers.onAccepted()),
                Effect.provideService(ProviderAdapter.ProviderPromptDelivery, undefined),
              );
            }
            if (outcome === "unsent") {
              return forwardOuter.pipe(
                Effect.andThen(handlers.onUnsent?.() ?? Effect.void),
                Effect.provideService(ProviderAdapter.ProviderPromptDelivery, undefined),
              );
            }
            return forwardOuter.pipe(
              Effect.provideService(ProviderAdapter.ProviderPromptDelivery, undefined),
            );
          });
        const receipt: ProviderAdapter.ProviderPromptDeliveryReceipt = {
          claim: () => {
            if (claimed) return () => Effect.void;
            claimed = true;
            return settleOnce;
          },
        };
        return {
          receipt,
          isClaimed: () => claimed,
          settleUnclaimedSuccess: () =>
            Effect.suspend(() => (claimed ? Effect.void : settleOnce("accepted"))),
          settleUnclaimedRefusal: () =>
            Effect.suspend(() => (claimed ? Effect.void : settleOnce("unsent"))),
        };
      };
      const startWithHandoffs = Effect.fn("ProviderTurnStartService.startWithHandoffs")(
        function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
          const hasFreshWorkspaceContext =
            teamContext !== undefined && hasPreinjectedWorkspaceContextTag(teamContext);
          const hasFreshTeamState =
            (adaptiveContextNote !== undefined &&
              hasPreinjectedTeamStateTag(adaptiveContextNote)) ||
            (teamContext !== undefined && hasPreinjectedTeamStateTag(teamContext));
          const currentBoundRoot =
            adaptiveBoundWorkspaceRoot ??
            boundRunWorkspaceRoot(projection.runs) ??
            projection.thread.worktreePath ??
            resolvedRuntimePolicy.cwd ??
            undefined;
          const rawDeliveryHandoffs = [...effectiveHandoffs, ...retryHandoff.handoffs];
          const structuredReconciled = yield* reconcileStructuredHandoffsForDelivery(
            rawDeliveryHandoffs,
            runningProviderThread.nativeThreadRef?.nativeId ?? undefined,
            replayOriginalPrompt?.handoffId,
          );
          const originalSummaryById = new Map<OrchestrationV2ContextHandoff["id"], string>();
          // Reconcile transient delivery copies so structured history, legacy summaries,
          // verbatim replay, and durable persisted fields stay untouched.
          const deliveryHandoffs = structuredReconciled.handoffs.map((handoff) => {
            if (
              handoff.history !== undefined ||
              handoff.id === replayOriginalPrompt?.handoffId ||
              handoff.summaryText.length === 0
            ) {
              return handoff;
            }
            const reconciledSummary = reconcileLegacyHandoffSummary({
              summaryText: handoff.summaryText,
              hasFreshHostEnvironment: hostEnvironmentNote !== undefined,
              hasFreshWorkspaceContext,
              hasFreshTeamState,
              boundWorkspaceRoot: currentBoundRoot,
              adaptiveInstructionOptions,
              isSoloWorkspaceRoute,
            });
            if (reconciledSummary === handoff.summaryText) {
              return handoff;
            }
            originalSummaryById.set(handoff.id, handoff.summaryText);
            return { ...handoff, summaryText: reconciledSummary };
          });
          const injectedExcludedResumeHandoffs = new Map<
            OrchestrationV2ContextHandoff["id"],
            {
              readonly handoff: OrchestrationV2ContextHandoff;
              readonly excludedResumeItemIds: ReadonlyArray<OrchestrationV2TurnItem["id"]>;
            }
          >();
          const persistReconciledHandoff = Effect.fn(
            "ProviderTurnStartService.persistReconciledHandoff",
          )(function* (handoff: OrchestrationV2ContextHandoff) {
            const originalSummaryText = originalSummaryById.get(handoff.id);
            const originalHistory = structuredReconciled.originalHistoryById.get(handoff.id);
            const excludedResumeItemIds = structuredReconciled.excludedResumeItemIdsByHandoffId.get(
              handoff.id,
            );
            const excludedStoppedItemIds =
              structuredReconciled.excludedStoppedItemIdsByHandoffId.get(handoff.id);
            // Native injection settles before prompt acceptance; credit withheld resume items
            // only on inline delivery (post-acceptance) or in recordAcceptedDelivery below.
            // Stopped unsent items are always recorded as omitted so they never resurface.
            const withResumeDelivery =
              handoff.delivery !== undefined &&
              handoff.delivery.status === "inline" &&
              excludedResumeItemIds !== undefined &&
              excludedResumeItemIds.length > 0
                ? {
                    ...handoff.delivery,
                    itemIds: Array.from(
                      new Set([...handoff.delivery.itemIds, ...excludedResumeItemIds]),
                    ),
                  }
                : handoff.delivery;
            const delivery =
              withResumeDelivery !== undefined &&
              excludedStoppedItemIds !== undefined &&
              excludedStoppedItemIds.length > 0
                ? {
                    ...withResumeDelivery,
                    omittedItemIds: Array.from(
                      new Set([
                        ...(withResumeDelivery.omittedItemIds ?? []),
                        ...excludedStoppedItemIds,
                      ]),
                    ),
                  }
                : withResumeDelivery;
            const activeReplay = replayOriginalPrompt;
            const replayConstrainedDelivery =
              activeReplay !== undefined &&
              handoff.id === activeReplay.handoffId &&
              delivery !== undefined
                ? (() => {
                    const sourceMessages = (originalHistory ?? handoff.history)?.messages ?? [];
                    const replayedIds = sourceMessages.some(
                      (candidate) => candidate.itemId === activeReplay.itemId,
                    )
                      ? [activeReplay.itemId]
                      : [];
                    const omittedReplayIds = sourceMessages
                      .filter((candidate) => candidate.itemId !== activeReplay.itemId)
                      .map((candidate) => candidate.itemId);
                    return {
                      ...delivery,
                      itemIds: replayedIds,
                      omittedItemIds: Array.from(
                        new Set([...(delivery.omittedItemIds ?? []), ...omittedReplayIds]),
                      ),
                    };
                  })()
                : delivery;
            const payload: OrchestrationV2ContextHandoff = {
              ...handoff,
              ...(originalSummaryText === undefined ? {} : { summaryText: originalSummaryText }),
              ...(originalHistory === undefined ? {} : { history: originalHistory }),
              ...(replayConstrainedDelivery === undefined
                ? {}
                : { delivery: replayConstrainedDelivery }),
            };
            if (
              replayConstrainedDelivery?.status === "injected" &&
              excludedResumeItemIds !== undefined &&
              excludedResumeItemIds.length > 0
            ) {
              injectedExcludedResumeHandoffs.set(handoff.id, {
                handoff: payload,
                excludedResumeItemIds,
              });
            }
            return yield* persistHandoff(payload);
          });
          const delivery = yield* deliverContextHandoffs({
            handoffs: deliveryHandoffs,
            deferInline: compact || goalCommand,
            providerThread: runningProviderThread,
            budget: budget(compact || goalCommand ? [] : retryHandoff.attachments),
            alreadyDeliveredItemIds: new Set([
              ...deliveredItemIds,
              ...retryHandoff.nativeAcceptedItemIds,
            ]),
            canReadThreads,
            replayOriginalPrompt,
            ...(session.injectHistory === undefined
              ? {}
              : {
                  inject: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
                    session.injectHistory!({
                      providerThread: runningProviderThread,
                      ...history,
                    }),
                }),
            persist: persistReconciledHandoff,
          });
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
          const pendingPreinjectedLessons =
            !isSoloWorkspaceRoute && preinjectedLessons === undefined
              ? yield* provideLessonSeedStorage(
                  readPendingPreinjectedLessonSeed(projection.thread.id, run.id),
                )
              : undefined;
          const effectivePreinjectedLessons = preinjectedLessons ?? pendingPreinjectedLessons;
          const start = compact ? session.compactThread! : session.startTurn;
          // Like history, the side chat context waits for a turn that sends a prompt.
          const sideChatContext =
            sideChatHandoff === undefined || compact || goalCommand
              ? ""
              : sideChatHandoff.summaryText;
          const inlineDeliveryContext = delivery.context === userText ? "" : delivery.context;
          const effectivePromptNote = buildPromptNote();
          const hasPreinjectedInPrompt =
            hasPreinjectedWorkspaceDocs(effectivePromptNote) ||
            hasPreinjectedWorkspaceDocs(inlineDeliveryContext) ||
            hasPreinjectedWorkspaceDocs(userText);
          const shouldReconcileDelegatedPreamble =
            !goalCommand &&
            !compact &&
            isDelegatedAppThread(projection.thread) &&
            (!nativeThreadHasTurns || hasPreinjectedInPrompt);
          const reconciledDeliveryContext = shouldReconcileDelegatedPreamble
            ? reconcilePreinjectedStandingPreamble(inlineDeliveryContext, {
                hasPreinjectedContext: hasPreinjectedInPrompt,
              })
            : inlineDeliveryContext;
          const effectiveUserText = shouldReconcileDelegatedPreamble
            ? reconcilePreinjectedStandingPreamble(userText, {
                hasPreinjectedContext: hasPreinjectedInPrompt,
              })
            : userText;
          const context = [reconciledDeliveryContext, sideChatContext, effectivePromptNote]
            .filter((part) => part !== "")
            .join("\n\n");
          const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
          const startInput = noteContinuation ? promptedInput : turnInput;
          const { resume: _resume, ...contextInput } = startInput;
          const { message: resumeMessage, resume: _resumeIntent, ...resumeInput } = startInput;
          const missedAttachments =
            compact || goalCommand
              ? []
              : retryHandoff.attachments.filter(
                  (missed) =>
                    !turnInput.message.attachments.some((current) => current.id === missed.id),
                );
          // Like pending history, pending images need a prompt; native resume carries none.
          const prompted = context !== "" || missedAttachments.length > 0;
          // A resume that must be prompted still needs a request, or the agent has nothing to do.
          const requestText =
            turnInput.resume && prompted && effectiveUserText === ""
              ? RESUME_PROMPT
              : effectiveUserText;
          const text = goalCommand ? userText : withInlineContext(context, requestText);
          const resumeTurn = turnInput.resume && !prompted ? session.resumeTurn : undefined;
          const actualRetryAttachmentPolicy: OrchestrationV2RunAttemptRetryAttachmentPolicy =
            compact || goalCommand || resumeTurn !== undefined ? "deferred" : "per_item";
          if (actualRetryAttachmentPolicy !== currentRunningAttempt.retryAttachmentPolicy) {
            const updatedAttempt: OrchestrationV2RunAttempt = {
              ...currentRunningAttempt,
              retryAttachmentPolicy: actualRetryAttachmentPolicy,
            };
            const policyUpdatedAt = yield* DateTime.now;
            const policyWrite = yield* eventSink.writeIfRunCurrent({
              threadId: projection.thread.id,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "running",
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                  type: "run-attempt.updated",
                  threadId: projection.thread.id,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: policyUpdatedAt,
                  payload: updatedAttempt,
                },
              ],
            });
            if (!policyWrite.committed) return;
            currentRunningAttempt = updatedAttempt;
          }
          const operation =
            resumeTurn !== undefined
              ? resumeTurn({ ...resumeInput, messageId: resumeMessage.messageId })
              : start({
                  ...(prompted ? contextInput : startInput),
                  message: {
                    ...turnInput.message,
                    text,
                    ...(missedAttachments.length === 0
                      ? {}
                      : { attachments: [...missedAttachments, ...turnInput.message.attachments] }),
                  },
                  ...(text === effectiveUserText
                    ? {}
                    : { inlineContextLength: text.length - effectiveUserText.length }),
                });
          const isContinuationTurn =
            turnInput.message.createdBy === "agent" &&
            turnInput.message.creationSource === "provider";
          const isOrdinaryPrompt =
            !compact &&
            !goalCommand &&
            resumeTurn === undefined &&
            !(turnInput.resume && !prompted) &&
            !isContinuationTurn;
          const recordAcceptedDelivery = Effect.fn(
            "ProviderTurnStartService.recordAcceptedHandoffDelivery",
          )(
            function* () {
              yield* commitAdaptiveStateOnce();
              if (!compact && !goalCommand && resumeTurn === undefined) {
                let deliveredPreinjectedLessons = isSoloWorkspaceRoute
                  ? preinjectedLessons !== undefined &&
                    teamContext !== undefined &&
                    teamContext.includes(preinjectedLessons.block) &&
                    context.includes(preinjectedLessons.block)
                    ? preinjectedLessons
                    : undefined
                  : effectivePreinjectedLessons !== undefined &&
                      text.includes(effectivePreinjectedLessons.block)
                    ? effectivePreinjectedLessons
                    : undefined;
                if (
                  !isSoloWorkspaceRoute &&
                  deliveredPreinjectedLessons === undefined &&
                  hasPreinjectedWorkspaceContextTag(text)
                ) {
                  const promptTask = firstUserMessage?.text ?? providerMessage.text;
                  const inferredPromptRole = normalizeDelegatedRole(
                    delegatedRoleFromPrompt(promptTask),
                  )?.toLowerCase();
                  const reconstructedRole = isSoloWorkspaceRoute
                    ? undefined
                    : isLessonRole(inferredPromptRole)
                      ? inferredPromptRole
                      : hasAgentTeamLeadPreamble(promptTask)
                        ? "orchestrator"
                        : undefined;
                  const binding =
                    earliestWorkspacePreparedRun(projection.runs)?.lessonRootBinding ??
                    run.lessonRootBinding;
                  const authorizedBinding =
                    binding?.projectId === projection.thread.projectId ? binding : undefined;
                  deliveredPreinjectedLessons = yield* provideSimContextEnv(
                    provideLessonSeedStorage(
                      reconstructPreinjectedLessonsFromPrompt({
                        deliveredPrompt: text,
                        lessonRootBinding: authorizedBinding,
                        role: reconstructedRole,
                      }),
                    ),
                  );
                }
                if (
                  deliveredPreinjectedLessons !== undefined &&
                  (yield* isCurrentAttemptInStatus("running").pipe(
                    Effect.orElseSucceed(() => false),
                  ))
                ) {
                  workspaceRunState.seedPreinjectedLessonRead({
                    ...deliveredPreinjectedLessons,
                    threadId: projection.thread.id,
                    sessionKey: `provider-thread:${providerThread.id}`,
                  });
                  if (pendingPreinjectedLessons === deliveredPreinjectedLessons) {
                    yield* provideLessonSeedStorage(
                      consumePersistedPendingPreinjectedLessonSeed(
                        projection.thread.id,
                        run.id,
                        pendingPreinjectedLessons,
                      ),
                    );
                  }
                }
              }
              const acceptedSimMemoryRefs =
                compact || goalCommand || resumeTurn !== undefined
                  ? []
                  : teamContextSimMemory.length > 0
                    ? teamContextSimMemory
                    : delegatedSimMemory.length > 0 &&
                        (hasPreinjectedWorkspaceContextTag(effectiveUserText) ||
                          hasPreinjectedWorkspaceContextTag(reconciledDeliveryContext))
                      ? delegatedSimMemory
                      : [];
              if (Option.isSome(layerSimMemory) && acceptedSimMemoryRefs.length > 0) {
                const simMemory = layerSimMemory.value;
                const simRun: SimMemoryService.SimRunRef = {
                  threadId: projection.thread.id,
                  runId: run.id,
                  model: run.modelSelection.model,
                  providerInstanceId: run.providerInstanceId,
                };
                yield* Effect.gen(function* () {
                  if (!(yield* isCurrentAttemptInStatus("running"))) return;
                  yield* simMemory
                    .recordInjection(
                      simRun,
                      acceptedSimMemoryRefs.map((ref) => ref.recordId),
                    )
                    .pipe(
                      Effect.provideService(SimMemoryService.SimMemoryAcceptedSelection, {
                        run: simRun,
                        records: acceptedSimMemoryRefs,
                      }),
                    );
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to record accepted SIM memory injections", {
                      threadId: simRun.threadId,
                      runId: simRun.runId,
                      model: simRun.model,
                      cause,
                    }),
                  ),
                );
              }
              // After provider acceptance, failed delivery bookkeeping must not stop live ingestion.
              const nativeThreadId = runningProviderThread.nativeThreadRef?.nativeId;
              const acceptedAttachmentSourceItems =
                compact || goalCommand || resumeTurn !== undefined
                  ? []
                  : retryHandoff.attachmentSourceItems;
              yield* Effect.forEach(
                [
                  delivery.delivered,
                  ...Array.from(injectedExcludedResumeHandoffs.values()).map(
                    ({ handoff, excludedResumeItemIds }) =>
                      persistHandoff({
                        ...handoff,
                        delivery: {
                          ...handoff.delivery!,
                          itemIds: Array.from(
                            new Set([...handoff.delivery!.itemIds, ...excludedResumeItemIds]),
                          ),
                        },
                      }),
                  ),
                  ...(acceptedAttachmentSourceItems.length === 0
                    ? []
                    : [
                        Effect.gen(function* () {
                          const acceptedAt = yield* DateTime.now;
                          const receiptEvents = yield* Effect.forEach(
                            acceptedAttachmentSourceItems,
                            (sourceItem) =>
                              Effect.map(
                                idAllocator.allocate.event({ threadId: projection.thread.id }),
                                (id) => ({
                                  id,
                                  type: "turn-item.updated" as const,
                                  threadId: projection.thread.id,
                                  ...(sourceItem.runId === null ? {} : { runId: sourceItem.runId }),
                                  ...(sourceItem.nodeId === null
                                    ? {}
                                    : { nodeId: sourceItem.nodeId }),
                                  providerInstanceId: run.providerInstanceId,
                                  occurredAt: acceptedAt,
                                  payload: {
                                    ...sourceItem,
                                    retryAttachmentsAcceptedByAttemptId: attempt.id,
                                  },
                                }),
                              ),
                          );
                          yield* eventSink.write({ events: receiptEvents });
                        }),
                      ]),
                  ...(nativeThreadId == null
                    ? []
                    : structuredReconciled.supersededResumeOnlyHandoffs.map((handoff) =>
                        persistHandoff({
                          ...handoff,
                          delivery: {
                            nativeThreadId,
                            status: "inline" as const,
                            itemIds: (handoff.history?.messages ?? []).map((msg) => msg.itemId),
                            ...(handoff.history?.omittedItemIds !== undefined &&
                            handoff.history.omittedItemIds.length > 0
                              ? { omittedItemIds: handoff.history.omittedItemIds }
                              : {}),
                          },
                        }),
                      )),
                  ...(nativeThreadId == null
                    ? []
                    : structuredReconciled.supersededStoppedOnlyHandoffs.map((handoff) =>
                        persistHandoff({
                          ...handoff,
                          delivery: {
                            nativeThreadId,
                            status: "inline" as const,
                            itemIds: [],
                            omittedItemIds: Array.from(
                              new Set([
                                ...(handoff.history?.omittedItemIds ?? []),
                                ...(handoff.history?.messages ?? []).map((msg) => msg.itemId),
                              ]),
                            ),
                          },
                        }),
                      )),
                  ...(sideChatContext === "" ||
                  sideChatHandoff === undefined ||
                  nativeThreadId == null
                    ? []
                    : [
                        persistHandoff({
                          ...sideChatHandoff,
                          toProviderThreadId: runningProviderThread.id,
                          delivery: { nativeThreadId, status: "inline" as const, itemIds: [] },
                        }),
                      ]),
                ],
                (record) =>
                  record.pipe(
                    Effect.catchCause(() =>
                      Effect.logWarning("Failed to record accepted context handoff delivery", {
                        runId: run.id,
                        deliveryStatus: "pending",
                      }),
                    ),
                  ),
                { discard: true },
              );
            },
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.provideService(ServerConfig.ServerConfig, serverConfig),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to record accepted prompt delivery bookkeeping", {
                runId: run.id,
                cause,
              }),
            ),
          );
          const recordUnsentDelivery = () =>
            delivery.unsent.pipe(
              Effect.catchCause(() =>
                Effect.logWarning("Failed to restore unsent context handoffs", {
                  runId: run.id,
                }),
              ),
            );
          const outerDelivery = isOrdinaryPrompt
            ? yield* ProviderAdapter.ProviderPromptDelivery
            : undefined;
          const deliveryReceipt = makePromptDeliveryReceipt({
            onAccepted: recordAcceptedDelivery,
            onUnsent: recordUnsentDelivery,
            outerSettle: outerDelivery?.claim(),
          });
          yield* operation.pipe(
            Effect.provideService(
              ProviderAdapter.ProviderPromptDelivery,
              isOrdinaryPrompt ? deliveryReceipt.receipt : undefined,
            ),
            // Clear pending handoff markers for unclaimed refused prompts so the next turn retains the native session.
            Effect.tapError((error) =>
              Effect.gen(function* () {
                if (deliveryReceipt.isClaimed() || !refusedBeforePrompt(error)) return;
                yield* deliveryReceipt.settleUnclaimedRefusal();
              }),
            ),
          );
          yield* deliveryReceipt.settleUnclaimedSuccess();
        },
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterTurnStartError"
            ? cause
            : new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: providerThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      const promptNote = buildPromptNote();
      const hasPreinjectedInDirectPrompt =
        hasPreinjectedWorkspaceDocs(promptNote) ||
        (!isSoloWorkspaceRoute && hasPreinjectedWorkspaceDocs(userText));
      const needsDelegatedPreambleReconcile =
        !goalCommand &&
        !isCompactionCommandMessage(providerMessage) &&
        isDelegatedAppThread(projection.thread) &&
        (!nativeThreadHasTurns || hasPreinjectedInDirectPrompt) &&
        reconcilePreinjectedStandingPreamble(userText, {
          hasPreinjectedContext: hasPreinjectedInDirectPrompt,
        }) !== userText;
      const startDirectWithAdaptiveCommit = Effect.fn(
        "ProviderTurnStartService.startDirectWithAdaptiveCommit",
      )(function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
        const { message: resumeMessage, resume: _resumeIntent, ...resumeInput } = turnInput;
        const isContinuationTurn =
          turnInput.message.createdBy === "agent" &&
          turnInput.message.creationSource === "provider";
        const isOrdinaryPrompt =
          !compact && !goalCommand && !turnInput.resume && !isContinuationTurn;
        const outerDelivery = isOrdinaryPrompt
          ? yield* ProviderAdapter.ProviderPromptDelivery
          : undefined;
        const deliveryReceipt = makePromptDeliveryReceipt({
          onAccepted: commitAdaptiveStateOnce,
          outerSettle: outerDelivery?.claim(),
        });
        const operation =
          turnInput.resume && session.resumeTurn !== undefined
            ? session.resumeTurn({ ...resumeInput, messageId: resumeMessage.messageId })
            : compact && session.compactThread !== undefined
              ? session.compactThread(turnInput)
              : session.startTurn(turnInput);
        yield* operation.pipe(
          Effect.provideService(
            ProviderAdapter.ProviderPromptDelivery,
            isOrdinaryPrompt ? deliveryReceipt.receipt : undefined,
          ),
        );
        yield* deliveryReceipt.settleUnclaimedSuccess();
      });
      const needsHandoffDelivery = !(
        effectiveHandoffs.length === 0 &&
        retryHandoff.handoffs.length === 0 &&
        retryHandoff.attachments.length === 0 &&
        retryHandoff.attachmentSourceItems.length === 0 &&
        sideChatHandoff === undefined &&
        promptNote === "" &&
        !noteContinuation &&
        !hasPendingSimMemorySelection &&
        preinjectedLessons === undefined &&
        !hasPreinjectedInDirectPrompt &&
        !needsDelegatedPreambleReconcile &&
        (isSoloWorkspaceRoute ||
          (yield* provideLessonSeedStorage(
            readPendingPreinjectedLessonSeed(projection.thread.id, run.id),
          )) === undefined)
      );
      const deliverySession = needsHandoffDelivery
        ? makeDeliverySession(session, startWithHandoffs)
        : pendingAdaptiveCommit !== undefined
          ? makeDeliverySession(session, startDirectWithAdaptiveCommit)
          : session;
      const providerTurn = runExecution
        .startRootRun({
          commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
          appThread: projection.thread,
          providerSessionId,
          session: deliverySession,
          run: runningRun,
          rootNode: runningRootNode,
          checkpointScope,
          providerThread: runningProviderThread,
          attempt: currentRunningAttempt,
          getAttempt: () => currentRunningAttempt,
          attemptId: attempt.id,
          baseline,
          loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
          relatedThreadIds: routableSubagents.flatMap((subagent) =>
            subagent.childThreadId === null ? [] : [subagent.childThreadId],
          ),
          relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
            subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
          ),
          providerTurnOrdinal:
            Math.max(
              0,
              ...projection.providerTurns
                .filter((turn) => turn.providerThreadId === providerThread.id)
                .map((turn) => turn.ordinal),
            ) + 1,
          resume: manualResume && unsentResumeMessage === undefined,
          allowPromptedResumeFallback: needsHandoffDelivery,
          nativeThreadHasTurns,
          shouldStartProviderTurn: runControls.shouldStartProviderTurn,
          shouldFinalizeRun: runControls.shouldFinalizeRun,
          hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
          loadRunInterruptReason: runControls.loadRunInterruptReason,
          hasWorkspaceMoved: runControls.hasWorkspaceMoved,
          loadUnsettledWork: runControls.loadUnsettledWork,
          message: {
            messageId: message.id,
            text: userText,
            attachments: providerMessage.attachments,
            createdBy: message.createdBy,
            creationSource: message.creationSource,
            ...(message.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: message.scheduledTaskId }),
            ...(message.senderThreadId === undefined
              ? {}
              : { senderThreadId: message.senderThreadId }),
          },
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          ...(adaptiveInstructionOptions !== undefined
            ? {
                adaptiveInstructions: {
                  ...adaptiveInstructionOptions,
                  ...((resolvedRuntimePolicy.interactionMode ??
                    projection.thread.interactionMode) !== undefined
                    ? {
                        interactionMode:
                          resolvedRuntimePolicy.interactionMode ??
                          projection.thread.interactionMode,
                      }
                    : {}),
                },
              }
            : (resolvedRuntimePolicy.interactionMode ?? projection.thread.interactionMode) ===
                "plan"
              ? { adaptiveInstructions: { interactionMode: "plan" } }
              : {}),
        })
        .pipe(
          // Execution owns finalization after the running write, including start failures.
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) => Effect.logWarning("Run execution failed after starting", { runId }, cause),
          ),
        );
      // startRootRun awaits adapter acceptance and detaches the event consumer.
      // A prepared checkout must stay leased until the adapter has received its prompt.
      if (hasPreparedCheckoutBinding(run)) return yield* providerTurn;
      return providerTurn;
    });

    return ProviderTurnStartServiceV2.of({
      start: Effect.fn("ProviderTurnStartService.start")(
        function* (input) {
          let startingRun: OrchestrationV2Run | undefined;
          const captureStartingRun = (run: OrchestrationV2Run) => {
            startingRun = run;
          };
          return yield* Effect.gen(function* () {
            const { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
            const worktree = thread.worktreePath;
            const cwd =
              worktree ??
              (yield* projects
                .getById(thread.projectId, { includeDeleted: true })
                .pipe(Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot)));
            const providerTurn = yield* cwd === undefined
              ? start(input, captureStartingRun, null)
              : withTurnStartReservation(
                  fileSystem,
                  path,
                  path.resolve(cwd),
                  worktree === null
                    ? start(input, captureStartingRun, null)
                    : fileSystem.realPath(worktree).pipe(
                        Effect.matchEffect({
                          onFailure: () =>
                            withWorkspaceLease(
                              path.resolve(worktree),
                              start(input, captureStartingRun, null),
                            ),
                          onSuccess: (canonical) =>
                            withWorkspaceLease(
                              canonical,
                              start(input, captureStartingRun, { worktree, canonical }),
                            ),
                        }),
                      ),
                );
            if (providerTurn !== undefined) yield* providerTurn;
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.provideService(ServerConfig.ServerConfig, serverConfig),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.fail(
                  new ProviderTurnStartError({
                    runId: input.runId,
                    cause: Cause.squash(cause),
                    ...(startingRun?.activeAttemptId == null || startingRun.rootNodeId == null
                      ? {}
                      : {
                          attemptId: startingRun.activeAttemptId,
                          rootNodeId: startingRun.rootNodeId,
                        }),
                  }),
                ),
            ),
          );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnStartError(cause)
                ? cause
                : new ProviderTurnStartError({ runId: input.runId, cause }),
            ),
          ),
      ),
      failStartingRun: Effect.fn("ProviderTurnStartService.failStartingRun")(
        function* ({ threadId, runId, attemptId, rootNodeId }) {
          const projection = yield* projectionStore.getTurnStartContext(threadId, runId);
          const run = projection.runs.find((candidate) => candidate.id === runId);
          if (
            run === undefined ||
            run.status !== "starting" ||
            run.activeAttemptId !== attemptId ||
            run.rootNodeId !== rootNodeId
          )
            return;
          const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
          const attempt = projection.attempts.find(
            (candidate) => candidate.id === run.activeAttemptId,
          );
          if (rootNode === undefined || attempt === undefined) {
            return yield* new ProviderTurnStartRunStateMissingError({ runId });
          }
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: "provider-turn-start-failure",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: run.providerThreadId,
            item: {
              type: "error",
              title: "Turn failed to start",
              failure: makeProviderFailure({ message: START_GAVE_UP_MESSAGE }),
            },
          });
        },
        (effect, { runId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnStartRunStateMissingError(cause)
                ? cause
                : new ProviderTurnStartError({ runId, cause }),
            ),
          ),
      ),
    });
  }),
).pipe(Layer.provide(VcsProcess.layer));
