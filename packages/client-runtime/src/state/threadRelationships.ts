import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

import type { ThreadStructure } from "./models.ts";
import {
  addSubagentStatusCounts,
  EMPTY_SUBAGENT_STATUS_COUNTS,
  summarizeSubagentStatuses,
  type SubagentStatusCounts,
} from "./subagentRuntime.ts";

export type ThreadRelationshipKind = "parent" | "fork" | "subagent" | "transfer";

export interface ThreadRelationshipNode {
  readonly threadId: ThreadId;
  readonly thread: OrchestrationV2ThreadShell | null;
  readonly missing: boolean;
}

export interface ThreadRelationshipEdge {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly kind: ThreadRelationshipKind;
  readonly status: string | null;
}

export interface ThreadRelationshipGraph {
  readonly nodes: ReadonlyMap<ThreadId, ThreadRelationshipNode>;
  readonly edges: ReadonlyArray<ThreadRelationshipEdge>;
}

export interface ThreadRelationshipWalkRow {
  readonly threadId: ThreadId;
  readonly fromThreadId: ThreadId;
  readonly depth: number;
  readonly edge: ThreadRelationshipEdge;
}

export function resolveMergeBackTargetThreadId(
  projection: Pick<ThreadStructure, "thread"> | null,
): ThreadId | null {
  if (projection?.thread.lineage.relationshipToParent !== "fork") return null;
  return projection.thread.forkedFrom?.type === "run"
    ? projection.thread.forkedFrom.threadId
    : projection.thread.lineage.parentThreadId;
}

function edgeKey(edge: ThreadRelationshipEdge): string {
  return `${edge.sourceThreadId}\u001f${edge.targetThreadId}\u001f${edge.kind}`;
}

export function deriveThreadRelationshipGraph(input: {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projection: ThreadStructure | null;
}): ThreadRelationshipGraph {
  const threadsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const thread of input.threads) {
    // Callers order shells from most to least authoritative. In particular,
    // live shells precede archived snapshots, which may still contain a stale
    // copy during archive refresh.
    if (!threadsById.has(thread.id)) {
      threadsById.set(thread.id, thread);
    }
  }
  const threads = [...threadsById.values()];
  const nodes = new Map<ThreadId, ThreadRelationshipNode>(
    threads.map((thread) => [thread.id, { threadId: thread.id, thread, missing: false }]),
  );
  const edgesByKey = new Map<string, ThreadRelationshipEdge>();
  const ensureNode = (threadId: ThreadId) => {
    if (!nodes.has(threadId)) {
      nodes.set(threadId, { threadId, thread: null, missing: true });
    }
  };
  const addEdge = (edge: ThreadRelationshipEdge) => {
    ensureNode(edge.sourceThreadId);
    ensureNode(edge.targetThreadId);
    edgesByKey.set(
      edgeKey(edge),
      edge.kind === "subagent" && edge.status === "rolled_back"
        ? { ...edge, status: "interrupted" }
        : edge,
    );
  };

  const selectedThread = input.projection?.thread;
  const lineageThreads =
    selectedThread !== undefined && !threadsById.has(selectedThread.id)
      ? [...threads, { ...selectedThread, activityRunStatus: null, status: null }]
      : threads;
  for (const thread of lineageThreads) {
    const parentThreadId =
      thread.forkedFrom?.type === "run"
        ? thread.forkedFrom.threadId
        : thread.lineage.parentThreadId;
    if (parentThreadId === null) continue;
    addEdge({
      sourceThreadId: parentThreadId,
      targetThreadId: thread.id,
      kind: thread.lineage.relationshipToParent === "subagent" ? "subagent" : "fork",
      status: thread.activityRunStatus ?? thread.status,
    });
  }

  if (input.projection !== null) {
    const ownerThreadId = input.projection.thread.id;
    for (const subagent of input.projection.subagents) {
      if (subagent.childThreadId === null) continue;
      const child = threadsById.get(subagent.childThreadId);
      addEdge({
        sourceThreadId: ownerThreadId,
        targetThreadId: subagent.childThreadId,
        kind: "subagent",
        status:
          child?.activityRunStatus ??
          (child?.latestRunId != null && !isOrchestrationV2WorkActive(subagent.status)
            ? child.status
            : subagent.status),
      });
    }
    for (const transfer of input.projection.contextTransfers) {
      if (transfer.sourceThreadId === transfer.targetThreadId) continue;
      addEdge({
        sourceThreadId: transfer.sourceThreadId,
        targetThreadId: transfer.targetThreadId,
        kind: "transfer",
        status: transfer.status,
      });
    }
  }

  return { nodes, edges: [...edgesByKey.values()] };
}

