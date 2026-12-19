import {
  ALL_BUILT_IN_AGENT_ROLES,
  type AgentRole,
  CommandId,
  type CompletionReceiptSummary,
  DEFAULT_USAGE_SAVER_SETTINGS,
  DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
  DEFAULT_AGENT_ROLES,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpFailure,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpTaskTier,
  type ProviderOptionSelection,
  type RunId,
  type ServerProvider,
  type ServerSettings as ServerSettingsData,
  type SubagentTokenBudget,
  type ThreadId,
  type UsageSaverSettings,
  isOrchestrationV2WorkActive,
  normalizeAgentRoles,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as KeyedLock from "@egresscode/shared/KeyedLock";
import {
  isAbsolutePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import {
  agentTeamTeammateLane,
  implicitAgentTeamTeammateId,
  sanitizeModelSelectionOptions,
} from "@egresscode/shared/agentTeamSend";
import {
  canAutomaticallySelectProvider,
  canAutomaticallySubstituteProvider,
  exhaustedUsageWindow,
  isExplicitBillingProviderDriver,
  type ProviderBillingMetadataSources,
} from "@egresscode/shared/usageLimits";
import { buildDelegatedWorktreeBranchName } from "@egresscode/shared/git";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  clearThreadMarketplaceScope,
  recordThreadMarketplaceScope,
} from "./marketplaceMcpScope.ts";
import {
  resolveDelegationFallbackRole,
  resolveEligibleRoleFallbackSelection,
} from "../orchestration-v2/subagentUsageLimitFallback.ts";
import {
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  subagentReportToolTypes,
  subagentResultForRun,
  subagentResultTurnItemTypes,
} from "@egresscode/provider-core/server/subagentProjection";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import { AuthenticatedDelegation } from "../orchestration-v2/Orchestrator.ts";
import { delegatedTaskRun } from "../teamTaskLifecycle.ts";
import { resolveUsageSaverProfile } from "@egresscode/provider-core/adaptiveRouter";
import { exactLessonRootPath } from "./projectLessonStorage.ts";
import { isLiveCallerShell } from "./threadAccess.ts";
import { findOutOfScopeChangedFiles } from "../review/forbiddenDiffPatterns.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";
import {
  consumePendingPreinjectedLessonSeed,
  consumePersistedPendingPreinjectedLessonSeed,
  earliestWorkspacePreparedRun,
  persistPendingPreinjectedLessonSeedHandle,
  rekeyPendingPreinjectedLessonSeed,
  type PreinjectedLessons,
  rememberPendingPreinjectedLessonSeed,
} from "./delegatedRootContext.ts";
import {
  persistDelegatedSimSelection,
  removeDelegatedSimSelection,
} from "../simMemory/delegatedSimSelectionStore.ts";
import {
  DEFAULT_MAX_ACTIVE_LEAF_INSPECTORS_PER_THREAD,
  candidateReviewerVerdictGuidance,
  delegatedRoleEvidence,
  delegatedRoleFromPrompt,
  filterReadOnlyDelegatedReceiptFiles,
  findDelegatedRole,
  formatHandoffContext,
  isIndependentReviewerRole,
  isLeafInspectorTask,
  isPlannerPrompt,
  isReadOnlyDelegatedRole,
  isReviewRoundRole,
  leafInspectorDelegationModes,
  leafInspectorDelegationRefused,
  leafInspectorLimitMessage,
  localTaskLaunch,
  plannerDelegationModes,
  readOnlySpecialistDelegationModes,
  resolveInteractionMode,
  resolveRuntimeMode,
  resolveSpecialistRoleId,
  resolveTeammateSpecialistRoleId,
  restrictedDelegateTaskDenial,
  reviewerDelegationModes,
  usesReadOnlyStandingPreamble,
} from "./delegatedTaskModes.ts";
import { inspectPriorWorktreeSurvival, resolveDelegatedWorktreeBase } from "./delegatedWorktree.ts";
import {
  defaultDelegatedTokenBudget,
  routineDelegatedInteractionMode,
} from "./delegatedTaskDefaults.ts";
import { resolveCallerDelegatedRole } from "./delegatedRoleLineage.ts";
import { classifyChecklistReview, isReviewOrAuditDelegation } from "./reviewDelegationRetryCap.ts";
import {
  delegatedReceiptPatchFile,
  findOutOfScopeReceiptFiles,
  includeDelegatedReceiptPatchFiles,
  isDelegatedReceiptExempt,
  matchesGitReceiptRootDirectory,
  resolveDelegatedTaskGitWorktree,
  sameGitReceiptCheckout,
  readGitReceiptDirectoryIdentity,
  sameGitReceiptDirectory,
  verifyDelegatedTaskExistingWorktree,
} from "./delegatedTaskReceiptGitState.ts";
import {
  claimChecklistItemForDelegation,
  delegatedTaskTerminalStatus,
  hasDelegatedFinalSummary,
  hasSavedReceiptPatch,
  mutateTeamChecklist,
  readTeamChecklist,
  readTeamCompletionReceiptPatch,
  readTeamDelegatedTaskBudgetHistory,
  readTeamDelegatedTaskContext,
  requiresWorktreeReceiptPatch,
  resolveTeamThreadId,
  type TeamDelegatedTaskContext,
  verifyTeamCompletionReceiptPatch,
  findTeamDelegatedTaskContextByResumedFrom,
  listTeamCompletionReceiptRecords,
  listTeamCompletionReceipts,
  readTeamCandidateIndex,
  readTeamFileCheckpoint,
  readTeamScratchpadNotes,
  reassignChecklistItem,
  recordTeamDelegatedTaskContext,
  releaseChecklistItemClaim,
  removeUncommittedTeamDelegatedTaskIntent,
  sealTeamWorktreeReceipt,
  transferTeamReservationsByOwner,
  withTeamDelegatedTaskRegistration,
} from "../teamScratchpadStore.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import {
  countActiveLeafInspectorChildren,
  createCallerAccessHelpers,
  delegationBudgetReadFailure,
  errorMessage,
  failure,
  isFullHexSha,
  isVerifiedUnstartedPreReleaseFailure,
  makeOrchestratorTelemetry,
  recoverOptionalMcpOperation,
  rejectReviewerWorktreeIsolation,
  REVIEWER_HANDOFF_DIFF_MAX_BYTES,
  stableCommandId,
  threadManagementFailure,
} from "./OrchestratorOperationRecovery.ts";
import * as OrchestratorContextService from "./OrchestratorContextService.ts";
import {
  boundTurn1ContextBlocks,
  type DelegatedTaskBrief,
  encodeReviewReceiptId,
  formatCheckpointHandoff,
  formatHandoffPointer,
  formatReviewerDiffTruncationHint,
  HANDOFF_POINTER_MAX_BYTES,
  parseCheckpointHandoffId,
  type ReviewItem,
  shortReceiptRevision,
  TURN1_CONTEXT_BLOCKS_MAX_BYTES,
  buildDelegationPreinjectionSpanAttributes,
  normalizeDelegatedOwnerRole,
  RECOVERY_GIT_DIFF_MAX_BYTES,
  RECOVERY_GIT_STATUS_MAX_BYTES,
  RECOVERY_PRIOR_HANDOFFS_MAX_BYTES,
  RECOVERY_PRIOR_SUMMARY_MAX_BYTES,
  RECOVERY_SCRATCHPAD_TAIL_MAX_BYTES,
  resolveDelegatedContextInlineMaxBytes,
  resolveRoleTokenBudget,
  summarizeDelegatedPreinjectionOutcome,
  truncateRecoveryUtf8,
  truncateReviewerDiffUtf8,
  validateAndNormalizeTokenBudget,
} from "./OrchestratorContextService.ts";
import * as OrchestratorRoutingService from "./OrchestratorRoutingService.ts";
import {
  advertisedModel,
  applyDelegationEffortHint,
  capabilityOptionDescriptors,
  invalidCapabilityOptionSelections,
  invalidOptionSelections,
  isAcpDriver,
  isAcpNativeDefaultSentinel,
  knownOptions,
  mergeOptionSelections,
  normalizeProviderOptionSelections,
  providerConstraints,
  type RemoteProviderCapability,
  type ResolvedTarget,
  buildDelegationEffortHintSpanAttributes,
  type DelegatedTaskInternalOptions,
  deriveDelegationEffortHint,
  detectDelegationRosterDrift,
  ownRoleAssignment,
  RemoteTeammateCapabilities,
  reportDelegationRosterDrift,
  resolveConfiguredRoleModel,
  resolveRemoteConfiguredRoleModel,
  resolveRemoteRequestedRoleModel,
  resolveRequestedRoleModel,
} from "./OrchestratorRoutingService.ts";
import * as OrchestratorTaskService from "./OrchestratorTaskService.ts";
import {
  type CheckReviewRetry,
  emptySubagentResultRecords,
  isTerminalTaskStatus,
  latestTerminalResultRun,
  taskStatusForRun,
} from "./OrchestratorTaskService.ts";

