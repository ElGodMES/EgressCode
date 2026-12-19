import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

import {
  deriveNestedSubagentTree,
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  indexNestedSubagentNodes,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  sumNestedSubagentCounts,
  threadRelationshipRowStatus,
} from "./threadRelationships.ts";

describe("thread relationships", () => {
  it.each([
    ["running", "completed"],
    ["completed", "running"],
  ])("keeps parent %s independent of child %s", (parentStatus, childStatus) => {
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          activityRunStatus: parentStatus,
          status: "cancelled",
          lineage: { parentThreadId: null },
        },
        {
          id: child,
          activityRunStatus: childStatus,
          lineage: { parentThreadId: parent, relationshipToParent: "fork" },
        },
      ] as never,
      projection: null,
    });
    expect(threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!)).toBe(
      parentStatus,
    );
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, parent)[0]!),
    ).toBe(childStatus);
  });

  it("does not label a missing parent with its child's running status", () => {
    const parent = ThreadId.make("missing-parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: child,
          status: "running",
          lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
        },
      ] as never,
      projection: null,
    });
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!),
    ).toBeNull();
  });

  it.each(["fork", "subagent"] as const)(
    "keeps the parent edge of an opened %s omitted from the shell",
    (relationshipToParent) => {
      const parent = ThreadId.make("parent");
      const child = ThreadId.make("omitted-child");
      const projection = {
        thread: {
          id: child,
          forkedFrom:
            relationshipToParent === "fork"
              ? { type: "run", threadId: parent, runId: "source-run" }
              : null,
          lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent },
        },
        subagents: [],
        contextTransfers: [],
      } as never;
      const graph = deriveThreadRelationshipGraph({ threads: [], projection });
      expect(immediateThreadRelationships(graph, child)).toEqual([
        expect.objectContaining({
          threadId: parent,
          edge: expect.objectContaining({
            sourceThreadId: parent,
            targetThreadId: child,
            kind: relationshipToParent,
          }),
        }),
      ]);
      expect(resolveMergeBackTargetThreadId(projection)).toBe(
        relationshipToParent === "fork" ? parent : null,
      );
    },
  );

  it("keeps an older activity run visible over a newer cancelled run", () => {
    const parent = ThreadId.make("thread-parent");
    const child = ThreadId.make("thread-child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: child,
          title: "Active child",
          activityRunStatus: "running",
          status: "cancelled",
          forkedFrom: { type: "run", threadId: parent, runId: "run-parent" },
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent",
          },
        },
      ] as never,
      projection: null,
    });

    expect(graph.edges).toEqual([
      expect.objectContaining({ targetThreadId: child, status: "running" }),
    ]);
  });

  it("keeps missing parents and cycles navigable without recursive traversal", () => {
    const root = ThreadId.make("thread-root");
    const child = ThreadId.make("thread-child");
    const missing = ThreadId.make("thread-missing");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: root,
          title: "Root",
          status: "completed",
          forkedFrom: { type: "run", threadId: child, runId: "run-cycle" },
          lineage: { rootThreadId: root, parentThreadId: child, relationshipToParent: "fork" },
        },
        {
          id: child,
          title: "Child",
          status: "completed",
          forkedFrom: { type: "run", threadId: missing, runId: "run-missing" },
          lineage: { rootThreadId: root, parentThreadId: missing, relationshipToParent: "fork" },
        },
      ] as never,
      projection: null,
    });

    expect(graph.nodes.get(missing)?.missing).toBe(true);
    expect(immediateThreadRelationships(graph, root).map(({ threadId }) => threadId)).toEqual([
      child,
    ]);
  });

  it("combines subagent and transfer edges with archived shell state", () => {
    const parent = ThreadId.make("thread-parent");
    const child = ThreadId.make("thread-child");
    const transferTarget = ThreadId.make("thread-transfer");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          title: "Parent",
          status: "completed",
          archivedAt: null,
          forkedFrom: null,
          lineage: { rootThreadId: parent, parentThreadId: null, relationshipToParent: null },
        },
        {
          id: child,
          title: "Subagent",
          status: "completed",
          archivedAt: "2026-06-24T00:00:00.000Z",
          forkedFrom: null,
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent",
          },
        },
      ] as never,
      projection: {
        thread: { id: parent },
        subagents: [{ childThreadId: child, status: "completed" }],
        contextTransfers: [
          {
            sourceThreadId: child,
            targetThreadId: transferTarget,
            status: "completed",
          },
        ],
      } as never,
    });

    expect(graph.nodes.get(child)?.thread?.archivedAt).not.toBeNull();
    expect(graph.nodes.get(transferTarget)?.missing).toBe(true);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceThreadId: parent,
          targetThreadId: child,
          kind: "subagent",
        }),
        expect.objectContaining({
          sourceThreadId: child,
          targetThreadId: transferTarget,
          kind: "transfer",
        }),
      ]),
    );
  });

  it("keeps the live shell when an archived snapshot contains the same thread id", () => {
    const parent = ThreadId.make("thread-parent");
    const staleParent = ThreadId.make("thread-stale-parent");
    const child = ThreadId.make("thread-child");
    const liveChild = {
      id: child,
      title: "Live child",
      status: "running",
      archivedAt: null,
      forkedFrom: { type: "run", threadId: parent, runId: "run-live" },
      lineage: {
        rootThreadId: parent,
        parentThreadId: parent,
        relationshipToParent: "fork",
      },
    } as const;
    const staleArchivedChild = {
      ...liveChild,
      title: "Stale archived child",
      status: "completed",
      archivedAt: "2026-06-24T00:00:00.000Z",
      forkedFrom: { type: "run", threadId: staleParent, runId: "run-stale" },
      lineage: {
        rootThreadId: staleParent,
        parentThreadId: staleParent,
        relationshipToParent: "fork",
      },
    } as const;

    const graph = deriveThreadRelationshipGraph({
      threads: [liveChild, staleArchivedChild] as never,
      projection: null,
    });

    expect(graph.nodes.get(child)?.thread).toMatchObject({
      title: "Live child",
      status: "running",
      archivedAt: null,
    });
    expect(graph.edges).toEqual([
      expect.objectContaining({
        sourceThreadId: parent,
        targetThreadId: child,
      }),
    ]);
    expect(graph.nodes.has(staleParent)).toBe(false);
  });

  it("resolves merge-back only for forks and prefers the recorded fork source", () => {
    const source = ThreadId.make("thread-source");
    const fallbackParent = ThreadId.make("thread-parent");
    const fork = ThreadId.make("thread-fork");

    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: { type: "run", threadId: source, runId: "run-source" },
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(source);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(fallbackParent);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "subagent",
          },
        },
      } as never),
    ).toBeNull();
  });
});