export function immediateThreadRelationships(
  graph: ThreadRelationshipGraph,
  threadId: ThreadId,
): ReadonlyArray<ThreadRelationshipWalkRow> {
  const visited = new Set<ThreadId>();
  const rows: ThreadRelationshipWalkRow[] = [];

  for (const edge of graph.edges) {
    const relatedId =
      edge.sourceThreadId === threadId
        ? edge.targetThreadId
        : edge.targetThreadId === threadId
          ? edge.sourceThreadId
          : null;
    if (relatedId === null || visited.has(relatedId)) continue;
    visited.add(relatedId);
    rows.push({ threadId: relatedId, fromThreadId: threadId, depth: 1, edge });
  }

  return rows;
}

export function isParentThreadRelationship(
  edge: ThreadRelationshipEdge,
  currentThreadId: ThreadId,
): boolean {
  return edge.kind !== "transfer" && edge.targetThreadId === currentThreadId;
}

export function threadRelationshipRowStatus(
  graph: ThreadRelationshipGraph,
  row: Pick<ThreadRelationshipWalkRow, "threadId" | "edge">,
): string | null {
  if (row.edge.kind === "transfer" || row.threadId === row.edge.targetThreadId) {
    return row.edge.status;
  }
  const thread = graph.nodes.get(row.threadId)?.thread;
  return thread?.activityRunStatus ?? thread?.status ?? null;
}

function threadCreatedAtMillis(node: ThreadRelationshipNode | undefined): number | null {
  const createdAt: unknown = node?.thread?.createdAt;
  if (!DateTime.isDateTime(createdAt)) return null;
  const millis = DateTime.toEpochMillis(createdAt);
  return Number.isFinite(millis) ? millis : null;
}

/**
 * Web pins the parent and distinct merge-back target before newest-created-first ordering.
 * Mobile does not share this exception; do not reuse it as the canonical relationship order.
 */
export function orderWebThreadLineageRows(input: {
  readonly graph: ThreadRelationshipGraph;
  readonly rows: ReadonlyArray<ThreadRelationshipWalkRow>;
  readonly currentThreadId: ThreadId;
  readonly mergeTargetThreadId: ThreadId | null;
}): ReadonlyArray<ThreadRelationshipWalkRow> {
  const pinRank = (row: ThreadRelationshipWalkRow): number => {
    if (isParentThreadRelationship(row.edge, input.currentThreadId)) return 0;
    if (row.threadId === input.mergeTargetThreadId) return 1;
    return 2;
  };

  return [...input.rows].sort((left, right) => {
    const rankDelta = pinRank(left) - pinRank(right);
    if (rankDelta !== 0) return rankDelta;
    const leftCreatedAt = threadCreatedAtMillis(input.graph.nodes.get(left.threadId));
    const rightCreatedAt = threadCreatedAtMillis(input.graph.nodes.get(right.threadId));
    if (leftCreatedAt !== rightCreatedAt) {
      if (leftCreatedAt === null) return 1;
      if (rightCreatedAt === null) return -1;
      return rightCreatedAt - leftCreatedAt;
    }
    return left.threadId < right.threadId ? -1 : left.threadId > right.threadId ? 1 : 0;
  });
}

export const DEFAULT_MAX_SUBAGENT_DEPTH = 8;

export interface NestedSubagentNode {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId;
  readonly depth: number;
  readonly edge: ThreadRelationshipEdge;
  readonly status: string | null;
  readonly children: ReadonlyArray<NestedSubagentNode>;
  readonly descendantCounts: SubagentStatusCounts;
  readonly subtreeCounts: SubagentStatusCounts;
}

function compareNestedEdges(
  graph: ThreadRelationshipGraph,
  left: ThreadRelationshipEdge,
  right: ThreadRelationshipEdge,
): number {
  const leftCreatedAt = threadCreatedAtMillis(graph.nodes.get(left.targetThreadId));
  const rightCreatedAt = threadCreatedAtMillis(graph.nodes.get(right.targetThreadId));
  if (leftCreatedAt !== rightCreatedAt) {
    if (leftCreatedAt === null) return 1;
    if (rightCreatedAt === null) return -1;
    return rightCreatedAt - leftCreatedAt;
  }
  return left.targetThreadId < right.targetThreadId
    ? -1
    : left.targetThreadId > right.targetThreadId
      ? 1
      : 0;
}