const REVIEWER_HANDOFF_BRIEF_MAX_BYTES = 2_048;

const isContainedWithinDiffRoot = (
  pathService: Path.Path,
  rootResolved: string,
  candidateResolved: string,
): boolean => {
  const relative = pathService.relative(rootResolved, candidateResolved);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${pathService.sep}`) &&
      !relative.startsWith("../") &&
      !relative.startsWith("..\\") &&
      !pathService.isAbsolute(relative))
  );
};

const listApplicableAgentsPaths = Effect.fn("OrchestratorMcpService.listApplicableAgentsPaths")(
  function* (
    fileSystem: FileSystem.FileSystem,
    pathService: Path.Path,
    diffRoot: string,
    assignedPaths: ReadonlyArray<string>,
  ) {
    const rootResolved = pathService.resolve(diffRoot);
    const rootStat = yield* fileSystem.stat(rootResolved).pipe(Effect.option);
    if (Option.isNone(rootStat) || rootStat.value.type !== "Directory") return undefined;

    const candidateRelDirs = new Map<string, string>([["", ""]]);
    for (const rawEntry of assignedPaths) {
      const trimmed = rawEntry.trim();
      if (trimmed.length === 0) continue;
      if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) continue;
      if (
        pathService.sep === "/" &&
        (/^[a-zA-Z]:[/\\]/.test(trimmed) || trimmed.startsWith("\\\\"))
      ) {
        continue;
      }
      const normalized = trimmed.replaceAll("\\", "/");
      const endsWithSlash = normalized.endsWith("/");
      const isUnc = normalized.startsWith("//");
      const isPosixRooted = !isUnc && normalized.startsWith("/");
      const bodySegments = (
        isUnc ? normalized.slice(2) : isPosixRooted ? normalized.slice(1) : normalized
      ).split("/");
      const prefixSegments: Array<string> = [];
      let hadGlob = false;
      for (const segment of bodySegments) {
        if (/[*?[\]]/.test(segment)) {
          hadGlob = true;
          break;
        }
        if (segment.length > 0) prefixSegments.push(segment);
      }
      const prefixPath = (isUnc ? "//" : isPosixRooted ? "/" : "") + prefixSegments.join("/");
      const resolved = pathService.resolve(rootResolved, prefixPath);
      if (!isContainedWithinDiffRoot(pathService, rootResolved, resolved)) continue;
      let current =
        hadGlob || endsWithSlash || resolved === rootResolved
          ? resolved
          : pathService.dirname(resolved);
      while (isContainedWithinDiffRoot(pathService, rootResolved, current)) {
        const relDir = pathService.relative(rootResolved, current).replaceAll("\\", "/");
        const key = pathService.sep === "\\" ? relDir.toLowerCase() : relDir;
        if (!candidateRelDirs.has(key)) candidateRelDirs.set(key, relDir);
        if (relDir === "") break;
        const parent = pathService.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }

    const sortedRelDirs = [...candidateRelDirs.values()].toSorted((left, right) => {
      const leftDepth = left === "" ? 0 : left.split("/").length;
      const rightDepth = right === "" ? 0 : right.split("/").length;
      if (leftDepth !== rightDepth) return leftDepth - rightDepth;
      return left.localeCompare(right);
    });
    const realRootOpt = yield* fileSystem.realPath(rootResolved).pipe(Effect.option);
    if (Option.isNone(realRootOpt)) return undefined;
    const found: Array<string> = [];
    for (const relDir of sortedRelDirs) {
      const dirPath = relDir === "" ? rootResolved : pathService.join(rootResolved, relDir);
      const candidatePath = pathService.join(dirPath, "AGENTS.md");
      const info = yield* fileSystem.stat(candidatePath).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") continue;
      // Fail closed when realPath fails so symlinked AGENTS.md cannot escape diffRoot.
      const realCandidateOpt = yield* fileSystem.realPath(candidatePath).pipe(Effect.option);
      if (
        Option.isNone(realCandidateOpt) ||
        !isContainedWithinDiffRoot(pathService, realRootOpt.value, realCandidateOpt.value)
      ) {
        continue;
      }
      found.push(relDir === "" ? "AGENTS.md" : `${relDir}/AGENTS.md`);
    }
    return found as ReadonlyArray<string>;
  },
);

export interface OrchestratorDelegationServiceShape {
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
    access?: "live" | "pending-linked-admission",
    internalOptions?: DelegatedTaskInternalOptions,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
}

export class OrchestratorDelegationService extends Context.Service<
  OrchestratorDelegationService,
  OrchestratorDelegationServiceShape
>()("ec/mcp/OrchestratorDelegationService") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const layerPeerForwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const hostEnvironment = yield* HostProcess.Environment;
  const configuredInspectorLimit = hostEnvironment.ECCODE_MCP_MAX_ACTIVE_LEAF_INSPECTORS?.trim();
  const maxActiveLeafInspectors =
    configuredInspectorLimit !== undefined && /^-?\d+$/.test(configuredInspectorLimit)
      ? Math.min(8, Math.max(1, Number(configuredInspectorLimit)))
      : DEFAULT_MAX_ACTIVE_LEAF_INSPECTORS_PER_THREAD;
  const context = yield* OrchestratorContextService.OrchestratorContextService;
  const routing = yield* OrchestratorRoutingService.OrchestratorRoutingService;
  const tasks = yield* OrchestratorTaskService.OrchestratorTaskService;
  const telemetry = yield* makeOrchestratorTelemetry;
  const { recordMcpToolTelemetry, recordDelegationCommTelemetry, recordRecoveryTelemetry } =
    telemetry;
  const {
    layerFileSystem,
    layerPath,
    provideSimSelectionStorage,
    delegatedTaskContextByTaskId,
    digest,
    readDelegatedTaskBrief,
    historicalTaskIdentity,
    matchesInheritedResumeRole,
    removeDelegatedTaskBrief,
    persistDelegatedTaskBrief,
    resolveReviewCommit,
    reviewGit,
    resolveTeamScopeResult,
    resolveTeamScopeOption,
    resolveDelegationTeamScope,
    resolveDelegatedTaskTargetRoot,
    resolveFreshPrimarySharedCheckpointRoot,
    loadChildRootContext,
    loadDelegatedTaskContext,
    readDelegatedTaskContextUnlocked,
    readDelegationChecklist,
    receiptFingerprint,
  } = context;
  const {
    usageLimitBreaker,
    loadProviders,
    loadOrchestrationCapableInstanceIds,
    activeTeamSlot,
    selectedRoster,
    resolveTargetRechecking,
  } = routing;
  const {
    completionReceiptCacheByTaskId,
    pruneStaleReviewRetryState,
    releaseChildThreadReservations,
    finalizeTerminalTaskReceipt,
    deriveCompletedChildAssistantSummary,
    resolveDelegationBudgetItemId,
    enforceChecklistDelegationBudget,
    withReviewRetryAdmissionGuard,
    readTask,
    deliverDelegatedTask,
    awaitTask,
  } = tasks;
  const { requireProject, loadThreadRecords, loadTasks, loadThreadCaller, requestKey } =
    createCallerAccessHelpers({ threadManagement, projects, random });

  const leafInspectorDispatchReservations = yield* SynchronizedRef.make(
    new Map<ThreadId, number>(),
  );
  const resumeAdmissionLock = yield* KeyedLock.make();
  const delegationRequestLock = yield* KeyedLock.make();
  const resumedBySourceTaskId = new Map<
    NodeId,
    { readonly commandId: string; readonly taskId: NodeId; readonly childThreadId?: ThreadId }
  >();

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
    const handoffFsOpt: Option.Option<FileSystem.FileSystem> = independentReviewer
      ? Option.orElse(yield* Effect.serviceOption(FileSystem.FileSystem), () => layerFileSystem)
      : Option.none();
    const handoffPathOpt: Option.Option<Path.Path> = independentReviewer
      ? Option.orElse(yield* Effect.serviceOption(Path.Path), () => layerPath)
      : Option.none();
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
          : yield* store.value.provide(readTeamDelegatedTaskContext(store.value.scope, id)).pipe(
              recoverOptionalMcpOperation({
                operation: "load_handoff_context.read_task_context",
                category: "team_context",
                remediation:
                  "Verify team delegated task context storage; handoff summary proceeded without persisted task context.",
              }),
            )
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
            .pipe(
              recoverOptionalMcpOperation({
                operation: "load_handoff_context.read_reviewer_receipt_turn_items",
                category: "thread_read",
                remediation:
                  "Verify thread projection storage; read-only receipt file filtering proceeded with receipt metadata.",
              }),
            );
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

        const specItem = checklistItem ?? (itemMatches ? requestedItem : undefined);
        const dispatchBrief = options.dispatchTask.trim();
        const reviewBriefSection =
          dispatchBrief.length > 0
            ? `#### Review Brief\n${truncateRecoveryUtf8(dispatchBrief, REVIEWER_HANDOFF_BRIEF_MAX_BYTES, "review brief")}`
            : undefined;
        const assignedInstructionPaths =
          specItem?.files && specItem.files.length > 0 ? specItem.files : changedFiles;
        const applicableAgentsPaths =
          diffRoot !== undefined && Option.isSome(handoffFsOpt) && Option.isSome(handoffPathOpt)
            ? yield* listApplicableAgentsPaths(
                handoffFsOpt.value,
                handoffPathOpt.value,
                diffRoot,
                assignedInstructionPaths,
              )
            : undefined;
        const plannerSpecLines = [
          "#### Planner Spec",
          `- id: ${specItem?.id ?? linkedChecklistItemId ?? options.checklistItemId ?? "(unlinked)"}`,
          ...(specItem?.text ? [`- text: ${specItem.text}`] : []),
          ...(specItem?.files && specItem.files.length > 0
            ? [`- files: [${specItem.files.join(", ")}]`]
            : []),
          ...(specItem?.acceptanceCriteria
            ? [`- acceptanceCriteria: ${specItem.acceptanceCriteria}`]
            : []),
          ...(specItem?.verifyCmd ? [`- verifyCmd: ${specItem.verifyCmd}`] : []),
          ...(applicableAgentsPaths !== undefined
            ? [
                applicableAgentsPaths.length > 0
                  ? `- applicableInstructions: [${applicableAgentsPaths.join(", ")}] (existing files only; do not probe missing AGENTS.md paths)`
                  : "- applicableInstructions: [] (none verified; do not probe missing AGENTS.md paths)",
              ]
            : []),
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
                recoverOptionalMcpOperation({
                  operation: "load_handoff_context.resolve_dispatch_base_commit",
                  category: "git_read",
                  remediation:
                    "Verify git HEAD readability in dispatch root before binding review diff evidence.",
                }),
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
                "- No saved team patch is available (ec_diff receiptId requires a saved team patch). Use ec_diff with paths on shared checkouts; the file inventory and check results alone do not establish review coverage.",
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
                "- No saved patch is available for this handoff (ec_diff receiptId requires a saved team patch; use ec_diff with paths on shared checkouts).",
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
        const hasPassingVerifyEvidence =
          specItem?.verificationEvidence?.some((ev) => ev.passed) === true;
        const evidenceLines =
          specItem?.verificationEvidence !== undefined && specItem.verificationEvidence.length > 0
            ? [
                "- verificationEvidence:",
                ...specItem.verificationEvidence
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
          ...(hasPassingVerifyEvidence
            ? [
                "- Passing verificationEvidence is recorded above; skip identical ec_verify checks unless the diff changed or an unverified gap remains.",
              ]
            : []),
          ...(ecDiffCall
            ? [
                hasPassingVerifyEvidence
                  ? `- inspect the saved patch via ${ecDiffCall} (receiptId requires a saved team patch; use ec_diff with paths on shared checkouts).`
                  : `- verify independently via ${ecDiffCall} and ec_verify (receiptId requires a saved team patch; use ec_diff with paths on shared checkouts).`,
              ]
            : [
                "- No saved team patch receiptId is available here (ec_diff receiptId requires a saved team patch; use ec_diff with paths on shared checkouts).",
              ]),
        ];

        const reviewerSections = [
          `Task ${id} (${task?.status ?? "completed"}): strict zero-chat-context review packet (Coder prose and scratchpad omitted).`,
          ...(reviewBriefSection !== undefined ? [reviewBriefSection] : []),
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
              .pipe(
                recoverOptionalMcpOperation({
                  operation: "load_handoff_context.read_checkpoint_entry",
                  category: "checkpoint_read",
                  remediation:
                    "Verify shared team checkpoint entry readability; handoff fell back to unverified pointer.",
                }),
              )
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
            .pipe(
              recoverOptionalMcpOperation({
                operation: "load_handoff_context.read_scratchpad_receipt_turn_items",
                category: "thread_read",
                remediation:
                  "Verify thread projection storage; scratchpad pointer proceeded without turn-item filtering.",
              }),
            );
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

  const matchesPrimaryCheckoutRoot = (
    candidate: string | undefined,
    normalizedProjectRoot: string,
  ): candidate is string => {
    const trimmed = candidate?.trim();
    return (
      trimmed !== undefined &&
      trimmed.length > 0 &&
      isAbsolutePath(trimmed) &&
      normalizeProjectPathForComparison(trimmed) === normalizedProjectRoot
    );
  };

  const resolveReusableTaskWorktree = Effect.fn(
    "OrchestratorMcpService.resolveReusableTaskWorktree",
  )(function* (
    parent: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    >,
    taskId: NodeId,
    taskText: string,
    store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>,
    execute: typeof gitDriver.execute,
    options?: { readonly sharedPrimaryOnly?: boolean | undefined },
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
    if (childTeam !== store.value.scope.teamThreadId || context?.childThreadId !== childThread.id) {
      return yield* unavailableWorktree;
    }
    const hasChildWorktreePath =
      childThread.worktreePath != null && childThread.worktreePath.trim().length > 0;
    if (!hasChildWorktreePath) {
      const hasParentWorktreePath =
        parent.worktreePath != null && parent.worktreePath.trim().length > 0;
      // Do not reject receiptFinalizedKey: ordinary shared tasks record it when finalizing summary receipts.
      if (
        hasParentWorktreePath ||
        context.registrationState === "intent" ||
        context.receiptWorktree !== undefined ||
        context.receiptGitBaseline !== undefined ||
        context.receiptSealed === true
      ) {
        return yield* unavailableWorktree;
      }
      const project = yield* requireProject(parent.projectId);
      const projectRoot = project.workspaceRoot?.trim();
      if (!projectRoot || !isAbsolutePath(projectRoot)) {
        return yield* unavailableWorktree;
      }
      const normalizedProjectRoot = normalizeProjectPathForComparison(projectRoot);
      if (
        !matchesPrimaryCheckoutRoot(context.root, normalizedProjectRoot) ||
        (context.checkpointSharedRoot !== undefined &&
          !matchesPrimaryCheckoutRoot(context.checkpointSharedRoot, normalizedProjectRoot))
      ) {
        return yield* unavailableWorktree;
      }
      for (const run of child.runs) {
        if (
          run.worktreeBindingProjectId != null ||
          run.preparedWorktreeRepository != null ||
          run.preparedWorktreeRoot != null ||
          run.preparedWorktreeBranch != null
        ) {
          return yield* unavailableWorktree;
        }
        if (
          run.lessonRootBinding !== undefined &&
          (run.lessonRootBinding.projectId !== parent.projectId ||
            !matchesPrimaryCheckoutRoot(run.lessonRootBinding.root, normalizedProjectRoot))
        ) {
          return yield* unavailableWorktree;
        }
        const prep = run.workspacePreparation;
        if (
          prep !== undefined &&
          (prep.type !== "root" ||
            (prep.root !== undefined &&
              !matchesPrimaryCheckoutRoot(prep.root, normalizedProjectRoot)))
        ) {
          return yield* unavailableWorktree;
        }
      }
      const currentTargetRoot = (yield* resolveDelegatedTaskTargetRoot(parent, taskText))?.trim();
      if (!matchesPrimaryCheckoutRoot(currentTargetRoot, normalizedProjectRoot)) {
        return yield* unavailableWorktree;
      }
      return { kind: "shared_primary" as const, root: currentTargetRoot };
    }
    if (options?.sharedPrimaryOnly === true) {
      return yield* unavailableWorktree;
    }
    const baseline = context.receiptGitBaseline;
    if (
      baseline?.state !== "captured" ||
      !(
        child.runs.some((run) => run.workspacePreparation?.type === "worktree") ||
        context.receiptWorktree?.kind === "reused"
      )
    ) {
      return yield* unavailableWorktree;
    }
    const project = yield* requireProject(parent.projectId);
    const identity = yield* resolveDelegatedTaskGitWorktree(
      execute,
      childThread.worktreePath!,
    ).pipe(Effect.mapError(() => unavailableWorktree));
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
      !(yield* matchesRoot(childThread.worktreePath!))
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
      kind: "managed_worktree" as const,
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

  return OrchestratorDelegationService.of({
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(
      function* (caller, req, access, internalOptions) {
        const { scope, parent } = yield* loadThreadCaller(caller, "delegate_task");
        const callerRole = yield* resolveCallerDelegatedRole(
          scope,
          threadManagement,
          parent.thread,
        );
        const denial = restrictedDelegateTaskDenial(callerRole, req);
        if (denial !== undefined) return yield* denial;
        const environmentId = PeerForwarding.remoteTarget(scope, req.target?.environmentId);
        const key = yield* requestKey(req.clientRequestId);
        const commandId =
          environmentId === undefined
            ? stableCommandId({ scope, requestKey: key, operation: "delegate-task" })
            : RemoteDelegation.remoteDelegationCommandId(scope.requestNamespace, key);
        const isCommittedCommand = Effect.fn("OrchestratorMcpService.isCommittedCommand")(
          function* (checkCommandId: CommandId, checkTaskId: NodeId) {
            const receiptFound = yield* threadManagement.hasReceipt(checkCommandId).pipe(
              recoverOptionalMcpOperation({
                operation: "delegate_task.verify_command_receipt",
                category: "commit_verification",
                remediation:
                  "Check orchestration receipt storage and retry with the same clientRequestId.",
              }),
            );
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
                recoverOptionalMcpOperation({
                  operation: "delegate_task.verify_subagent_projection",
                  category: "commit_verification",
                  remediation:
                    "Check thread projection storage and retry with the same clientRequestId.",
                }),
              );
            if (subagentFound === true) return true;
            return receiptFound === false && subagentFound === false ? false : undefined;
          },
        );
        const requireCommitState = Effect.fn("OrchestratorMcpService.requireCommitState")(
          function* (checkCommandId: CommandId, checkTaskId: NodeId) {
            const committed = yield* isCommittedCommand(checkCommandId, checkTaskId);
            if (committed === undefined) {
              return yield* failure(
                "orchestration_error",
                "Unable to verify delegated task state.",
              );
            }
            return committed;
          },
        );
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
                resolveProjectSettings(loadedSettings, parent.thread.projectId).settings
                  .agentRoles ??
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
              resolveProjectSettings(settings, parent.thread.projectId).settings
                .agentRoleAssignments;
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
          const item = checklist.items.find(
            (candidate) => candidate.id === options.checklistItemId,
          );
          if (item === undefined) {
            return yield* failure(
              "invalid_request",
              `Checklist item ${options.checklistItemId} does not exist.`,
            );
          }
          if (item.circuitBreakerTripped === true) {
            const summaryBlock =
              item.circuitBreakerSummary !== undefined &&
              item.circuitBreakerSummary.trim().length > 0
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
          const receiptGitBaseline =
            existing?.receiptGitBaseline ?? registration.receiptGitBaseline;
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
              resolveProjectSettings(settings, parent.thread.projectId).settings
                .agentRoleAssignments;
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
            const hasCandidateSelection = rawCandidates.some(
              (selection) => selection !== undefined,
            );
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
              if (strictTeammateBinding && matched === undefined)
                return yield* teammateTargetFailure;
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
                        (input.target?.driverKind === undefined ||
                          input.target.driverKind === driver)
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
                          (provider) =>
                            provider.providerInstanceId === inheritedSelection.instanceId,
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
                        ? resolveRemoteRequestedRoleModel(
                            overrideProvider,
                            inheritedSelection.model,
                          )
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
                    (requestedChecklistItemId !== undefined ||
                      requestedHandoffTaskIds !== undefined),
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
                (remoteRoleId !== undefined &&
                input.role !== undefined &&
                remoteRoleId === input.role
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
              const roleAliases = {
                implementation: "coder",
                design: "designer",
                review: "reviewer",
              };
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
            const isSharedPrimaryReuseForHandoff =
              !isRetryOfAcceptedDelegation &&
              reuseWorktreeFromTaskId !== undefined &&
              delegateInput.handoffTaskIds !== undefined &&
              delegateInput.handoffTaskIds.length > 0
                ? yield* resolveReusableTaskWorktree(
                    parent.thread,
                    reuseWorktreeFromTaskId,
                    delegateInput.task,
                    store,
                    gitDriver.execute,
                    { sharedPrimaryOnly: true },
                  ).pipe(
                    Effect.map((resolved) => resolved.kind === "shared_primary"),
                    Effect.orElseSucceed(() => false),
                  )
                : false;
            const receivingCheckpointSharedRoot = isRetryOfAcceptedDelegation
              ? undefined
              : yield* resolveFreshPrimarySharedCheckpointRoot({
                  parentThread: parent.thread,
                  taskText: delegateInput.task,
                  isolation: delegateInput.isolation,
                  resumed: resumeFromTaskId !== undefined,
                  reusedWorktree:
                    reuseWorktreeFromTaskId !== undefined && !isSharedPrimaryReuseForHandoff,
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
                isRetryOfAcceptedDelegation ||
                (yield* requireCommitState(commandId, plannedTaskId));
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
                      ).pipe(
                        recoverOptionalMcpOperation({
                          operation: "delegate_task.read_active_peer_context",
                          category: "team_context",
                          remediation:
                            "Inspect team task context storage for active peer checklist conflict checks.",
                        }),
                      );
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
                    ).pipe(
                      recoverOptionalMcpOperation({
                        operation: "delegate_task.read_review_round_candidate_context",
                        category: "team_context",
                        remediation:
                          "Inspect team task context storage; review-round counting fell back to subagent metadata.",
                      }),
                    );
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
                      const fallbackDescriptors =
                        advertisedFallback?.capabilities?.optionDescriptors;
                      const fallbackOptions = normalizeProviderOptionSelections(
                        fallbackDescriptors,
                        fallbackCandidate.selection.options,
                      );
                      const explicitOptions = input.target?.options;
                      const explicitFallbackOptions =
                        explicitOptions !== undefined &&
                        (explicitOptions.length === 0 ||
                          enforceBoundTarget ||
                          fallbackCandidate.selection.instanceId ===
                            target.modelSelection.instanceId)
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
                      const options = mergeOptionSelections(
                        fallbackOptions,
                        explicitFallbackOptions,
                      );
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
                const resolvedProviderForEffort = providers.find(
                  (provider) => provider.instanceId === target.modelSelection.instanceId,
                );
                const resolvedAdvertisedForEffort =
                  resolvedProviderForEffort === undefined
                    ? undefined
                    : advertisedModel(resolvedProviderForEffort, target.modelSelection.model);
                const derivedEffort = deriveDelegationEffortHint({
                  explicitEffortHint: internalOptions?.effortHint,
                  tier: delegateInput.tier,
                  usageSaver: effectiveUsageSaver,
                });
                const effortHintResult = applyDelegationEffortHint({
                  modelSelection: target.modelSelection,
                  optionDescriptors: resolvedAdvertisedForEffort?.capabilities?.optionDescriptors,
                  explicitTargetOptions: input.target?.options,
                  pinnedSelection: pinned !== undefined,
                  hint: derivedEffort.hint,
                  source: derivedEffort.source,
                });
                if (effortHintResult.applied) {
                  target = {
                    ...target,
                    modelSelection: effortHintResult.modelSelection,
                  };
                }
                yield* Effect.annotateCurrentSpan(
                  buildDelegationEffortHintSpanAttributes(effortHintResult),
                );

                const { settings: driftSettings } = yield* ensureEffectiveRoles();
                const liveProjectRoleAssignments = resolveProjectSettings(
                  driftSettings,
                  parent.thread.projectId,
                ).settings.agentRoleAssignments;
                const driftRoleId =
                  authoritativeTeammate?.id ??
                  resolvedRoleId ??
                  delegateInput.role ??
                  effectiveOwnerRole;
                const threadRoleSelection =
                  driftRoleId === undefined
                    ? undefined
                    : ownRoleAssignment(
                        parent.thread.agentRoleAssignments ?? undefined,
                        driftRoleId,
                      );
                const liveRoleSelection =
                  pinned ??
                  (driftRoleId === undefined
                    ? undefined
                    : ownRoleAssignment(liveProjectRoleAssignments, driftRoleId));
                const rosterDrift = detectDelegationRosterDrift({
                  roleId: driftRoleId,
                  teammateId: authoritativeTeammate?.id ?? input.teammateId,
                  threadRoleSelection,
                  liveRoleSelection,
                  priorResumeSelection: resumeSource?.priorModelSelection,
                  resolvedSelection: target.modelSelection,
                  providers,
                });
                yield* reportDelegationRosterDrift(rosterDrift);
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
                const extractDurableReceiptBase = (
                  receipt: CompletionReceiptSummary | undefined,
                ) => {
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
              let reusedSharedPrimaryRoot: string | undefined;
              if (reuseWorktreeFromTaskId !== undefined && !accepted) {
                const source = yield* resolveReusableTaskWorktree(
                  parent.thread,
                  reuseWorktreeFromTaskId,
                  delegateInput.task,
                  store,
                  dispatchGit.execute,
                );
                if (source.kind === "shared_primary") {
                  reusedSharedPrimaryRoot = source.root;
                } else {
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
                }
              }
              const reusedSharedPrimary = reusedSharedPrimaryRoot !== undefined;
              const reusedManagedWorktree =
                reuseWorktreeFromTaskId !== undefined && !accepted && !reusedSharedPrimary;
              if (resumeSource !== undefined && !accepted) {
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
                          failure(
                            "invalid_request",
                            "Unable to resolve the parent checkout commit.",
                          ),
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
              } else if (
                reusedSharedPrimary ||
                (reuseWorktreeFromTaskId === undefined &&
                  (!accepted || existingContext === undefined))
              ) {
                capturedRoot =
                  reusedSharedPrimaryRoot ??
                  (delegateInput.isolation === "worktree"
                    ? (parent.thread.worktreePath ??
                      Option.getOrUndefined(
                        yield* projects
                          .getById(parent.thread.projectId)
                          .pipe(Effect.catchCause(() => Effect.succeedNone)),
                      )?.workspaceRoot)
                    : yield* resolveDelegatedTaskTargetRoot(parent.thread, delegateInput.task));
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
                          failure(
                            "invalid_request",
                            "Unable to read inherited worktree ownership.",
                          ),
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
              const effectiveInlineMaxBytes = resolveDelegatedContextInlineMaxBytes({
                explicitInlineMaxBytes: internalOptions?.inlineMaxBytes,
                hasTeamScope: Option.isSome(store),
                turn1BudgetBytes: TURN1_CONTEXT_BLOCKS_MAX_BYTES,
              });
              const rootContextSkipped = accepted || workspaceStrategy?.type === "worktree";
              const rootContext = rootContextSkipped
                ? undefined
                : yield* loadChildRootContext(parent.thread, delegateInput.task, {
                    resumed: resumeSource !== undefined,
                    pinnedRoot:
                      workspaceStrategy?.type === "existing_worktree"
                        ? (resumeSource?.literalWorktreePath ?? workspaceStrategy.worktreePath)
                        : undefined,
                    pinnedLessonRootBinding,
                    activeChecklistItemId: effectiveChecklistItemId,
                    providerInstanceId: target.modelSelection.instanceId,
                    model: target.modelSelection.model,
                    role: delegateInput.role ?? effectiveOwnerRole,
                    delegatedRole: specialistRole ?? delegateInput.role ?? effectiveOwnerRole,
                    teamScope: Option.isSome(store) ? store.value.scope : undefined,
                    usageSaver: effectiveUsageSaver,
                    contextWindowTokens: validatedContextWindowTokens,
                    ...(internalOptions?.inlineMaxBytes === undefined
                      ? {}
                      : { inlineMaxBytes: effectiveInlineMaxBytes }),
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
              const preinjectionOutcome = summarizeDelegatedPreinjectionOutcome({
                skipped: rootContextSkipped,
                selection: rootContext,
                boundedText: boundedPreinjectedRootContext,
                fallbackInlineMaxBytes: effectiveInlineMaxBytes,
              });
              yield* Effect.annotateCurrentSpan(
                buildDelegationPreinjectionSpanAttributes(preinjectionOutcome),
              );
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
                    reusedWorktree: reusedManagedWorktree,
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
                          preinjectionOutcome.bytes > 0 ? preinjectionOutcome.bytes : undefined,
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
          (stored) =>
            stored.event.type === "run.created" && stored.event.threadId === childThreadId,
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
      },
    ),
  });
});

export const layer: Layer.Layer<
  OrchestratorDelegationService,
  never,
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
  | OrchestratorContextService.OrchestratorContextService
  | OrchestratorRoutingService.OrchestratorRoutingService
  | OrchestratorTaskService.OrchestratorTaskService
> = Layer.effect(OrchestratorDelegationService, make);
