import {
  type CompletionReceiptCheck,
  type CompletionReceiptCheckSource,
  type CompletionReceiptSummary,
  type EnvironmentId,
  NodeId,
  ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  isDelegatedAppThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpTokenUsage,
  type RunAttemptId,
  type RunId,
  type ThreadId,
  isOrchestrationV2WorkActive,
} from "@egresscode/contracts";
import * as KeyedLock from "@egresscode/shared/KeyedLock";
import {
  latestRootProviderFailure,
  runRanAfter,
} from "@egresscode/shared/orchestrationV2ThreadError";
import { normalizeProjectPathForDispatch } from "@egresscode/shared/path";
import { formatThreadLink } from "@egresscode/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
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
import * as Stream from "effect/Stream";
import {
  checklistCapContinuationIds,
  hasChecklistCapContinuation,
  legacyChecklistCapContinuation,
} from "../orchestration-v2/ChecklistCapContinuation.ts";
import {
  subagentReportToolTypes,
  subagentResultForRun,
  subagentResultTurnItemTypes,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@egresscode/provider-core/server/subagentProjection";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import { providerRuntimeMode } from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
} from "./McpInvocationContext.ts";
import { acpCallerInlineCapBytes, acpCallerWaitCapMs, callerInlineCapBytes } from "./acpCallers.ts";
import { resolveCallerDelegatedRole } from "./delegatedRoleLineage.ts";
import {
  delegatedReceiptSimEvidence,
  delegatedReviewSimEvidence,
  effectiveDelegatedTaskId,
  isNonImplementationRole,
  recordSimRunOutcomeBestEffort,
  resolveImplementationSimRunForLineage,
  simRunRef,
} from "../simMemory/simRunOutcomeHelpers.ts";
import { removeDelegatedSimSelection } from "../simMemory/delegatedSimSelectionStore.ts";
import { delegatedTaskRun, taskResultTransfer } from "../teamTaskLifecycle.ts";
import {
  delegatedRoleEvidence,
  filterReadOnlyDelegatedReceiptFiles,
  isReadOnlyDelegatedRole,
  resolveInteractionMode,
  resolveRuntimeMode,
  isIndependentReviewerRole,
  isLeafInspectorTask,
  isReviewRoundRole,
} from "./delegatedTaskModes.ts";
import { deriveCompletionReceiptStatus } from "./completionReceiptStatus.ts";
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
  GitReceiptError,
  isDelegatedReceiptExempt,
} from "./delegatedTaskReceiptGitState.ts";
import {
  parseCargoVerifyDiagnostics,
  parseOxlintVerifyDiagnostics,
  parseTypeScriptVerifyDiagnostics,
  parseVitestVerifyDiagnostics,
  toWorkspaceRelativePosixPath,
} from "../review/verificationDiagnostics.ts";
import {
  delegatedTaskTerminalStatus,
  listTeamCompletionReceiptRecords,
  listTeamCompletionReceipts,
  readFullTeamScratchpad,
  readTeamChecklist,
  readTeamDelegatedTaskBudgetHistory,
  readTeamDelegatedTaskContext,
  recordTeamDelegatedTaskContext,
  withTeamDelegatedTaskRegistration,
  hasSavedReceiptPatch,
  mutateTeamChecklist,
  confirmChecklistCapContinuation,
  decideChecklistCapExtension,
  replaceChecklistCapContinuationDelivery,
  requestChecklistCapExtension,
  type ChecklistCapExtensionInput,
  reachedChecklistCapExtensionLimit,
  recordTeamCompletionReceipt,
  releaseTeamReservationsByOwner,
  requiresWorktreeReceiptPatch,
  type TeamDelegatedTaskContext,
  type TeamScratchpadChecklistItem,
  settleTeamDelegatedTask,
  verifyTeamCompletionReceiptPatch,
} from "../teamScratchpadStore.ts";
import { isLiveCallerShell } from "./threadAccess.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import {
  agentStopReason,
  createCallerAccessHelpers,
  delegationBudgetReadFailure,
  errorMessage,
  failure,
  isApprovalRequestKind,
  isDelegateTaskResult,
  isOrchestratorMcpFailure,
  runExecutedModel,
  makeOrchestratorTelemetry,
  quoteChecklistItemId,
  recoverOptionalMcpOperation,
  requireCapability,
  safeDateTimeMillis,
  stableCommandId,
  TASK_WAKE_EVENTS,
  threadManagementFailure,
  WAIT_DELIVERED_RESULT_NOTE,
} from "./OrchestratorOperationRecovery.ts";
import * as OrchestratorContextService from "./OrchestratorContextService.ts";
import {
  advancingReview,
  type DelegatedTaskBrief,
  capTaskStatusForInline,
  compactTaskStatusSummary,
  normalizeDelegatedOwnerRole,
  reviewContentFingerprint,
} from "./OrchestratorContextService.ts";
import * as OrchestratorRoutingService from "./OrchestratorRoutingService.ts";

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

