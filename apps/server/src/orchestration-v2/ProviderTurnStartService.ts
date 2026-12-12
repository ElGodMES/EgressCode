import { modelSelectionsEqual } from "@egresscode/shared/model";
import { projectComposerContextForProvider } from "@egresscode/shared/composerContextReferences";
import {
  type AdaptiveExecutionDecision,
  CommandId,
  type CompletionReceiptSummary,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_AGENT_ROLES,
  DEFAULT_USAGE_SAVER_SETTINGS,
  type ExecutionModeTransition,
  type ExecutionTelemetrySnapshot,
  latestProviderTurnForAttempt,
  normalizeAgentRoles,
  withMessageSenderNote,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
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
  parseGoalCommand,
  RunId,
  RunAttemptId,
  NodeId,
  ThreadId,
} from "@egresscode/contracts";
import {
  evaluateAdaptiveExecution,
  evaluateInFlightTransition,
  extractTaskSignalProfile,
  resolveAdaptiveContextByteBudget,
  sanitizeRationaleSummary,
} from "@egresscode/provider-core/adaptiveRouter";
import type { AdaptiveInstructionOptions } from "@egresscode/provider-core/server/orchestrationInstructions";
import {
  hasAgentTeamLeadPreamble,
  initialAgentTeamRequest,
} from "@egresscode/shared/agentTeamSend";
import {
  delegatedRoleFromPrompt,
  normalizeDelegatedRole,
} from "@egresscode/shared/delegatedPrompt";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { MAX_LINEAGE_DEPTH, utf8ByteLength } from "@egresscode/shared/scratchpad";
import { formatThreadLink } from "@egresscode/shared/threadLinks";
import * as Cause from "effect/Cause";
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
  earliestWorkspacePreparedRun,
  inferSimMemoryDomain,
  loadPreinjectedRootContextWithSelection,
  type PreinjectedLessons,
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
  reconcilePreinjectedStandingPreamble,
} from "../mcp/delegatedTaskModes.ts";
import {
  hasHostEnvironmentTag,
  HostEnvironmentProbe,
} from "../environment/HostEnvironmentProbe.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { acpCallerInlineCapBytes } from "../mcp/acpCallers.ts";
import { isLessonRole } from "../mcp/toolkits/lesson/tools.ts";
import { resolveWorkspaceRunState, WorkspaceRunState } from "../mcp/WorkspaceRunState.ts";
import {
  listTeamCompletionReceipts,
  queryScratchpadRelevant,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  readTeamScratchpad,
  recordAdaptiveStateToScratchpadStore,
  resolveTeamThreadIdFromLookup,
  type TeamScratchpadScope,
  teamScratchpadScope,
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
  const acceptedAttemptIds = new Set(projection.providerTurns.map((turn) => turn.runAttemptId));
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
 * A failover whose covered runs produced only user prompts and terminal
 * provider/rate-limit errors has no output worth summarizing. Replay the last
 * user prompt verbatim instead of wrapping it in a full_thread_summary.
 */
const zeroOutputReplayPrompt = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): string | undefined => {
  let prompt: string | undefined;
  for (const item of items) {
    if (item.type === "user_message") {
      prompt = item.text;
      continue;
    }
    if (item.type !== "error") return undefined;
  }
  return prompt;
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

export function isSlashCommandPrompt(text: string): boolean {
  return text.trimStart().startsWith("/");
}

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
): string {
  const safeRationale = sanitizeRationaleSummary(transition.rationaleSummary);
  const caps = nextDecision.activatedCapabilities.join(",");
  const rolesAttr =
    nextDecision.recommendedRoles !== undefined && nextDecision.recommendedRoles.length > 0
      ? ` roles="${nextDecision.recommendedRoles.join(",")}"`
      : "";
  return `<adaptive_mode_transition from="${transition.fromMode}" to="${transition.toMode}" direction="${transition.direction}" capabilities="${caps}"${rolesAttr}>\n${safeRationale}\n</adaptive_mode_transition>`;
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
    const layerServerEnvironmentIdentity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
    const loadHostEnvironmentXml = Option.isNone(layerHostEnvironmentProbe)
      ? Effect.undefined
      : layerHostEnvironmentProbe.value
          .getFormattedXml()
          .pipe(Effect.catchCause(() => Effect.undefined));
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
        const receipts =
          input.teamScope === undefined
            ? ([] as ReadonlyArray<CompletionReceiptSummary>)
            : yield* listTeamCompletionReceipts(input.teamScope).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  () => Effect.succeed([] as ReadonlyArray<CompletionReceiptSummary>),
                ),
              );
        const environmentId = Option.isSome(layerServerEnvironmentIdentity)
          ? yield* layerServerEnvironmentIdentity.value.getEnvironmentId.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.succeed(null),
              ),
            )
          : null;
        const bannerTasks: Array<DelegatedCompletionBannerTask> = [];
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
          const expectedChildThreadId = task.childThreadId ?? task.remoteChild?.threadId ?? null;
          const expectedChecklistItemId = taskContext?.checklistItemId?.trim() || undefined;
          const receiptChecklistItemId = receipt?.checklistItemId?.trim() || undefined;
          const receiptChildMismatch =
            receipt !== undefined &&
            (receipt.childThreadId !== expectedChildThreadId ||
              (taskContext !== undefined &&
                taskContext.childThreadId !== null &&
                taskContext.childThreadId !== expectedChildThreadId));
          const receiptChecklistMismatch =
            receipt !== undefined &&
            (taskContext !== undefined
              ? receiptChecklistItemId !== expectedChecklistItemId
              : receiptChecklistItemId !== undefined);
          const receiptValid =
            receipt !== undefined &&
            !taskContextReadFailed &&
            !receiptChildMismatch &&
            !receiptChecklistMismatch;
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
          bannerTasks.push({
            title,
            taskId: task.id,
            role: taskContext?.ownerRole,
            checklistItemId: expectedChecklistItemId,
            status: task.status,
            receipt: receiptValid ? receipt.status : undefined,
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
            summary: task.result ?? "",
          });
        }
        const inlineCapBytes = acpCallerInlineCapBytes({
          providerInstanceId: ProviderInstanceId.make(input.driver),
        });
        return formatDelegatedCompletionBanner(bannerTasks, { inlineCapBytes });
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
      },
    ) => {
      if (threadAdaptiveStates.has(key)) {
        threadAdaptiveStates.delete(key);
      }
      threadAdaptiveStates.set(key, value);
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
        return formatSelectiveAdaptiveTeamState({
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
      readonly liveTelemetry: ExecutionTelemetrySnapshot;
      readonly nowIso: string;
      readonly activeTeamSlot: string | null | undefined;
      readonly telemetryMonitor: ExecutionTelemetryMonitor.ExecutionTelemetryMonitor["Service"];
      readonly resolveTargetRoot: (taskText: string) => Effect.Effect<string | undefined>;
      readonly boundWorkspaceRoot: string | undefined;
      readonly isStartingAttempt: () => Effect.Effect<boolean, unknown>;
      readonly lessonRootBindingForRoot: (
        root: string | undefined,
      ) => OrchestrationV2Run["lessonRootBinding"];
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
        liveTelemetry,
        nowIso,
      } = input;

      const inMemoryState = getThreadAdaptiveState(scopeKey);
      const priorDecision =
        inMemoryState?.decision ??
        existingScratchpad?.adaptiveDecision ??
        evaluateAdaptiveExecution({
          prompt: input.firstUserMessage?.text ?? providerMessage.text,
          settings: adaptiveSettings,
          usageSaver: usageSaverSettings,
          providerCapabilities,
          runtimeMode: resolvedRuntimePolicy.runtimeMode,
          maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
          interactionMode: resolvedRuntimePolicy.interactionMode,
          signalHints: {
            hasExistingScratchpadState,
            hasExistingChecklistState,
          },
          telemetry: liveTelemetry,
          decidedAt: nowIso,
        });
      const measuredContext = latestNativeContextUsage(projection, providerThread);
      const usedTokens = measuredContext?.usage.usedTokens;
      const contextWindow = knownModelWindow ?? measuredContext?.usage.maxTokens;
      const contextOccupancyRatio =
        usedTokens !== undefined && contextWindow !== undefined && contextWindow > 0
          ? Math.min(1, Math.max(0, usedTokens / contextWindow))
          : undefined;
      const checklistItems = existingScratchpad?.checklist ?? [];
      const activeChecklistItemCount = checklistItems.filter(
        (item) => item.status !== "completed",
      ).length;
      const blockedChecklistItemCount = checklistItems.filter(
        (item) => item.status === "blocked",
      ).length;
      const discoveredDependencyCount = checklistItems.reduce(
        (count, item) =>
          count + (item.dependsOn?.length ?? 0) + (item.discoveredFromId !== undefined ? 1 : 0),
        0,
      );
      const followUpSignals = extractTaskSignalProfile({
        prompt: providerMessage.text,
        activeChecklistItemCount,
        scratchpadEntryCount: existingScratchpad?.entries?.length ?? 0,
        hasExistingScratchpadState,
        hasExistingChecklistState,
      });
      const mergedSignals = mergeFollowUpSignals(priorDecision.signals, followUpSignals);
      const currentTurnCount = projection.providerTurns.length;
      const turnsSinceLastTransition =
        inMemoryState !== undefined
          ? Math.max(1, currentTurnCount - inMemoryState.lastTransitionTurnCount)
          : Math.max(1, currentTurnCount);

      if (input.activeTeamSlot === null) {
        const decision = evaluateAdaptiveExecution({
          prompt: providerMessage.text,
          settings: {
            ...adaptiveSettings,
            executionMode: "native" as const,
            capabilities: {
              ...adaptiveSettings.capabilities,
              teamPolicy: "disabled" as const,
            },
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
          telemetry: liveTelemetry,
          decidedAt: nowIso,
        });
        const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
        setThreadAdaptiveState(scopeKey, {
          decision,
          lastTransitionTurnCount: currentTurnCount,
        });
        if (hasExistingAdaptiveState || hasExistingScratchpadState || hasExistingChecklistState) {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* recordAdaptiveStateToScratchpadStore(teamScope, {
            adaptiveDecision: decision,
            telemetry: liveTelemetry,
          }).pipe(Effect.catchCause(() => Effect.void));
        }
        return {
          decision,
          instructionOptions,
          teamContext: undefined,
          adaptiveContextNote: undefined,
        };
      }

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
                  ? yield* input.resolveTargetRoot(providerMessage.text)
                  : undefined;
                const teamScope = yield* teamScratchpadScope(teamThreadId);
                const note = yield* loadSelectiveModeContext({
                  decision: targetDecision,
                  teamScope,
                  taskText: providerMessage.text,
                  scratchpadRoot,
                  boundWorkspaceRoot: input.boundWorkspaceRoot,
                  maxBytes: remainingBudget,
                });
                if (note !== undefined && (yield* input.isStartingAttempt())) {
                  const updatedTelemetry = yield* input.telemetryMonitor.recordContextInjection({
                    scopeKey,
                    bytes: utf8ByteLength(note),
                  });
                  yield* recordAdaptiveStateToScratchpadStore(teamScope, {
                    adaptiveDecision: targetDecision,
                    telemetry: updatedTelemetry,
                  }).pipe(
                    Effect.catchCauseIf(
                      (cause) => !Cause.hasInterruptsOnly(cause),
                      () => Effect.void,
                    ),
                  );
                }
                return note;
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ServerConfig.ServerConfig, serverConfig),
              )
          : undefined;

      if (
        input.activeTeamSlot != null &&
        adaptiveSettings.executionMode !== "native" &&
        priorDecision.resolvedMode === "native"
      ) {
        const decision = evaluateAdaptiveExecution({
          prompt: providerMessage.text,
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
          telemetry: liveTelemetry,
          decidedAt: nowIso,
        });
        const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
        setThreadAdaptiveState(scopeKey, {
          decision,
          lastTransitionTurnCount: currentTurnCount,
        });
        yield* input.telemetryMonitor.startScope(scopeKey, {
          mode: decision.resolvedMode,
          usageSaver: usageSaverSettings,
        });
        let teamContext: string | undefined;
        let preinjectedLessons: PreinjectedLessons | undefined;
        let teamContextSimMemory: ReadonlyArray<SimMemoryInjectedRef> = [];
        if (decision.resolvedMode === "team") {
          const root = yield* input.resolveTargetRoot(providerMessage.text);
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* recordAdaptiveStateToScratchpadStore(teamScope, {
            adaptiveDecision: decision,
            telemetry: yield* input.telemetryMonitor.getSnapshot(scopeKey),
          }).pipe(Effect.catchCause(() => Effect.void));
          const selection = yield* loadSimContext({
            root,
            lessonRootBinding: input.lessonRootBindingForRoot(root),
            model: run.modelSelection.model,
            domain: inferSimMemoryDomain({ task: providerMessage.text, role: "orchestrator" }),
            task: providerMessage.text,
            role: "orchestrator",
            teamScope,
            skipTelemetry: true,
          });
          teamContext = selection.text;
          preinjectedLessons = selection.preinjectedLessons;
          teamContextSimMemory = selection.selectedSimMemory;
          if (teamContext !== undefined) {
            const postLoadTelemetry = yield* input.telemetryMonitor.recordContextInjection({
              scopeKey,
              bytes: utf8ByteLength(teamContext),
            });
            yield* recordAdaptiveStateToScratchpadStore(teamScope, {
              telemetry: postLoadTelemetry,
            }).pipe(Effect.catchCause(() => Effect.void));
          }
        }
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
        };
      }

      const transitionResult = evaluateInFlightTransition({
        currentDecision: priorDecision,
        settings: adaptiveSettings,
        usageSaver: usageSaverSettings,
        providerCapabilities,
        runtimeMode: resolvedRuntimePolicy.runtimeMode,
        maxRuntimeMode: resolvedRuntimePolicy.maxRuntimeMode,
        interactionMode: resolvedRuntimePolicy.interactionMode,
        signals: mergedSignals,
        telemetry: liveTelemetry,
        ...(contextOccupancyRatio !== undefined ? { contextOccupancyRatio } : {}),
        discoveredDependencyCount,
        activeChecklistItemCount,
        remainingChecklistItemCount: activeChecklistItemCount,
        blockedChecklistItemCount,
        verificationFailureCount: liveTelemetry.verificationFailCount,
        turnsSinceLastTransition,
        turnId: String(run.id),
        transitionedAt: nowIso,
      });

      const decision = transitionResult.nextDecision;
      const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);

      if (transitionResult.shouldTransition && transitionResult.transition !== null) {
        setThreadAdaptiveState(scopeKey, {
          decision,
          lastTransitionTurnCount: currentTurnCount,
        });
        yield* input.telemetryMonitor.startScope(scopeKey, {
          mode: decision.resolvedMode,
          usageSaver: usageSaverSettings,
        });
        const transitionNote = formatAdaptiveModeTransitionNote(
          transitionResult.transition,
          decision,
        );
        const byteBudget = resolveAdaptiveContextByteBudget({
          resolvedMode: decision.resolvedMode,
          activatedCapabilities: decision.activatedCapabilities,
          usageSaver: usageSaverSettings,
          ...(knownModelWindow !== undefined ? { contextWindowTokens: knownModelWindow } : {}),
        });
        const scratchpadRoot = decision.activatedCapabilities.includes("scratchpad")
          ? yield* input.resolveTargetRoot(providerMessage.text)
          : undefined;
        const teamScope = yield* teamScratchpadScope(teamThreadId);
        const selectiveBudget = Math.max(0, byteBudget - utf8ByteLength(transitionNote) - 2);
        const selectiveContext =
          selectiveBudget > 64
            ? yield* loadSelectiveModeContext({
                decision,
                teamScope,
                taskText: providerMessage.text,
                scratchpadRoot,
                boundWorkspaceRoot: input.boundWorkspaceRoot,
                maxBytes: selectiveBudget,
              })
            : undefined;
        const adaptiveContextNote = [transitionNote, selectiveContext].filter(Boolean).join("\n\n");
        const updatedTelemetry = yield* input.telemetryMonitor.recordContextInjection({
          scopeKey,
          bytes: utf8ByteLength(adaptiveContextNote),
        });
        yield* recordAdaptiveStateToScratchpadStore(teamScope, {
          adaptiveDecision: decision,
          modeTransition: transitionResult.transition,
          telemetry: updatedTelemetry,
        }).pipe(Effect.catchCause(() => Effect.void));
        return {
          decision,
          instructionOptions,
          teamContext: undefined,
          adaptiveContextNote,
          loadFreshSessionOrientation: undefined,
        };
      }

      setThreadAdaptiveState(scopeKey, {
        decision,
        lastTransitionTurnCount: inMemoryState?.lastTransitionTurnCount ?? 0,
      });
      if (
        decision.resolvedMode !== "native" ||
        decision.activatedCapabilities.length > 0 ||
        hasExistingAdaptiveState ||
        hasExistingScratchpadState ||
        hasExistingChecklistState
      ) {
        const latestSnapshot = yield* input.telemetryMonitor.getSnapshot(scopeKey);
        const syncedTelemetry = mergeTelemetrySnapshots(
          latestSnapshot,
          existingScratchpad?.telemetry,
        );
        if (
          syncedTelemetry.directTokens > 0 ||
          syncedTelemetry.coordinationOverheadTokens > 0 ||
          syncedTelemetry.contextInjectionBytes > 0 ||
          syncedTelemetry.recoveryCount > 0
        ) {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* recordAdaptiveStateToScratchpadStore(teamScope, {
            adaptiveDecision: decision,
            telemetry: syncedTelemetry,
          }).pipe(Effect.catchCause(() => Effect.void));
        }
      }
      return {
        decision,
        instructionOptions,
        teamContext: undefined,
        adaptiveContextNote: undefined,
        loadFreshSessionOrientation: makeFreshSessionOrientationLoader(decision),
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
      const hasExistingAdaptiveState = existingScratchpad?.adaptiveDecision !== undefined;

      const priorDecisionForTelemetry =
        getThreadAdaptiveState(scopeKey)?.decision ?? existingScratchpad?.adaptiveDecision;
      const isTeamOrchestratorThread =
        priorDecisionForTelemetry?.resolvedMode === "team" ||
        projection.thread.agentRoles !== undefined ||
        projection.thread.agentRoleAssignments !== undefined;

      for (const completedTurn of projection.providerTurns) {
        if (completedTurn.status === "completed") {
          yield* input.telemetryMonitor.recordProviderTurnUsage({
            scopeKey,
            isRoot: true,
            ...(isTeamOrchestratorThread ? { role: "orchestrator" } : {}),
            turn: completedTurn,
          });
        }
      }

      const boundRunRoot = boundRunWorkspaceRoot(projection.runs);
      const boundRoot = boundRunRoot ?? undefined;
      const boundWorkspaceRoot = resolveBoundSoloWorkspaceRoot({
        worktreePath: projection.thread.worktreePath,
        boundRunRoot,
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
      const liveTelemetry = mergeTelemetrySnapshots(
        yield* input.telemetryMonitor.getSnapshot(scopeKey),
        existingScratchpad?.telemetry,
      );

      const activeTeamSlot =
        providerMessage.acceptedTeamSteer !== undefined
          ? providerMessage.acceptedTeamSteer.slot
          : providerMessage.teamSlot;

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
        const effectiveTurnOneSettings =
          activeTeamSlot === null
            ? {
                ...adaptiveSettings,
                executionMode: "native" as const,
                capabilities: {
                  ...adaptiveSettings.capabilities,
                  teamPolicy: "disabled" as const,
                },
              }
            : teamRequest !== undefined && adaptiveSettings.executionMode === "auto"
              ? { ...adaptiveSettings, executionMode: "team" as const }
              : adaptiveSettings;
        const decision = evaluateAdaptiveExecution({
          prompt: teamRequest ?? providerMessage.text,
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
          telemetry: liveTelemetry,
          decidedAt: nowIso,
        });
        const instructionOptions = adaptiveInstructionOptionsFromDecision(decision);
        setThreadAdaptiveState(scopeKey, { decision, lastTransitionTurnCount: 0 });
        yield* input.telemetryMonitor.startScope(scopeKey, {
          mode: decision.resolvedMode,
          usageSaver: usageSaverSettings,
        });
        const byteBudget = resolveAdaptiveContextByteBudget({
          resolvedMode: decision.resolvedMode,
          activatedCapabilities: decision.activatedCapabilities,
          usageSaver: usageSaverSettings,
          ...(knownModelWindow != null ? { contextWindowTokens: knownModelWindow } : {}),
        });
        const isPureNative =
          decision.resolvedMode === "native" && decision.activatedCapabilities.length === 0;

        if (teamRequest !== undefined || decision.resolvedMode === "team") {
          const root = yield* resolveTargetRoot(teamRequest ?? providerMessage.text);
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* recordAdaptiveStateToScratchpadStore(teamScope, {
            adaptiveDecision: decision,
            telemetry: yield* input.telemetryMonitor.getSnapshot(scopeKey),
          }).pipe(Effect.catchCause(() => Effect.void));
          const task = teamRequest ?? providerMessage.text;
          const {
            text: teamContext,
            selectedSimMemory: teamContextSimMemory,
            preinjectedLessons,
          } = yield* loadSimContext({
            root,
            lessonRootBinding: lessonRootBindingForRoot(root),
            model: run.modelSelection.model,
            domain: inferSimMemoryDomain({ task, role: "orchestrator" }),
            task,
            role: "orchestrator",
            teamScope,
            skipTelemetry: true,
          });
          if (teamContext !== undefined) {
            const postLoadTelemetry = yield* input.telemetryMonitor.recordContextInjection({
              scopeKey,
              bytes: utf8ByteLength(teamContext),
            });
            yield* recordAdaptiveStateToScratchpadStore(teamScope, {
              telemetry: postLoadTelemetry,
            }).pipe(Effect.catchCause(() => Effect.void));
          }
          return {
            decision,
            instructionOptions,
            teamContext,
            teamContextSimMemory,
            preinjectedLessons,
            adaptiveContextNote: undefined,
          };
        }
        if (!isPureNative) {
          const scratchpadRoot = decision.activatedCapabilities.includes("scratchpad")
            ? yield* resolveTargetRoot(providerMessage.text)
            : undefined;
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* recordAdaptiveStateToScratchpadStore(teamScope, {
            adaptiveDecision: decision,
            telemetry: yield* input.telemetryMonitor.getSnapshot(scopeKey),
          }).pipe(Effect.catchCause(() => Effect.void));
          const adaptiveContextNote = yield* loadSelectiveModeContext({
            decision,
            teamScope,
            taskText: providerMessage.text,
            scratchpadRoot,
            boundWorkspaceRoot,
            maxBytes: byteBudget,
          });
          if (adaptiveContextNote !== undefined) {
            const updatedTelemetry = yield* input.telemetryMonitor.recordContextInjection({
              scopeKey,
              bytes: utf8ByteLength(adaptiveContextNote),
            });
            yield* recordAdaptiveStateToScratchpadStore(teamScope, {
              telemetry: updatedTelemetry,
            }).pipe(Effect.catchCause(() => Effect.void));
          }
          return { decision, instructionOptions, teamContext: undefined, adaptiveContextNote };
        }
        if (hasExistingAdaptiveState || hasExistingScratchpadState || hasExistingChecklistState) {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* recordAdaptiveStateToScratchpadStore(teamScope, {
            adaptiveDecision: decision,
            telemetry: yield* input.telemetryMonitor.getSnapshot(scopeKey),
          }).pipe(Effect.catchCause(() => Effect.void));
        }
        return {
          decision,
          instructionOptions,
          teamContext: undefined,
          adaptiveContextNote: undefined,
        };
      }

      return yield* evaluateFollowUpAdaptiveTransition({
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
        liveTelemetry,
        nowIso,
        activeTeamSlot,
        telemetryMonitor: input.telemetryMonitor,
        resolveTargetRoot,
        boundWorkspaceRoot,
        isStartingAttempt: input.isStartingAttempt,
        lessonRootBindingForRoot,
      });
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
      const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyProviderThread = false) =>
        handoff.status === "ready" &&
        (handoff.targetRunId === run.id ||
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
                  !(
                    (handoff.delivery?.status === "injected" ||
                      handoff.delivery?.status === "inline") &&
                    handoff.fromProviderThreadIds.length > 0 &&
                    handoff.fromProviderThreadIds.every((id) =>
                      projection.providerThreads.some((candidate) => candidate.id === id),
                    )
                  )) ||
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
      const providerMessage = unsentResumeMessage ?? message;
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
        | { readonly handoffId: OrchestrationV2ContextHandoff["id"]; readonly text: string }
        | undefined;
      const firstUserMessage = projection.messages.find((candidate) => candidate.role === "user");
      const canReadThreads = !isLeafInspectorPrompt(firstUserMessage?.text ?? providerMessage.text);
      const baseUserText = withMessageSenderNote(
        providerMessage,
        projectComposerContextForProvider({
          text: providerMessage.text,
          records: providerMessage.context?.records ?? [],
        }),
      );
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
      // Native goal commands go verbatim; handoff history waits a turn.
      const goalDriver =
        session.driver === "codex" ||
        session.driver === "claudeAgent" ||
        session.providerSession.capabilities.turns.supportsNativeGoals === true;
      const goalCommand = goalDriver && parseGoalCommand(providerMessage) !== null;
      // The provider turn marks cancellation work delivered; restart continuations use their own text or resume natively.
      const noteContinuation = isRestartNoteContinuation(
        run,
        projection.runs,
        projection.providerTurns,
        projection.attempts,
      );
      const restartCancelledWork = pendingRestartCancelledBackgroundWork({
        runs: projection.runs,
        providerTurns: projection.providerTurns,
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
        providerTurns: projection.providerTurns,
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
      const targetRun = resumeSource ?? run;
      const firstRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
        (earliest, candidate) =>
          earliest === undefined || candidate.ordinal < earliest.ordinal ? candidate : earliest,
        undefined,
      );
      const isSlashCommand = isSlashCommandPrompt(providerMessage.text);
      const isPromptlessNativeResume = manualResume && unsentResumeMessage === undefined;
      const isTurnOne =
        firstUserMessage?.id === providerMessage.id &&
        firstRun?.id === targetRun.id &&
        projection.providerTurns.length === 0;
      const telemetryMonitor = yield* resolveTelemetryMonitor;
      let loadFreshSessionOrientation:
        | ((usedBytes?: number) => Effect.Effect<string | undefined, unknown>)
        | undefined;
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
        });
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
      }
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
        let taskContextReadFailed = false;
        const taskContext =
          teamScope !== undefined && delegatedTaskId !== undefined
            ? yield* readTeamDelegatedTaskContext(teamScope, delegatedTaskId).pipe(
                Effect.catchCause(() => {
                  taskContextReadFailed = true;
                  return Effect.undefined;
                }),
              )
            : undefined;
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
            !hasPreinjectedWorkspaceContextTag(selection.text)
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
          teamContext,
          adaptiveContextNote,
          compactionLedgerNote,
        ]
          .filter(Boolean)
          .join("\n\n");
      const tokenCap = yield* handoffTokenCapConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
      );
      const handoffContextForThread = (loadedProviderThread: OrchestrationV2ProviderThread) => {
        const measuredContext = latestNativeContextUsage(projection, providerThread);
        const previousSelection =
          measuredContext?.modelSelection ??
          projection.runs.findLast(
            (source) =>
              source.ordinal < run.ordinal &&
              source.startedAt !== null &&
              source.providerThreadId === providerThread.id,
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
        const settledHandoffs = projection.contextHandoffs.filter(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status !== "pending",
        );
        const deliveredItemIds = new Set(
          settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
        );
        const coveredItemIds = new Set([
          ...deliveredItemIds,
          ...settledHandoffs.flatMap((handoff) => handoff.delivery?.omittedItemIds ?? []),
        ]);
        const deliveredAttemptIds = new Set(
          projection.providerTurns.map((turn) => turn.runAttemptId),
        );
        const acceptedAttempts = projection.attempts.filter(
          (source) =>
            source.providerThreadId === providerThread.id && deliveredAttemptIds.has(source.id),
        );
        const nativeInputRunIds = new Set(
          acceptedAttempts
            .filter(
              (source) =>
                source.nativeThreadId !== undefined &&
                source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
            )
            .map((source) => source.runId),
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
        // Row identity survives recovery; only accepted native input and delivered history occupy the new session.
        const nativeContextEstimate = Effect.gen(function* () {
          return sameNativeThread
            ? (yield* projectionStore.getTurnStartHistory(input.threadId)).reduce((sum, item) => {
                const acceptedNatively =
                  item.providerThreadId === providerThread.id &&
                  item.runId !== null &&
                  (nativeInputRunIds.has(item.runId) ||
                    (legacyInputRunIds.has(item.runId) &&
                      !coveredItemIds.has(item.id) &&
                      !legacyRecoveredRunIds.has(item.runId)));
                if (item.runId === run.id || (!acceptedNatively && !deliveredItemIds.has(item.id)))
                  return sum;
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
              }, 0)
            : 0;
        });
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
        const budgetProviderThread = {
          ...loadedProviderThread,
          contextUsage: handoffUsage,
        };
        const missedRuns = projection.runs.filter(
          (source) =>
            source.ordinal < run.ordinal &&
            source.providerThreadId === providerThread.id &&
            (source.status === "failed" || source.status === "interrupted") &&
            !deliveredAttemptIds.has(source.activeAttemptId),
        );
        const missedRunIds = new Set(missedRuns.map((source) => source.id));
        return {
          sameNativeThread,
          handoffUsage,
          deliveredItemIds,
          coveredItemIds,
          acceptedAttempts,
          nativeInputRunIds,
          legacyInputRunIds,
          missedRuns,
          missedRunIds,
          budget: Effect.gen(function* () {
            const currentPromptNote = buildPromptNote();
            return handoffBudget({
              tokenCap,
              modelContextWindow,
              userText: currentPromptNote === "" ? userText : `${currentPromptNote}\n\n${userText}`,
              attachments: providerMessage.attachments,
              providerThread: budgetProviderThread,
              nativeContextEstimate:
                budgetProviderThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate
                  : 0,
            });
          }),
        };
      };
      const prepareRetryHandoff = Effect.fn("ProviderTurnStartService.prepareRetryHandoff")(
        function* (context: ReturnType<typeof handoffContextForThread>) {
          const { missedRunIds, coveredItemIds, missedRuns, acceptedAttempts } = context;
          const missedHistory =
            missedRunIds.size === 0
              ? []
              : (yield* projectionStore.getTurnStartHistory(input.threadId, [
                  ...missedRunIds,
                ])).filter((item) => item.runId !== null && missedRunIds.has(item.runId));
          const missedItems = missedHistory.filter(
            (item) => !coveredItemIds.has(item.id) && historicalMessage(item) !== null,
          );
          // The resume fallback summary already covers every earlier run in order. A
          // retry copy after it would rank older missed requests as the newest history.
          const handoffs =
            missedItems.length === 0 || resumeFellBack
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
                      from: missedRuns[0]!.ordinal,
                      to: missedRuns.at(-1)!.ordinal,
                    },
                    strategy: "delta_since_target_last_seen",
                    items: missedItems,
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ];
          // History delivery (inline or injected) is text only, so missed images ride on prompts
          // until a later run's is accepted. Compaction and /goal starts carry none. A missed run's
          // own accepted attempt predates its unsent steering input, so it does not count.
          const lastPromptOrdinal = Math.max(
            0,
            ...acceptedAttempts.flatMap((attempt) => {
              if (missedRunIds.has(attempt.runId)) return [];
              const source = projection.runs.find((candidate) => candidate.id === attempt.runId);
              const message = projection.messages.find(
                (candidate) => candidate.id === source?.userMessageId,
              );
              return source === undefined ||
                (message !== undefined &&
                  (isCompactionCommandMessage(message) ||
                    (goalDriver && parseGoalCommand(message) !== null)))
                ? []
                : [source.ordinal];
            }),
          );
          const attachments = missedHistory.flatMap((item) =>
            item.type === "user_message" &&
            missedRuns.some(
              (source) => source.id === item.runId && source.ordinal > lastPromptOrdinal,
            )
              ? item.attachments
              : [],
          );
          return { handoffs, attachments };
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
          const history = yield* projectionStore.getTurnStartHistory(input.threadId);
          const boundary = contextBoundaryOrdinal({ runs: projection.runs, turnItems: history });
          const from = Math.max(1, boundary);
          const items = [
            ...(boundary === 0
              ? yield* ContextHandoffService.readInheritedHandoffItems(
                  projectionStore,
                  projection.thread,
                )
              : []),
            ...history.filter((item) =>
              item.runId === null
                ? boundary === 0
                : projection.runs.some(
                    (source) =>
                      source.id === item.runId &&
                      source.ordinal >= boundary &&
                      source.ordinal < run.ordinal &&
                      source.status !== "rolled_back",
                  ),
            ),
          ];
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: providerThread.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: { from, to: Math.max(from, run.ordinal - 1) },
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
        // Delivery ranks later handoffs as newer history. Pending handoffs from
        // earlier runs predate this summary; handoffs for this run (provider-switch
        // delta, merge-back) are newer and must stay last.
        return [
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
          handoff,
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId === run.id),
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
                    turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId),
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
          const sourceItems = yield* ContextHandoffService.readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
          );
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
        const rotatedThread =
          resumed._tag === "Success" &&
          providerThread.nativeThreadRef?.nativeId != null &&
          resumed.success.nativeThreadRef?.nativeId != null &&
          resumed.success.nativeThreadRef.nativeId !== providerThread.nativeThreadRef.nativeId &&
          previousRun !== undefined
            ? resumed.success
            : undefined;
        if (resumed._tag === "Success" && rotatedThread === undefined) {
          const context = handoffContextForThread(resumed.success);
          context.budget = yield* Effect.cached(context.budget);
          resumedHandoffContext = context;
          resumedRetryHandoff = yield* prepareRetryHandoff(context);
          const fits = yield* deliverContextHandoffs({
            handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
            providerThread: { ...resumed.success, id: providerThread.id },
            budget: context.budget,
            deferInline: isCompactionCommandMessage(providerMessage) || goalCommand,
            alreadyDeliveredItemIds: context.deliveredItemIds,
            canReadThreads,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (fits) return resumed.success;
          const freshThread = { ...resumed.success, nativeThreadRef: null };
          const freshContext = handoffContextForThread(freshThread);
          const { handoff, replayPrompt } = yield* recoveryHandoff;
          const fitsFresh = yield* deliverContextHandoffs({
            handoffs: withRecoveryHandoff(handoff),
            providerThread: freshThread,
            budget: freshContext.budget,
            alreadyDeliveredItemIds: freshContext.deliveredItemIds,
            canReadThreads,
            replayOriginalPrompt:
              replayPrompt === undefined
                ? undefined
                : { handoffId: handoff.id, text: replayPrompt },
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
          fromModelSelections: previousRun === undefined ? [] : [previousRun.modelSelection],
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
          replayPrompt === undefined ? undefined : { handoffId: handoff.id, text: replayPrompt };
        resumeFellBack = true;
        recoveryTurnItem = handoffTurnItem;
        return replacement;
      });
      if (loadedProviderThread === undefined) return;
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      const now = yield* DateTime.now;
      const handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedProviderThread);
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
        ![providerMessage.text, teamContext, adaptiveContextNote].some(
          (part) => part !== undefined && hasHostEnvironmentTag(part),
        )
      ) {
        const hostEnvironmentXml = yield* loadHostEnvironmentXml;
        hostEnvironmentNote =
          hostEnvironmentXml === undefined
            ? undefined
            : `${HOST_ENVIRONMENT_GUIDANCE}\n\n${hostEnvironmentXml}`;
      }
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
          adaptiveContextNote === undefined ? 0 : utf8ByteLength(adaptiveContextNote) + 2,
        );
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          return;
        }
        if (freshOrientation !== undefined) {
          adaptiveContextNote = [adaptiveContextNote, freshOrientation]
            .filter(Boolean)
            .join("\n\n");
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
      let workspaceBoundaryOrdinal = 0;
      const freshContextRuns = projection.runs.filter(
        (candidate) => candidate.freshContext === true,
      );
      if (freshContextRuns.length > 0) {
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
        workspaceBoundaryOrdinal = contextBoundaryOrdinal({
          runs: projection.runs,
          turnItems: freshRunItems,
        });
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
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningProviderThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
        status: "running",
        startedAt: now,
      };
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
      const startWithHandoffs = Effect.fn("ProviderTurnStartService.startWithHandoffs")(
        function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
          const delivery = yield* deliverContextHandoffs({
            handoffs: [...effectiveHandoffs, ...retryHandoff.handoffs],
            deferInline: compact || goalCommand,
            providerThread: runningProviderThread,
            budget,
            alreadyDeliveredItemIds: deliveredItemIds,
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
            persist: persistHandoff,
          });
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
          const pendingPreinjectedLessons =
            preinjectedLessons === undefined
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
          const basePromptNote = buildPromptNote();
          const deliveredWorkspaceContext =
            teamContext !== undefined && hasPreinjectedWorkspaceContextTag(inlineDeliveryContext);
          const deliveredHostEnvironment =
            hostEnvironmentNote !== undefined && hasHostEnvironmentTag(inlineDeliveryContext);
          const effectivePromptNote =
            deliveredWorkspaceContext || deliveredHostEnvironment
              ? [
                  restartNote,
                  modelSwitchNote,
                  deliveredHostEnvironment ? undefined : hostEnvironmentNote,
                  deliveredWorkspaceContext ? undefined : teamContext,
                  adaptiveContextNote,
                  compactionLedgerNote,
                ]
                  .filter(Boolean)
                  .join("\n\n")
              : basePromptNote;
          const hasPreinjectedInPrompt =
            hasPreinjectedWorkspaceContextTag(effectivePromptNote) ||
            hasPreinjectedWorkspaceContextTag(inlineDeliveryContext) ||
            hasPreinjectedWorkspaceContextTag(userText);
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
          yield* operation.pipe(
            // Clear pending handoff markers for refused prompts so the next turn retains the native session.
            Effect.tapError((error) =>
              Effect.gen(function* () {
                if (!refusedBeforePrompt(error)) return;
                yield* delivery.unsent.pipe(
                  Effect.catchCause(() =>
                    Effect.logWarning("Failed to restore unsent context handoffs", {
                      runId: run.id,
                    }),
                  ),
                );
              }),
            ),
          );
          if (!compact && !goalCommand && resumeTurn === undefined) {
            let deliveredPreinjectedLessons =
              effectivePreinjectedLessons !== undefined &&
              text.includes(effectivePreinjectedLessons.block)
                ? effectivePreinjectedLessons
                : undefined;
            if (
              deliveredPreinjectedLessons === undefined &&
              hasPreinjectedWorkspaceContextTag(text)
            ) {
              const promptTask = firstUserMessage?.text ?? providerMessage.text;
              const inferredPromptRole = normalizeDelegatedRole(
                delegatedRoleFromPrompt(promptTask),
              )?.toLowerCase();
              const reconstructedRole = isLessonRole(inferredPromptRole)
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
              (yield* isCurrentAttemptInStatus("running").pipe(Effect.orElseSucceed(() => false)))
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
              : teamContextSimMemory.length > 0 && !deliveredWorkspaceContext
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
          yield* Effect.forEach(
            [
              delivery.delivered,
              ...(sideChatContext === "" || sideChatHandoff === undefined || nativeThreadId == null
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
        hasPreinjectedWorkspaceContextTag(promptNote) ||
        hasPreinjectedWorkspaceContextTag(userText);
      const needsDelegatedPreambleReconcile =
        !goalCommand &&
        !isCompactionCommandMessage(providerMessage) &&
        isDelegatedAppThread(projection.thread) &&
        (!nativeThreadHasTurns || hasPreinjectedInDirectPrompt) &&
        reconcilePreinjectedStandingPreamble(userText, {
          hasPreinjectedContext: hasPreinjectedInDirectPrompt,
        }) !== userText;
      const deliverySession =
        effectiveHandoffs.length === 0 &&
        retryHandoff.handoffs.length === 0 &&
        retryHandoff.attachments.length === 0 &&
        sideChatHandoff === undefined &&
        promptNote === "" &&
        !noteContinuation &&
        !hasPendingSimMemorySelection &&
        preinjectedLessons === undefined &&
        !hasPreinjectedInDirectPrompt &&
        !needsDelegatedPreambleReconcile &&
        (yield* provideLessonSeedStorage(
          readPendingPreinjectedLessonSeed(projection.thread.id, run.id),
        )) === undefined
          ? session
          : makeDeliverySession(session, startWithHandoffs);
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
          attempt: runningAttempt,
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
          ...(adaptiveInstructionOptions === undefined
            ? {}
            : { adaptiveInstructions: adaptiveInstructionOptions }),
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
