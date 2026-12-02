import type {
  CompletionReceiptSummary,
  NodeId,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  delegatedRoleEvidence,
  isIndependentReviewerRole,
  isReadOnlyDelegatedRole,
  isReviewRoundRole,
} from "../mcp/delegatedTaskModes.ts";
import { parseReviewVerdict } from "../mcp/reviewDelegationRetryCap.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  listTeamCompletionReceiptRecords,
  readTeamDelegatedTaskBudgetHistory,
  type TeamScratchpadChecklistItem,
  type TeamScratchpadScope,
} from "../teamScratchpadStore.ts";
import type { SimMemoryService, SimRunEvidence, SimRunRef } from "./SimMemoryService.ts";

export const recordSimRunOutcomeBestEffort = Effect.fn("SimMemory.recordRunOutcomeBestEffort")(
  function* (
    simMemory: Option.Option<SimMemoryService["Service"]>,
    run: SimRunRef,
    evidence: SimRunEvidence,
  ) {
    if (Option.isNone(simMemory)) return;
    yield* Effect.suspend(() => simMemory.value.recordRunOutcome(run, evidence)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Unable to record SIM run outcome", {
          cause,
          source: evidence.source,
          threadId: run.threadId,
          runId: run.runId,
        }),
      ),
    );
  },
);

export function simRunRef(run: OrchestrationV2Run | undefined): SimRunRef | undefined {
  if (!run?.modelSelection?.model) return undefined;
  return {
    threadId: run.threadId,
    runId: run.id,
    model: run.modelSelection.model,
    providerInstanceId: run.providerInstanceId,
  };
}

export function isNonImplementationRole(
  role: string | null | undefined,
  prompt?: string | null,
  title?: string | null,
) {
  return (
    role?.trim().toLowerCase() === "audit" ||
    isReviewRoundRole(role, prompt, title) ||
    isIndependentReviewerRole(role, prompt, title) ||
    isReadOnlyDelegatedRole(role, prompt, title)
  );
}

type DelegatedTaskThread = Pick<
  OrchestrationV2ThreadShell,
  "creationSource" | "lineage" | "forkedFrom"
>;

export function effectiveDelegatedTaskId(
  run: Pick<OrchestrationV2Run, "delegatedTaskId"> | undefined,
  thread: DelegatedTaskThread | undefined,
) {
  if (run === undefined) return undefined;
  return (
    run.delegatedTaskId ??
    (thread?.creationSource === "mcp" &&
    thread.lineage.relationshipToParent === "subagent" &&
    thread.forkedFrom?.type === "node"
      ? thread.forkedFrom.nodeId
      : undefined)
  );
}

export function delegatedReceiptSimEvidence(
  task: Pick<OrchestrationV2Subagent, "id" | "assignedRole" | "prompt" | "title">,
  receipt: Pick<CompletionReceiptSummary, "id" | "status" | "childThreadId" | "completedAt">,
  terminalRun: OrchestrationV2Run | undefined,
  childThread: DelegatedTaskThread | undefined,
  ownerRole?: string,
) {
  const { role, prompt, title } = delegatedRoleEvidence(task);
  const run = simRunRef(terminalRun);
  if (
    run === undefined ||
    receipt.status === "partial" ||
    run.threadId !== receipt.childThreadId ||
    effectiveDelegatedTaskId(terminalRun, childThread) !== task.id ||
    isNonImplementationRole(task.assignedRole ?? ownerRole ?? role, prompt, title)
  )
    return undefined;
  return {
    run,
    evidence: {
      source: "receipt",
      key: `receipt:${receipt.id}:${run.runId}`,
      result: receipt.status === "passed" ? "pass" : "fail",
      summary: `Delegated completion receipt ${receipt.status}`,
      at: receipt.completedAt,
    } satisfies SimRunEvidence,
  };
}

export function delegatedReviewSimEvidence(input: {
  readonly taskId: NodeId;
  readonly terminalRunId: RunId | undefined;
  readonly summary: string | null | undefined;
  readonly receiptFailed: boolean;
  readonly at: string;
}): SimRunEvidence | undefined {
  const summary = input.summary?.trim();
  if (!summary) return undefined;
  const verdict = parseReviewVerdict(summary);
  if (verdict === "unknown") return undefined;
  return {
    source: "review",
    key: `review:${input.taskId}:${input.terminalRunId ?? "none"}`,
    result: input.receiptFailed ? "fail" : verdict,
    summary,
    at: input.at,
  };
}

type Threads = ThreadManagementService["Service"];

export const resolveThreadSimRun = Effect.fn("SimMemory.resolveThreadSimRun")(
  function* (threads: Threads, threadId: ThreadId, preferredRunId?: RunId | null) {
    const { runs, thread } = yield* threads.getThreadRecords(
      threadId,
      ["runs"],
      preferredRunId == null ? undefined : { runIds: [preferredRunId] },
    );
    const run = runs.findLast(
      (candidate) =>
        candidate.threadId === threadId &&
        Boolean(candidate.modelSelection?.model) &&
        (preferredRunId == null || candidate.id === preferredRunId),
    );
    if (run === undefined || thread.delegatedFrom != null) return undefined;
    if (thread.lineage.relationshipToParent === "subagent") {
      const parentId = thread.lineage.parentThreadId;
      if (parentId === null) return undefined;
      const { subagents } = yield* threads.getThreadRecords(parentId, ["subagents"], {
        subagentChildThreadIds: [threadId],
      });
      const taskId = effectiveDelegatedTaskId(run, thread);
      const task = subagents.find(
        (entry) => entry.origin === "app_owned" && taskId !== undefined && entry.id === taskId,
      );
      if (task === undefined) return undefined;
      const { role, prompt, title } = delegatedRoleEvidence(task, thread.title);
      if (isNonImplementationRole(role, prompt, title)) return undefined;
    }
    return simRunRef(run);
  },
  Effect.catchCause(() => Effect.undefined),
);

