import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2Run,
  ThreadId,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  delegatedTaskTerminalStatus,
  readTeamDelegatedTaskContext,
  releaseTeamReservationsByOwner,
  settleTeamDelegatedTask,
  withTeamDelegatedTaskRegistration,
  type TeamScratchpadScope,
} from "./teamScratchpadStore.ts";

export function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

export function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

export const settleProjectedTeamDelegatedTask = Effect.fn(
  "TeamTaskLifecycle.settleProjectedTeamDelegatedTask",
)(function* <E = never, R = never>(
  scope: TeamScratchpadScope,
  task: OrchestrationV2Subagent,
  loadChild:
    | Effect.Effect<Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">, E, R>
    | undefined,
  fallbackSummary?: string | null,
) {
  const terminalStatus = delegatedTaskTerminalStatus(task.status);
  if (task.origin !== "app_owned" || terminalStatus === undefined) return;
  if (task.childThreadId !== null) {
    yield* releaseTeamReservationsByOwner(scope, task.childThreadId).pipe(
      Effect.catchCause(() => Effect.void),
    );
  }
  const context = yield* withTeamDelegatedTaskRegistration(
    scope,
    readTeamDelegatedTaskContext(scope, task.id),
  );
  if (context?.checklistItemId === undefined && context?.recordToScratchpad === undefined) return;
  const child = loadChild === undefined ? undefined : yield* loadChild;
  // Completion commits the task and its result transfer at the same timestamp.
  const transfer = child?.contextTransfers.findLast(
    (candidate) =>
      candidate.type === "subagent_result" &&
      candidate.targetThreadId === task.threadId &&
      task.completedAt != null &&
      DateTime.toEpochMillis(candidate.createdAt) === DateTime.toEpochMillis(task.completedAt),
  );
  const matchingRun = child?.runs.findLast(
    (run) => run.delegatedTaskId === task.id && run.status === terminalStatus,
  );
  const terminalRunId =
    transfer?.sourcePoint.runId ??
    task.cancelledRunId ??
    matchingRun?.id ??
    (child === undefined
      ? undefined
      : (taskResultTransfer(task.threadId, child, task)?.sourcePoint.runId ??
        delegatedTaskRun(child, task)?.id));
  yield* settleTeamDelegatedTask(scope, {
    taskId: task.id,
    terminalRunId,
    terminalStatus,
    verbatimSummary: task.result ?? fallbackSummary,
  });
});
