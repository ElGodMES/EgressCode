import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  WsRpcGroup,
  type OrchestrationV2DomainEvent,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { threadUsageChanges } from "./ThreadUsageChanges.ts";

const root = ThreadId.make("root");
const child = ThreadId.make("child");
const nested = ThreadId.make("nested");
const unrelated = ThreadId.make("unrelated");
const now = DateTime.makeUnsafe(0);
const database = Layer.merge(OrchestrationEventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

function threadRecord(
  id: ThreadId,
  parent: ThreadId | null,
  deleted = false,
): OrchestrationV2DomainEvent {
  const provider = ProviderInstanceId.make("codex");
  return {
    id: EventId.make(`${id}:${deleted ? "deleted" : "created"}`),
    threadId: id,
    occurredAt: now,
    type: deleted ? "thread.deleted" : "thread.created",
    payload: {
      id,
      projectId: ProjectId.make("project"),
      title: String(id),
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: parent,
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: parent === null ? id : root,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: deleted ? now : null,
    },
  };
}

function turn(threadId: ThreadId, count: number): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`turn:${threadId}:${count}`),
    threadId,
    occurredAt: now,
    type: "provider-turn.updated",
    payload: {
      id: ProviderTurnId.make(`turn:${threadId}`),
      providerThreadId: ProviderThreadId.make(`provider:${threadId}`),
      nodeId: NodeId.make(`node:${threadId}`),
      ordinal: 1,
      runAttemptId: null,
      nativeTurnRef: null,
      status: "completed",
      startedAt: now,
      completedAt: now,
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: count,
        outputTokens: 0,
      },
    },
  };
}

function task(threadId: ThreadId, childThreadId: ThreadId, id: string): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(id),
    threadId,
    occurredAt: now,
    type: "subagent.updated",
    payload: {
      id: NodeId.make(`task:${childThreadId}`),
      threadId,
      childThreadId,
      runId: RunId.make("run"),
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      nativeTaskRef: null,
      prompt: "task",
      title: null,
      model: null,
      status: "completed",
      result: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

const traffic: ReadonlyArray<OrchestrationV2DomainEvent> = [
  {
    id: EventId.make("text"),
    threadId: root,
    occurredAt: now,
    type: "message.updated",
    payload: {
      id: MessageId.make("message"),
      threadId: root,
      runId: null,
      nodeId: null,
      role: "assistant",
      text: "streaming",
      attachments: [],
      streaming: true,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: now,
      updatedAt: now,
    },
  },
  {
    id: EventId.make("tool"),
    threadId: root,
    occurredAt: now,
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make("item"),
      type: "command_execution",
      threadId: root,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      input: "ls",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    },
  },
];

function membershipOf(...ids: ThreadId[]) {
  return { members: new Set(ids), pendingChildren: new Set<ThreadId>() };
}

it.effect(
  "replays a completed child's usage correction committed during each initial membership read",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const subscribe = (count: number) =>
        threadUsageChanges(root, store, () =>
          store
            .appendAgentEvents({ events: [turn(child, count)] })
            .pipe(
              Effect.tap(store.publishCommitted),
              Effect.as(membershipOf(root, child)),
              Effect.orDie,
            ),
        ).pipe(Stream.take(2), Stream.runCollect);
      const first = yield* subscribe(1);
      assert.deepEqual(first, [{ sequence: 0 }, { sequence: 1 }]);
      const reconnected = yield* subscribe(2);
      assert.deepEqual(reconnected, [{ sequence: 1 }, { sequence: 2 }]);
    }).pipe(Effect.provide(database)),
);

const usageFixture = Effect.gen(function* () {
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const commit = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    store.appendAgentEvents({ events }).pipe(
      Effect.tap(() => Effect.forEach(events, projections.apply, { discard: true })),
      Effect.tap(store.publishCommitted),
    );
  return { store, projections, commit };
});