export const hasDelegatedChecklistItemLineage = Effect.fn(
  "SimMemory.hasDelegatedChecklistItemLineage",
)(
  function* (scope: TeamScratchpadScope, item: TeamScratchpadChecklistItem) {
    const owner = item.owner?.trim().toLowerCase();
    // Claims store opaque delegation command tokens, not caller thread IDs.
    if ((owner && owner !== "orchestrator") || item.claim !== undefined) return true;
    const history = yield* readTeamDelegatedTaskBudgetHistory(scope);
    if (history.some((entry) => entry.checklistItemId === item.id)) return true;
    const receipts = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
    return receipts.some(({ receipt }) => receipt.checklistItemId === item.id);
  },
  Effect.catchCause(() => Effect.succeed(true)),
);

export function selectLineageSimRun(runs: ReadonlyArray<SimRunRef>, preferLatest: boolean) {
  const first = runs[0];
  if (first === undefined || preferLatest) return first;
  return runs.every((run) => run.threadId === first.threadId && run.runId === first.runId)
    ? first
    : undefined;
}

export const resolveImplementationSimRunForLineage = Effect.fn(
  "SimMemory.resolveImplementationSimRunForLineage",
)(
  function* (input: {
    readonly threads: Threads;
    readonly teamScope: TeamScratchpadScope;
    readonly handoffTaskIds?: ReadonlyArray<NodeId> | undefined;
    readonly checklistItemId?: string | undefined;
    readonly excludeTaskId?: NodeId | undefined;
    readonly excludeChildThreadId?: ThreadId | null | undefined;
    readonly preferLatest?: boolean | undefined;
    readonly requestedBy?: number | undefined;
  }) {
    const explicit = input.handoffTaskIds ?? [];
    if (explicit.length === 0 && input.checklistItemId === undefined) return undefined;

    const history = yield* readTeamDelegatedTaskBudgetHistory(input.teamScope);
    const receipts = yield* listTeamCompletionReceiptRecords(input.teamScope, { strict: true });
    const resolve = Effect.fn("SimMemory.resolveLineageCandidate")(function* (candidate: {
      readonly taskId: NodeId;
      readonly childThreadId: ThreadId | null;
      readonly ownerRole?: string | undefined;
    }) {
      const { taskId, childThreadId } = candidate;
      if (
        taskId === input.excludeTaskId ||
        childThreadId === null ||
        childThreadId === input.excludeChildThreadId ||
        isNonImplementationRole(candidate.ownerRole)
      )
        return undefined;
      const { runs, thread } = yield* input.threads.getThreadRecords(childThreadId, ["runs"]);
      const receiptRecord = receipts.find(
        ({ receipt }) => receipt.taskId === taskId && receipt.childThreadId === childThreadId,
      );
      const run = runs.findLast(
        (entry) =>
          effectiveDelegatedTaskId(entry, thread) === taskId &&
          entry.modelSelection?.model &&
          (input.requestedBy === undefined ||
            DateTime.toEpochMillis(entry.requestedAt) <= input.requestedBy) &&
          (receiptRecord?.terminalKey === undefined ||
            receiptRecord.terminalKey === `${taskId}:${entry.id}:${entry.status}`),
      );
      if (run === undefined) return undefined;
      const ref = yield* resolveThreadSimRun(input.threads, childThreadId, run.id);
      return ref === undefined
        ? undefined
        : { ref, requestedAt: input.preferLatest ? DateTime.toEpochMillis(run.requestedAt) : 0 };
    });

    const resolveTier = Effect.fn("SimMemory.resolveLineageTier")(function* (
      candidates: ReadonlyArray<Parameters<typeof resolve>[0]>,
    ) {
      const resolved = [];
      const seen = new Set<NodeId>();
      for (const candidate of candidates) {
        if (seen.has(candidate.taskId)) continue;
        seen.add(candidate.taskId);
        const run = yield* resolve(candidate);
        if (run !== undefined) resolved.push(run);
      }
      return resolved.sort((a, b) => b.requestedAt - a.requestedAt).map(({ ref }) => ref);
    });

    if (explicit.length > 0) {
      const refs = yield* resolveTier(history.filter((entry) => explicit.includes(entry.taskId)));
      return selectLineageSimRun(refs, false);
    }

    const receiptCandidates = receipts
      .map(({ receipt }) => receipt)
      .filter((receipt) => receipt.checklistItemId === input.checklistItemId);
    const historyCandidates = history.filter(
      (entry) => entry.checklistItemId === input.checklistItemId,
    );
    if (input.preferLatest === true) {
      return (yield* resolveTier([...receiptCandidates, ...historyCandidates]))[0];
    }
    const receiptRefs = yield* resolveTier(receiptCandidates);
    if (receiptRefs.length > 0) return selectLineageSimRun(receiptRefs, false);
    return selectLineageSimRun(yield* resolveTier(historyCandidates), false);
  },
  Effect.catchCause(() => Effect.undefined),
);