/**
 * Builds a directed subagent hierarchy rooted at `rootThreadId` using BFS so
 * every reachable subagent is claimed once at its shortest visible depth.
 * Hidden nodes are skipped along with their exclusive subtrees, cycles and
 * self-loops are ignored, and traversal stops at `maxDepth`.
 */
export function deriveNestedSubagentTree(input: {
  readonly graph: ThreadRelationshipGraph;
  readonly rootThreadId: ThreadId;
  readonly includeThread?:
    | ((threadId: ThreadId, edge: ThreadRelationshipEdge) => boolean)
    | undefined;
  readonly getStatus?:
    | ((threadId: ThreadId, edge: ThreadRelationshipEdge) => string | null)
    | undefined;
  readonly maxDepth?: number | undefined;
}): ReadonlyArray<NestedSubagentNode> {
  const maxDepth = input.maxDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
  if (maxDepth <= 0) return [];

  const outgoing = new Map<ThreadId, ThreadRelationshipEdge[]>();
  for (const edge of input.graph.edges) {
    if (edge.kind !== "subagent" || edge.sourceThreadId === edge.targetThreadId) continue;
    const list = outgoing.get(edge.sourceThreadId);
    if (list) list.push(edge);
    else outgoing.set(edge.sourceThreadId, [edge]);
  }
  for (const list of outgoing.values()) {
    list.sort((left, right) => compareNestedEdges(input.graph, left, right));
  }

  const claimed = new Set<ThreadId>([input.rootThreadId]);
  const childrenByParent = new Map<
    ThreadId,
    Array<{
      threadId: ThreadId;
      parentThreadId: ThreadId;
      depth: number;
      edge: ThreadRelationshipEdge;
    }>
  >();
  const queue: Array<{ threadId: ThreadId; depth: number }> = [
    { threadId: input.rootThreadId, depth: 0 },
  ];

  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index]!;
    if (current.depth >= maxDepth) continue;
    const edges = outgoing.get(current.threadId);
    if (!edges) continue;
    for (const edge of edges) {
      const targetId = edge.targetThreadId;
      if (claimed.has(targetId)) continue;
      if (input.includeThread && !input.includeThread(targetId, edge)) continue;
      claimed.add(targetId);
      const entry = {
        threadId: targetId,
        parentThreadId: current.threadId,
        depth: current.depth + 1,
        edge,
      };
      const siblings = childrenByParent.get(current.threadId);
      if (siblings) siblings.push(entry);
      else childrenByParent.set(current.threadId, [entry]);
      queue.push({ threadId: targetId, depth: entry.depth });
    }
  }

  const build = (entry: {
    threadId: ThreadId;
    parentThreadId: ThreadId;
    depth: number;
    edge: ThreadRelationshipEdge;
  }): NestedSubagentNode => {
    const rawChildren = childrenByParent.get(entry.threadId) ?? [];
    const children = rawChildren.map(build);
    const descendantCounts = sumNestedSubagentCounts(children);
    const status = input.getStatus
      ? input.getStatus(entry.threadId, entry.edge)
      : threadRelationshipRowStatus(input.graph, { threadId: entry.threadId, edge: entry.edge });
    const ownCounts = summarizeSubagentStatuses([status]);
    return {
      threadId: entry.threadId,
      parentThreadId: entry.parentThreadId,
      depth: entry.depth,
      edge: entry.edge,
      status,
      children,
      descendantCounts,
      subtreeCounts: addSubagentStatusCounts(ownCounts, descendantCounts),
    };
  };

  return (childrenByParent.get(input.rootThreadId) ?? []).map(build);
}

export function sumNestedSubagentCounts(
  nodes: ReadonlyArray<NestedSubagentNode>,
): SubagentStatusCounts {
  let counts = EMPTY_SUBAGENT_STATUS_COUNTS;
  for (const node of nodes) {
    counts = addSubagentStatusCounts(counts, node.subtreeCounts);
  }
  return counts;
}

export function indexNestedSubagentNodes(
  nodes: ReadonlyArray<NestedSubagentNode>,
): ReadonlyMap<ThreadId, NestedSubagentNode> {
  const index = new Map<ThreadId, NestedSubagentNode>();
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    index.set(node.threadId, node);
    for (const child of node.children) stack.push(child);
  }
  return index;
}