it.effect("tracks late usage for a pending nested task whose child names another parent", () =>
  Effect.gen(function* () {
    const { store, projections, commit } = yield* usageFixture;
    yield* commit([
      threadRecord(root, null),
      threadRecord(child, root),
      threadRecord(unrelated, null),
      task(root, child, "initial"),
      task(child, nested, "pending"),
    ]);
    const pull = yield* Stream.toPull(
      threadUsageChanges(root, store, projections.getThreadUsageMembership),
    );
    assert.deepEqual(yield* pull, [{ sequence: 5 }]);

    yield* commit([threadRecord(nested, unrelated)]);
    assert.deepEqual(yield* pull, [{ sequence: 6 }]);
    yield* commit([turn(nested, 1)]);
    assert.deepEqual(yield* pull, [{ sequence: 7 }]);
    yield* commit([turn(nested, 2)]);
    assert.deepEqual(yield* pull, [{ sequence: 8 }]);
    yield* commit([threadRecord(child, root, true)]);
    assert.deepEqual(yield* pull, [{ sequence: 9 }]);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  { name: "message text", events: [traffic[0]!] },
  { name: "tool traffic", events: [traffic[1]!] },
  { name: "unrelated turn", events: [turn(unrelated, 1)] },
  { name: "unrelated task", events: [task(unrelated, nested, "outside")] },
  {
    name: "unrelated creation with a pending task",
    setup: [task(child, nested, "pending")],
    events: [threadRecord(unrelated, root)],
    expectedReads: 1,
  },
  { name: "unchanged task", events: [task(root, child, "unchanged")] },
  { name: "task with missing child", events: [task(child, nested, "pending")] },
  {
    name: "creation of pending child without lineage",
    setup: [task(child, nested, "pending")],
    events: [threadRecord(nested, null)],
    revision: 1,
  },
  {
    name: "pending child learned after mount",
    events: [task(child, nested, "pending"), threadRecord(nested, unrelated)],
    revision: 2,
    expectedReads: 3,
  },
  {
    name: "turn from removed descendant",
    setup: [threadRecord(nested, child), task(child, nested, "nested")],
    events: [threadRecord(child, root, true), turn(nested, 1)],
    revision: 1,
  },
])(
  "emits exactly the expected usage revisions for $name",
  ({ setup, events, revision, expectedReads }) =>
    Effect.gen(function* () {
      const { store, projections, commit } = yield* usageFixture;
      const initial = yield* commit([
        threadRecord(root, null),
        threadRecord(child, root),
        task(root, child, "initial"),
        ...(setup ?? []),
      ]);
      const sequence = initial[initial.length - 1]!.sequence;
      let reads = 0;
      const revisions = yield* threadUsageChanges(
        root,
        {
          latestApplicationSequence: store.latestApplicationSequence,
          streamProjectedApplicationEvents: ({ filter, project }) =>
            Stream.fromIterable(events).pipe(
              Stream.flatMap((event) =>
                Stream.unwrap(
                  commit([event]).pipe(
                    Effect.orDie,
                    Effect.map((rows) =>
                      Stream.fromIterable(rows.filter((row) => filter?.(row) ?? true).map(project)),
                    ),
                  ),
                ),
              ),
            ),
        },
        (id) => {
          reads++;
          return projections.getThreadUsageMembership(id);
        },
      ).pipe(Stream.runCollect);
      if (expectedReads !== undefined) assert.equal(reads, expectedReads);
      assert.deepEqual(
        revisions,
        revision === undefined ? [{ sequence }] : [{ sequence }, { sequence: sequence + revision }],
      );
    }).pipe(Effect.provide(database)),
);

it.effect("retains the latest pending revision and releases the committed event subscription", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const caughtUp = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const commit = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      store.appendAgentEvents({ events }).pipe(Effect.tap(store.publishCommitted));
    yield* Effect.scoped(
      Effect.gen(function* () {
        const pull = yield* Stream.toPull(
          threadUsageChanges(
            root,
            {
              latestApplicationSequence: store.latestApplicationSequence,
              streamProjectedApplicationEvents: (input) =>
                store.streamProjectedApplicationEvents(input).pipe(
                  Stream.rechunk(1),
                  Stream.tap((fact) =>
                    fact.sequence === 5 ? Deferred.succeed(caughtUp, undefined) : Effect.void,
                  ),
                  Stream.ensuring(Deferred.succeed(closed, undefined)),
                ),
            },
            () => Effect.succeed(membershipOf(root)),
          ),
        );
        assert.deepEqual(yield* pull, [{ sequence: 0 }]);
        yield* commit([turn(root, 1)]);
        assert.deepEqual(yield* pull, [{ sequence: 1 }]);
        yield* commit([turn(root, 2), turn(root, 3), turn(root, 4), turn(unrelated, 1)]);
        yield* Deferred.await(caughtUp);
        assert.deepEqual(yield* pull, [{ sequence: 4 }]);
      }),
    );
    assert.isTrue(yield* Deferred.isDone(closed));
  }).pipe(Effect.provide(database)),
);

it.effect("requires orchestration read on the registered stream before reading membership", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const method = ORCHESTRATION_V2_WS_METHODS.subscribeThreadUsageChanges;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof method> =>
          tag !== method,
      ),
    );
    let reads = 0;
    const handlers = group.toLayerHandler(method, ({ threadId }) =>
      threadUsageChanges(threadId, store, () =>
        Effect.sync(() => {
          reads++;
          return membershipOf(root);
        }),
      ),
    );
    const client = (scopes: ReadonlyArray<typeof AuthOrchestrationReadScope>) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );
    const denied = yield* client([]);
    const error = yield* denied[method]({ threadId: root }).pipe(Stream.runDrain, Effect.flip);
    assert.include(error, { requiredPermission: AuthOrchestrationReadScope });
    assert.equal(reads, 0);
    const granted = yield* client([AuthOrchestrationReadScope]);
    assert.deepEqual(
      yield* granted[method]({ threadId: root }).pipe(Stream.take(1), Stream.runCollect),
      [{ sequence: 0 }],
    );
    assert.equal(reads, 1);
  }).pipe(Effect.provide(database)),
);