const current = ThreadId.make("thread-current");

function forkShell(input: {
  readonly id: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly status?: string;
}) {
  return {
    id: input.id,
    title: input.id,
    status: input.status ?? "completed",
    archivedAt: null,
    forkedFrom:
      input.parentThreadId === null
        ? null
        : { type: "run", threadId: input.parentThreadId, runId: `run-${input.id}` },
    lineage: {
      rootThreadId: input.parentThreadId ?? input.id,
      parentThreadId: input.parentThreadId,
      relationshipToParent: input.parentThreadId === null ? null : "fork",
    },
    createdAt: input.createdAt === undefined ? undefined : DateTime.makeUnsafe(input.createdAt),
    updatedAt: DateTime.makeUnsafe(input.updatedAt ?? "2026-06-20T00:00:00.000Z"),
  };
}

function orderedLineageIds(input: {
  readonly threads: ReadonlyArray<unknown>;
  readonly mergeTargetThreadId?: ThreadId | null;
  readonly projection?: unknown;
}): ReadonlyArray<ThreadId> {
  const graph = deriveThreadRelationshipGraph({
    threads: input.threads as never,
    projection: (input.projection ?? null) as never,
  });
  return orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, current),
    currentThreadId: current,
    mergeTargetThreadId: input.mergeTargetThreadId ?? null,
  }).map(({ threadId }) => threadId);
}