export type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

// Retry accounting also accepts historical, content-only fingerprints. A grant requires
// two checkout-bound observations from the same environment and comparison commit.
export type CheckReviewRetry = (
  itemId: string | undefined,
  fingerprint?: string,
) => Effect.Effect<void, OrchestratorMcpFailure>;

export function taskStatusForRun(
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

export function isTerminalTaskStatus(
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
export function directChildTaskIds(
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

export function directAppOwnedChildTasks(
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

export const emptySubagentResultRecords: Omit<
  ProjectionRecords<"messages" | "turnItems">,
  "thread"
> = {
  messages: [],
  turnItems: [],
};

export function pageIncludesTerminalTaskResult(input: {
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

export function latestTerminalResultRun(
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

export interface TelemetrySummary {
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

export function runTelemetry(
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

export function aggregateTelemetry(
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

export type LocalTaskStatusChildControls = Pick<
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
>;

export interface LocalTaskProgress {
  readonly childRun: OrchestrationV2Run | undefined;
  readonly followupRuns: ReadonlyArray<OrchestrationV2Run> | undefined;
  readonly taskResultRun: OrchestrationV2Run | undefined;
  readonly taskWorkState: OrchestratorMcpDelegateTaskResult["workState"];
  readonly activeOrQueuedRecoveryRun: OrchestrationV2Run | undefined;
  readonly needsResultPending: boolean;
}

export interface LocalTaskStatusState {
  readonly childRun: OrchestrationV2Run | undefined;
  readonly followupRuns: ReadonlyArray<OrchestrationV2Run> | undefined;
  readonly taskResultRun: OrchestrationV2Run | undefined;
  readonly terminalRun: OrchestrationV2Run | undefined;
  readonly executionRun: OrchestrationV2Run | undefined;
  readonly modelSelection: {
    readonly instanceId: OrchestrationV2Subagent["providerInstanceId"];
    readonly model: OrchestrationV2Subagent["model"];
    readonly options?: OrchestrationV2Run["modelSelection"]["options"];
  };
  readonly status: OrchestratorMcpDelegateTaskResult["status"];
  readonly workState: OrchestratorMcpDelegateTaskResult["workState"];
  readonly terminalStatus: OrchestratorMcpDelegateTaskResult["status"] | null;
  readonly derivedResultRunId: RunId | undefined;
  readonly resultTransfer: OrchestrationV2ThreadProjection["contextTransfers"][number] | null;
  readonly latestTerminalResultTransfer:
    | OrchestrationV2ThreadProjection["contextTransfers"][number]
    | null;
}

export function deriveLocalTaskProgress(
  task: OrchestrationV2Subagent,
  childControls: Pick<
    OrchestrationV2ThreadProjection,
    | "thread"
    | "runs"
    | "messages"
    | "contextTransfers"
    | "subagents"
    | "providerThreads"
    | "runtimeRequests"
  >,
): LocalTaskProgress {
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
  const needsResultPending =
    (task.result === null || (task.status === "failed" && task.cancelledRunId === undefined)) &&
    activeOrQueuedRecoveryRun === undefined &&
    taskWorkState === "result_available";
  return {
    childRun,
    followupRuns,
    taskResultRun,
    taskWorkState,
    activeOrQueuedRecoveryRun,
    needsResultPending,
  };
}

export function deriveLocalTaskStatusState(input: {
  readonly parentThreadId: ThreadId;
  readonly task: OrchestrationV2Subagent;
  readonly childControls: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "contextTransfers"
  >;
  readonly progress: LocalTaskProgress;
  readonly resultPending: boolean;
}): LocalTaskStatusState {
  const { parentThreadId, task, childControls, progress, resultPending } = input;
  const { childRun, followupRuns, taskResultRun, taskWorkState, activeOrQueuedRecoveryRun } =
    progress;
  const heldForRestart =
    (task.result === null || (task.status === "failed" && task.cancelledRunId === undefined)) &&
    (activeOrQueuedRecoveryRun !== undefined ||
      (taskWorkState === "result_available" && resultPending));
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
  const resultTransfers = childControls.contextTransfers.filter(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId,
  );
  const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
    !canExposeTaskRunResult(run)
      ? null
      : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
        (run.id === childRun?.id
          ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
          : undefined) ??
        null);
  const resultTransfer = taskResultTransfer(parentThreadId, childControls, task) ?? null;
  const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
  const derivedResultRunId =
    resultTransfer?.sourcePoint.runId ?? (task.result === null ? taskResultRun?.id : childRun?.id);
  const latestTerminalResultTransfer = resultTransferForRun(terminalRun);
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
  return {
    childRun,
    followupRuns,
    taskResultRun,
    terminalRun,
    executionRun,
    modelSelection,
    status,
    workState,
    terminalStatus,
    derivedResultRunId,
    resultTransfer,
    latestTerminalResultTransfer,
  };
}

export function buildLocalTaskStatusResult(input: {
  readonly environmentId: EnvironmentId | null;
  readonly task: OrchestrationV2Subagent & { readonly childThreadId: ThreadId };
  readonly childControls: LocalTaskStatusChildControls;
  readonly state: LocalTaskStatusState;
  readonly alreadyDelivered: boolean;
  readonly derivedResult: string | null;
  readonly latestTerminalSummary: string | null;
  readonly taskContext: TeamDelegatedTaskContext | undefined;
  readonly receipt: CompletionReceiptSummary | undefined;
  readonly receiptError: string | undefined;
  readonly nowMs: number;
}): {
  readonly result: OrchestratorMcpDelegateTaskResult;
  readonly summaryRunId: RunId | null;
} {
  const {
    environmentId,
    task,
    childControls,
    state,
    alreadyDelivered,
    derivedResult,
    latestTerminalSummary,
    taskContext,
    receipt,
    receiptError,
    nowMs,
  } = input;
  const {
    childRun,
    followupRuns,
    taskResultRun,
    terminalRun,
    executionRun,
    modelSelection,
    status,
    workState,
    terminalStatus,
    derivedResultRunId,
    resultTransfer,
    latestTerminalResultTransfer,
  } = state;
  const resultContextTransferId = resultTransfer?.id ?? null;
  const latestTerminalResultContextTransferId = latestTerminalResultTransfer?.id ?? null;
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
      { environmentId, threadId: task.childThreadId },
      childControls.thread.title,
    ),
    childRunId: childRun?.id ?? null,
    childNodeId: task.id,
    status,
    workState,
    hasPendingChildRuns: hasPendingChildRuns(childControls, childRun),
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
  return { result: response, summaryRunId: derivedResultRunId ?? null };
}

export function capFullTranscriptTaskStatusResult(
  result: OrchestratorMcpDelegateTaskResult,
  summaryRunId: RunId | null,
  capBytes: number,
): OrchestratorMcpDelegateTaskResult | undefined {
  return capTaskStatusForInline(
    {
      ...result,
      latestTerminalSummary:
        result.latestTerminalSummary === result.summary ? null : result.latestTerminalSummary,
    },
    capBytes,
    summaryRunId,
  );
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const context = yield* OrchestratorContextService.OrchestratorContextService;
  const routing = yield* OrchestratorRoutingService.OrchestratorRoutingService;
  const telemetry = yield* makeOrchestratorTelemetry;
  const { recordMcpToolTelemetry } = telemetry;
  const {
    layerFileSystem,
    layerPath,
    layerSimMemory,
    provideSimSelectionStorage,
    readDelegatedTaskBrief,
    historicalTaskIdentity,
    resolveTeamScopeResult,
    resolveTeamScopeOption,
    resolveDelegationTeamScope,
    loadDelegatedTaskContext,
    readDelegatedTaskContextUnlocked,
    loadDelegationBudgetContexts,
    readDelegationChecklist,
    receiptFingerprint,
  } = context;
  const { maxWaitTimeoutMs, usageLimitBreaker, loadProviders } = routing;
  const { loadThreadRecords, loadCallerRecords, loadTasks, requestKey } = createCallerAccessHelpers(
    {
      threadManagement,
      projects,
      random,
    },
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
      .pipe(
        recoverOptionalMcpOperation({
          operation: "check_owned_checklist_item.read_task_context",
          category: "team_context",
          remediation:
            "Inspect team delegated task context storage before reconciling checklist ownership.",
        }),
      );
    const normalizedOwnerRole = context?.ownerRole?.trim().toLowerCase();
    if (isReviewRoundRole(context?.ownerRole) || normalizedOwnerRole === "audit") {
      return undefined;
    }
    const checklistItemId = context?.checklistItemId;
    if (checklistItemId === undefined) return undefined;
    const checklist = yield* store.value.provide(readTeamChecklist(store.value.scope)).pipe(
      recoverOptionalMcpOperation({
        operation: "check_owned_checklist_item.read_checklist",
        category: "team_checklist",
        remediation: "Inspect team checklist persistence before settling owned checklist status.",
      }),
    );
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
    const childThread = yield* threadManagement.getThreadShell(receipt.childThreadId).pipe(
      recoverOptionalMcpOperation({
        operation: "record_delegated_receipt_sim_outcome.read_child_shell",
        category: "thread_read",
        remediation:
          "Check thread store health; SIM receipt attribution proceeded without child thread metadata.",
      }),
    );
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
      .pipe(
        recoverOptionalMcpOperation({
          operation: "mark_owned_checklist_failed.mutate_checklist",
          category: "team_checklist",
          remediation:
            "Re-read the team checklist and mark the failed item manually if persistence failed.",
        }),
      );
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
      (yield* threadManagement.getThreadShell(run.threadId).pipe(
        recoverOptionalMcpOperation({
          operation: "mark_owned_checklist_failed.read_child_shell",
          category: "thread_read",
          remediation:
            "Check thread projection health; SIM checklist failure attribution was skipped.",
        }),
      ));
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
          .pipe(
            recoverOptionalMcpOperation({
              operation: "settle_projected_task.read_full_child_records",
              category: "thread_read",
              remediation:
                "Verify thread projection storage; task settlement fell back to summary fields.",
            }),
          );
        if (fullChild !== undefined) {
          loadedChild = fullChild;
          loadedFullChildControls = fullChild;
        }
      } else {
        const childWithThread = yield* threadManagement
          .getThreadRecords(task.childThreadId, ["runs", "contextTransfers"])
          .pipe(
            recoverOptionalMcpOperation({
              operation: "settle_projected_task.read_child_runs",
              category: "thread_read",
              remediation:
                "Verify thread projection storage; task settlement proceeded without child run transfers.",
            }),
          );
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
                recoverOptionalMcpOperation({
                  operation: "finalize_terminal_receipt.read_project_root",
                  category: "project_read",
                  remediation: "Verify project store availability for receipt root resolution.",
                }),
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
            recoverOptionalMcpOperation({
              operation: "finalize_terminal_receipt.read_checklist_verify_cmd",
              category: "team_checklist",
              remediation:
                "Verify team scratchpad readability; receipt finalized without checklist verifyCmd lookup.",
            }),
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
        .pipe(
          recoverOptionalMcpOperation({
            operation: "derive_completed_child_summary.read_child_controls",
            category: "thread_read",
            remediation:
              "Verify thread projection storage; caller can inspect child thread directly via thread_read.",
          }),
        ));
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
                        recoverOptionalMcpOperation({
                          operation: "checklist_delegation_budget.read_handoff_context",
                          category: "team_context",
                          remediation:
                            "Verify team task context storage; handoff checklist inheritance fell back to subagent projection.",
                        }),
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

  const waitDeliveredTaskRunByTaskId = new Map<NodeId, RunId | null>();
  // Capability listings are per project: settings overrides and role assignments differ
  // between projects, so each caller project gets its own cache entry.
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
    const localProgress = deriveLocalTaskProgress(task, childControls);
    const { childRun, followupRuns, taskResultRun } = localProgress;
    const resultPending =
      localProgress.needsResultPending &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(Effect.mapError(threadManagementFailure)));
    const localState = deriveLocalTaskStatusState({
      parentThreadId: scope.thread.threadId,
      task,
      childControls,
      progress: localProgress,
      resultPending,
    });
    const { terminalRun, status, derivedResultRunId } = localState;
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
    const latestTerminalSummary =
      alreadyDelivered || !canExposeTaskRunResult(terminalRun)
        ? null
        : derivedResult !== null && terminalRun.id === derivedResultRunId
          ? derivedResult
          : resultText(terminalRun);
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
    const built = buildLocalTaskStatusResult({
      environmentId: scope.environmentId,
      task: { ...task, childThreadId: task.childThreadId },
      childControls,
      state: localState,
      alreadyDelivered,
      derivedResult,
      latestTerminalSummary,
      taskContext,
      receipt,
      receiptError,
      nowMs,
    });
    return { task, result: built.result, summaryRunId: built.summaryRunId };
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

  const domainEvents = threadManagement.streamDomainEvents;
  if (Stream.isStream(domainEvents)) {
    yield* domainEvents.pipe(
      Stream.runForEach((event) => {
        if (event.type === "run.created" || event.type === "run.updated") {
          routing.recordRunSelection(event.payload.id, event.payload.modelSelection);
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
            const cachedSelection = routing.getRecentRunSelection(runId);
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

  return {
    completionReceiptCacheByTaskId,
    pruneStaleReviewRetryState,
    checkOwnedChecklistItemBeforeSettle,
    recordDelegatedReviewSimOutcome,
    recordDelegatedReceiptSimOutcome,
    markOwnedChecklistItemFailedAfterSettle,
    settleProjectedTask,
    releaseChildThreadReservations,
    finalizeTerminalTaskReceipt,
    deriveCompletedChildAssistantSummary,
    resolveDelegationBudgetItemId,
    checklistBudgetUsage,
    checklistCapSlotUsage,
    enforceChecklistDelegationBudget,
    withReviewRetryAdmissionGuard,
    acknowledgeTaskStatus,
    deliverTask,
    prepareTaskResult,
    readTask,
    deliverDelegatedTask,
    awaitTask,
    readRemoteTask,
    waitForTask,
    decideChecklistCapExtension: Effect.fn("OrchestratorMcpService.decideChecklistCapExtension")(
      function* (input: Parameters<typeof decideChecklistCapExtension>[0]) {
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
      function* (scope: McpInvocationScope, input: ChecklistCapExtensionInput) {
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
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (
      callerScope: McpInvocationScope,
      taskId: NodeId,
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
        includeFullTranscript && inlineCapBytes !== undefined
          ? Effect.suspend(() => {
              const capped = capFullTranscriptTaskStatusResult(
                result,
                summaryRunId,
                inlineCapBytes,
              );
              if (capped === undefined) {
                return failure(
                  "orchestration_error",
                  "Task metadata exceeds the inline response budget.",
                );
              }
              return isDelegateTaskResult(capped)
                ? Effect.succeed(capped)
                : failure(
                    "orchestration_error",
                    "Unable to prepare a valid delegated task result.",
                  );
            })
          : prepareTaskResult(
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
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (
      callerScope: McpInvocationScope,
      input: OrchestratorMcpTaskCancelInput,
    ): Effect.fn.Return<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure> {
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
  };
});

export type OrchestratorTaskServiceShape = Effect.Success<typeof make>;

export class OrchestratorTaskService extends Context.Service<
  OrchestratorTaskService,
  OrchestratorTaskServiceShape
>()("ec/mcp/OrchestratorTaskService") {}

export const layer: Layer.Layer<
  OrchestratorTaskService,
  never,
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | GitVcsDriver.GitVcsDriver
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
  | OrchestratorContextService.OrchestratorContextService
  | OrchestratorRoutingService.OrchestratorRoutingService
> = Layer.effect(OrchestratorTaskService, make);