describe("web thread lineage ordering", () => {
  it("does not reorder when related-thread activity arrives", () => {
    const first = ThreadId.make("thread-fork-a");
    const second = ThreadId.make("thread-fork-b");
    const third = ThreadId.make("thread-fork-c");
    const before = orderedLineageIds({
      threads: [
        forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
        forkShell({ id: first, parentThreadId: current, createdAt: "2026-06-02T00:00:00.000Z" }),
        forkShell({ id: second, parentThreadId: current, createdAt: "2026-06-03T00:00:00.000Z" }),
        forkShell({ id: third, parentThreadId: current, createdAt: "2026-06-04T00:00:00.000Z" }),
      ],
    });

    const after = orderedLineageIds({
      threads: [
        forkShell({
          id: second,
          parentThreadId: current,
          createdAt: "2026-06-03T00:00:00.000Z",
          updatedAt: "2026-07-30T00:00:00.000Z",
          status: "running",
        }),
        forkShell({ id: third, parentThreadId: current, createdAt: "2026-06-04T00:00:00.000Z" }),
        forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
        forkShell({
          id: first,
          parentThreadId: current,
          createdAt: "2026-06-02T00:00:00.000Z",
          updatedAt: "2026-07-31T00:00:00.000Z",
          status: "failed",
        }),
      ],
    });

    expect(before).toEqual([third, second, first]);
    expect(after).toEqual(before);
  });

  it("pins the parent first and a distinct merge-back target second", () => {
    const parent = ThreadId.make("thread-parent");
    const mergeTarget = ThreadId.make("thread-merge-target");
    const newestFork = ThreadId.make("thread-newest-fork");

    expect(
      orderedLineageIds({
        threads: [
          forkShell({ id: parent, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
          forkShell({
            id: current,
            parentThreadId: parent,
            createdAt: "2026-06-02T00:00:00.000Z",
          }),
          forkShell({
            id: mergeTarget,
            parentThreadId: current,
            createdAt: "2026-06-03T00:00:00.000Z",
          }),
          forkShell({
            id: newestFork,
            parentThreadId: current,
            createdAt: "2026-06-09T00:00:00.000Z",
          }),
        ],
        mergeTargetThreadId: mergeTarget,
      }),
    ).toEqual([parent, mergeTarget, newestFork]);
  });

  it("sinks missing nodes and shells without a decoded createdAt", () => {
    const missingTransfer = ThreadId.make("thread-missing-transfer");
    const undated = ThreadId.make("thread-undated-fork");
    const dated = ThreadId.make("thread-dated-fork");

    expect(
      orderedLineageIds({
        threads: [
          forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
          forkShell({ id: undated, parentThreadId: current }),
          forkShell({ id: dated, parentThreadId: current, createdAt: "2026-06-02T00:00:00.000Z" }),
        ],
        projection: {
          thread: { id: current },
          subagents: [],
          contextTransfers: [
            { sourceThreadId: current, targetThreadId: missingTransfer, status: "completed" },
          ],
        },
      }),
    ).toEqual([dated, missingTransfer, undated]);
  });
});

describe("deriveNestedSubagentTree", () => {
  const subagentShell = (input: {
    readonly id: ThreadId;
    readonly parentThreadId: ThreadId | null;
    readonly status: string;
    readonly activityRunStatus?: string | null;
    readonly createdAt?: string;
    readonly relationshipToParent?: "subagent" | "fork" | null;
  }) => ({
    id: input.id,
    title: input.id,
    status: input.status,
    activityRunStatus: input.activityRunStatus ?? null,
    archivedAt: null,
    forkedFrom: null,
    createdAt: input.createdAt ? DateTime.makeUnsafe(input.createdAt) : null,
    lineage: {
      rootThreadId: input.parentThreadId ?? input.id,
      parentThreadId: input.parentThreadId,
      relationshipToParent:
        input.relationshipToParent ?? (input.parentThreadId ? "subagent" : null),
    },
  });

  it("builds a directed multi-level tree with accurate descendant and subtree counts", () => {
    const root = ThreadId.make("root");
    const childA = ThreadId.make("child-a");
    const childB = ThreadId.make("child-b");
    const grandA1 = ThreadId.make("grand-a1");
    const grandA2 = ThreadId.make("grand-a2");
    const greatA1 = ThreadId.make("great-a1");
    const forkChild = ThreadId.make("fork-child");

    const graph = deriveThreadRelationshipGraph({
      threads: [
        subagentShell({ id: root, parentThreadId: null, status: "running" }),
        subagentShell({
          id: childA,
          parentThreadId: root,
          status: "completed",
          createdAt: "2026-06-02T00:00:00.000Z",
        }),
        subagentShell({
          id: childB,
          parentThreadId: root,
          status: "cancelled",
          createdAt: "2026-06-01T00:00:00.000Z",
        }),
        subagentShell({
          id: grandA1,
          parentThreadId: childA,
          status: "running",
          createdAt: "2026-06-03T00:00:00.000Z",
        }),
        subagentShell({
          id: grandA2,
          parentThreadId: childA,
          status: "failed",
          createdAt: "2026-06-02T00:00:00.000Z",
        }),
        subagentShell({
          id: greatA1,
          parentThreadId: grandA1,
          status: "completed",
          createdAt: "2026-06-04T00:00:00.000Z",
        }),
        subagentShell({
          id: forkChild,
          parentThreadId: root,
          status: "running",
          relationshipToParent: "fork",
        }),
      ] as never,
      projection: null,
    });

    const tree = deriveNestedSubagentTree({ graph, rootThreadId: root });
    expect(tree.map((node) => node.threadId)).toEqual([childA, childB]);
    expect(tree[0]!.depth).toBe(1);
    expect(tree[0]!.children.map((node) => node.threadId)).toEqual([grandA1, grandA2]);
    expect(tree[0]!.descendantCounts).toEqual({
      total: 3,
      working: 1,
      completed: 1,
      failed: 1,
      stopped: 0,
    });
    expect(tree[0]!.subtreeCounts).toEqual({
      total: 4,
      working: 1,
      completed: 2,
      failed: 1,
      stopped: 0,
    });
    expect(sumNestedSubagentCounts(tree)).toEqual({
      total: 5,
      working: 1,
      completed: 2,
      failed: 1,
      stopped: 1,
    });
    expect(indexNestedSubagentNodes(tree).get(greatA1)?.depth).toBe(3);
  });

  it("deduplicates diamonds at shortest depth and guards against cycles and self-loops", () => {
    const root = ThreadId.make("root");
    const a = ThreadId.make("a");
    const b = ThreadId.make("b");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        subagentShell({ id: root, parentThreadId: b, status: "running" }),
        subagentShell({ id: a, parentThreadId: root, status: "running" }),
        subagentShell({ id: b, parentThreadId: a, status: "running" }),
      ] as never,
      projection: {
        thread: { id: root },
        subagents: [
          { childThreadId: a, status: "running" },
          { childThreadId: b, status: "running" },
          { childThreadId: root, status: "running" },
        ],
        contextTransfers: [],
      } as never,
    });

    const tree = deriveNestedSubagentTree({ graph, rootThreadId: root });
    expect(tree.map((node) => node.threadId)).toEqual([a, b]);
    expect(tree[0]!.children).toEqual([]);
    expect(tree[1]!.children).toEqual([]);
  });

  it("skips hidden nodes and their exclusive subtrees while keeping visible direct paths", () => {
    const root = ThreadId.make("root");
    const hidden = ThreadId.make("hidden");
    const hiddenOnly = ThreadId.make("hidden-only");
    const alsoDirect = ThreadId.make("also-direct");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        subagentShell({ id: root, parentThreadId: null, status: "running" }),
        subagentShell({ id: hidden, parentThreadId: root, status: "running" }),
        subagentShell({ id: hiddenOnly, parentThreadId: hidden, status: "running" }),
        subagentShell({ id: alsoDirect, parentThreadId: hidden, status: "completed" }),
      ] as never,
      projection: {
        thread: { id: root },
        subagents: [{ childThreadId: alsoDirect, status: "completed" }],
        contextTransfers: [],
      } as never,
    });

    const tree = deriveNestedSubagentTree({
      graph,
      rootThreadId: root,
      includeThread: (threadId) => threadId !== hidden,
    });
    expect(tree.map((node) => node.threadId)).toEqual([alsoDirect]);
    expect(tree[0]!.depth).toBe(1);
  });

  it("enforces maxDepth and honors getStatus overrides", () => {
    const root = ThreadId.make("root");
    const d1 = ThreadId.make("d1");
    const d2 = ThreadId.make("d2");
    const d3 = ThreadId.make("d3");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        subagentShell({ id: d1, parentThreadId: root, status: "completed" }),
        subagentShell({ id: d2, parentThreadId: d1, status: "running" }),
        subagentShell({ id: d3, parentThreadId: d2, status: "running" }),
      ] as never,
      projection: null,
    });

    const tree = deriveNestedSubagentTree({
      graph,
      rootThreadId: root,
      maxDepth: 2,
      getStatus: (threadId, edge) => (threadId === d2 ? "failed" : edge.status),
    });
    expect(tree[0]!.children.map((node) => [node.threadId, node.status])).toEqual([[d2, "failed"]]);
    expect(tree[0]!.children[0]!.children).toEqual([]);
    expect(tree[0]!.descendantCounts.failed).toBe(1);
  });
});
