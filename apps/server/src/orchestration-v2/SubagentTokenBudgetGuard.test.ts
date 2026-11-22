import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@egresscode/contracts";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@egresscode/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import {
  aggregateSubagentTokens,
  evaluateSubagentTokenBudget,
  extractProviderTurnTokens,
  makeSubagentTokenBudgetGuard,
  subagentTokenBudgetHardCommandId,
  type SubagentTokenBudgetChildRecords,
  type SubagentTokenBudgetHardInterrupt,
  type SubagentTokenBudgetSoftWarning,
} from "./SubagentTokenBudgetGuard.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const now = DateTime.makeUnsafe("2026-11-22T17:00:00.000Z");
const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-token-budget-",
});

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by token budget tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:token-budget-test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  },
);

const layerOrchestratorTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
  EffectOutbox.layer,
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      refreshRepositoryIdentity: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

function makeRun(
  overrides: Partial<OrchestrationV2Run> & { readonly id: RunId },
): OrchestrationV2Run {
  return {
    threadId: ThreadId.make("thread:child"),
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: ProviderThreadId.make("provider-thread:child"),
    userMessageId: MessageId.make(`message:${overrides.id}`),
    rootNodeId: NodeId.make(`node:${overrides.id}`),
    activeAttemptId: RunAttemptId.make(`attempt:${overrides.id}`),
    status: "running",
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeProviderTurn(
  overrides: Partial<OrchestrationV2ProviderTurn> & { readonly id: ProviderTurnId },
): OrchestrationV2ProviderTurn {
  return {
    providerThreadId: ProviderThreadId.make("provider-thread:child"),
    nodeId: NodeId.make("node:run-1"),
    runAttemptId: RunAttemptId.make("attempt:run-1"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "running",
    startedAt: now,
    completedAt: null,
    ...overrides,
  };
}

function makeSubagent(overrides: Partial<OrchestrationV2Subagent> = {}): OrchestrationV2Subagent {
  return {
    id: NodeId.make("node:task-1"),
    threadId: ThreadId.make("thread:parent"),
    runId: RunId.make("run:parent"),
    parentNodeId: NodeId.make("node:parent-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId: modelSelection.instanceId,
    providerThreadId: ProviderThreadId.make("provider-thread:child"),
    childThreadId: ThreadId.make("thread:child"),
    nativeTaskRef: null,
    prompt: "Do work",
    title: "Worker",
    model: modelSelection.model,
    modelSelection,
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

describe("Subagent token budget guard", () => {
  it("extractProviderTurnTokens handles tokenUsage, input+output fallback, and turnTokenUsage", () => {
    assert.equal(extractProviderTurnTokens({}), 0);
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: { usedTokens: 1_500, updatedAt: "2026-11-22T17:00:00.000Z" },
      }),
      1_500,
    );
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: {
          usedTokens: 0,
          inputTokens: 900,
          outputTokens: 350,
          updatedAt: "2026-11-22T17:00:00.000Z",
        },
      }),
      1_250,
    );
    assert.equal(
      extractProviderTurnTokens({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 2_000,
          outputTokens: 500,
          hasSubagents: false,
          otherUsage: { inputTokens: 100, outputTokens: 50 },
        },
      }),
      2_650,
    );
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: { usedTokens: 2_400, updatedAt: "2026-11-22T17:00:00.000Z" },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 2_000,
          outputTokens: 800,
          hasSubagents: false,
        },
      }),
      2_800,
    );
  });

  it("aggregateSubagentTokens sums distinct providerTurn ids idempotently and isolates follow-up tasks", () => {
    const initialTaskId = NodeId.make("node:task-initial");
    const followUpTaskId = NodeId.make("node:task-followup");
    const run1 = makeRun({
      id: RunId.make("run:1"),
      ordinal: 1,
      rootNodeId: NodeId.make("node:run-1"),
      activeAttemptId: RunAttemptId.make("attempt:1"),
    });
    const run2 = makeRun({
      id: RunId.make("run:2"),
      ordinal: 2,
      delegatedTaskId: followUpTaskId,
      rootNodeId: NodeId.make("node:run-2"),
      activeAttemptId: RunAttemptId.make("attempt:2"),
    });
    const turn1 = makeProviderTurn({
      id: ProviderTurnId.make("turn:1"),
      runAttemptId: RunAttemptId.make("attempt:1"),
      nodeId: NodeId.make("node:run-1"),
      tokenUsage: { usedTokens: 1_200, updatedAt: "2026-11-22T17:00:01.000Z" },
    });
    const turn2 = makeProviderTurn({
      id: ProviderTurnId.make("turn:2"),
      runAttemptId: RunAttemptId.make("attempt:1"),
      nodeId: NodeId.make("node:run-1"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 700,
        outputTokens: 300,
        hasSubagents: false,
      },
    });
    const followUpTurn = makeProviderTurn({
      id: ProviderTurnId.make("turn:3"),
      runAttemptId: RunAttemptId.make("attempt:2"),
      nodeId: NodeId.make("node:run-2"),
      tokenUsage: { usedTokens: 4_000, updatedAt: "2026-11-22T17:00:05.000Z" },
    });

    const child: SubagentTokenBudgetChildRecords = {
      thread: {
        forkedFrom: {
          type: "node",
          nodeId: initialTaskId,
        },
      },
      runs: [run1, run2],
      messages: [],
      attempts: [
        { id: RunAttemptId.make("attempt:1"), runId: run1.id, providerTurnId: turn1.id },
        { id: RunAttemptId.make("attempt:2"), runId: run2.id, providerTurnId: followUpTurn.id },
      ],
      providerTurns: [turn1, turn2, followUpTurn],
    };

    // Re-delivering turn1 with the same or lower token count never double-counts.
    assert.equal(aggregateSubagentTokens(child, initialTaskId, turn1), 2_200);
    assert.equal(
      aggregateSubagentTokens(child, initialTaskId, {
        ...turn1,
        tokenUsage: { usedTokens: 900, updatedAt: "2026-11-22T17:00:00.500Z" },
      }),
      2_200,
    );
    // Updating turn1 upward replaces its per-turn value instead of adding to it.
    assert.equal(
      aggregateSubagentTokens(child, initialTaskId, {
        ...turn1,
        tokenUsage: { usedTokens: 1_800, updatedAt: "2026-11-22T17:00:02.000Z" },
      }),
      2_800,
    );
    // Follow-up task counts only its own turns.
    assert.equal(aggregateSubagentTokens(child, followUpTaskId, followUpTurn), 4_000);
  });

  it("evaluateSubagentTokenBudget enforces one-shot soft/hard transitions and respects terminal status", () => {
    const step1 = evaluateSubagentTokenBudget({
      budget: { soft: 1_000, hard: 2_000 },
      previousState: undefined,
      usedTokens: 500,
      isActive: true,
    });
    assert.deepEqual(step1.nextState, {
      usedTokens: 500,
      softWarningIssued: false,
      hardLimitTriggered: false,
    });
    assert.isTrue(step1.stateChanged);
    assert.isFalse(step1.shouldEmitSoftWarning);
    assert.isFalse(step1.shouldTriggerHardLimit);

    const step2 = evaluateSubagentTokenBudget({
      budget: { soft: 1_000, hard: 2_000 },
      previousState: step1.nextState,
      usedTokens: 1_000,
      isActive: true,
    });
    assert.deepEqual(step2.nextState, {
      usedTokens: 1_000,
      softWarningIssued: true,
      hardLimitTriggered: false,
    });
    assert.isTrue(step2.shouldEmitSoftWarning);
    assert.isFalse(step2.shouldTriggerHardLimit);

    // Re-delivery at same token count is a no-op.
    const step2Replay = evaluateSubagentTokenBudget({
      budget: { soft: 1_000, hard: 2_000 },
      previousState: step2.nextState,
      usedTokens: 1_000,
      isActive: true,
    });
    assert.isFalse(step2Replay.stateChanged);
    assert.isFalse(step2Replay.shouldEmitSoftWarning);
    assert.isFalse(step2Replay.shouldTriggerHardLimit);

    // Jumping straight past both soft and hard fires both once on an active task.
    const jumpBoth = evaluateSubagentTokenBudget({
      budget: { soft: 1_000, hard: 2_000 },
      previousState: undefined,
      usedTokens: 2_500,
      isActive: true,
    });
    assert.deepEqual(jumpBoth.nextState, {
      usedTokens: 2_500,
      softWarningIssued: true,
      hardLimitTriggered: true,
    });
    assert.isTrue(jumpBoth.shouldEmitSoftWarning);
    assert.isTrue(jumpBoth.shouldTriggerHardLimit);

    // Terminal task never triggers a hard interrupt.
    const terminal = evaluateSubagentTokenBudget({
      budget: { soft: 1_000, hard: 2_000 },
      previousState: step2.nextState,
      usedTokens: 3_000,
      isActive: false,
    });
    assert.deepEqual(terminal.nextState, {
      usedTokens: 3_000,
      softWarningIssued: true,
      hardLimitTriggered: false,
    });
    assert.isFalse(terminal.shouldTriggerHardLimit);
  });

  it.effect(
    "makeSubagentTokenBudgetGuard guards concurrent re-entry and dispatches one-shot soft/hard actions",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:parent");
        const childThreadId = ThreadId.make("thread:child");
        const taskId = NodeId.make("node:task-1");
        const taskRef = yield* Ref.make<OrchestrationV2Subagent>(
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            tokenBudget: { soft: 1_000, hard: 2_000 },
          }),
        );
        const softWarningsRef = yield* Ref.make<Array<SubagentTokenBudgetSoftWarning>>([]);
        const hardInterruptsRef = yield* Ref.make<Array<SubagentTokenBudgetHardInterrupt>>([]);
        const interruptStarted = yield* Deferred.make<void>();
        const releaseInterrupt = yield* Deferred.make<void>();

        const childRecords: SubagentTokenBudgetChildRecords = {
          thread: {
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [
            makeRun({
              id: RunId.make("run:1"),
              threadId: childThreadId,
              rootNodeId: NodeId.make("node:run-1"),
              activeAttemptId: RunAttemptId.make("attempt:1"),
            }),
          ],
          messages: [],
          attempts: [
            {
              id: RunAttemptId.make("attempt:1"),
              runId: RunId.make("run:1"),
              providerTurnId: ProviderTurnId.make("turn:1"),
            },
          ],
          providerTurns: [],
        };

        const guard = makeSubagentTokenBudgetGuard({
          appOwnedSubagentParentThreadId: () => Effect.succeed(parentThreadId),
          withParentLock: (_parentId, effect) => effect,
          loadParentSubagents: () => Ref.get(taskRef).pipe(Effect.map((task) => [task])),
          loadChildTokenRecords: () => Effect.succeed(childRecords),
          writeSubagentUpdated: (_parentId, updated) => Ref.set(taskRef, updated),
          onSoftWarning: (warning) => Ref.update(softWarningsRef, (items) => [...items, warning]),
          interruptChild: (interrupt) =>
            Ref.update(hardInterruptsRef, (items) => [...items, interrupt]).pipe(
              Effect.andThen(Deferred.succeed(interruptStarted, undefined)),
              Effect.andThen(Deferred.await(releaseInterrupt)),
            ),
        });

        const makeStoredTurn = (
          sequence: number,
          usedTokens: number,
        ): OrchestrationV2StoredEvent => ({
          sequence,
          commandId: CommandId.make(`command:turn:${sequence}`),
          event: {
            id: EventId.make(`event:turn:${sequence}`),
            type: "provider-turn.updated",
            threadId: childThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeProviderTurn({
              id: ProviderTurnId.make("turn:1"),
              tokenUsage: { usedTokens, updatedAt: "2026-11-22T17:00:01.000Z" },
            }),
          },
        });

        // Launch first hard-exceeding event and pause inside interruptChild.
        const firstFiber = yield* Effect.forkChild(
          guard.handleProviderTurnUpdated(makeStoredTurn(1, 2_500)),
        );
        yield* Deferred.await(interruptStarted);

        // Concurrent second event while first interrupt is still in flight must not re-enter.
        yield* guard.handleProviderTurnUpdated(makeStoredTurn(2, 2_600));
        yield* Deferred.succeed(releaseInterrupt, undefined);
        yield* Fiber.join(firstFiber);

        const softWarnings = yield* Ref.get(softWarningsRef);
        const hardInterrupts = yield* Ref.get(hardInterruptsRef);
        const finalTask = yield* Ref.get(taskRef);

        assert.equal(softWarnings.length, 1);
        assert.equal(softWarnings[0]?.usedTokens, 2_500);
        assert.equal(hardInterrupts.length, 1);
        assert.equal(
          hardInterrupts[0]?.commandId,
          subagentTokenBudgetHardCommandId(parentThreadId, taskId),
        );
        assert.deepEqual(finalTask.tokenBudgetState, {
          usedTokens: 2_600,
          softWarningIssued: true,
          hardLimitTriggered: true,
        });
      }),
  );

  it.effect(
    "OrchestratorV2 persists tokenBudget + resumedFromTaskId in payload_json and enforces soft/hard ceilings on provider-turn.updated",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;

        const projectId = ProjectId.make("project:token-budget-e2e");
        const parentThreadId = ThreadId.make("thread:parent-token-budget");
        const parentRunId = RunId.make("run:parent-token-budget");
        const parentRootNodeId = NodeId.make("node:parent-root-token-budget");
        const parentProviderThreadId = ProviderThreadId.make("provider-thread:parent-token-budget");
        const priorTaskId = NodeId.make("node:prior-failed-task");

        yield* projects.create({
          commandId: CommandId.make("command:token-budget-project"),
          projectId,
          title: "Token budget project",
          workspaceRoot: "/workspace/token-budget",
        });

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:token-budget-parent-thread"),
          threadId: parentThreadId,
          projectId,
          title: "Parent thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });

        yield* eventSink.write({
          commandId: CommandId.make("command:token-budget-seed-parent-run"),
          events: [
            {
              id: EventId.make("event:token-budget-parent-pt"),
              type: "provider-thread.updated",
              threadId: parentThreadId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: parentProviderThreadId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerSessionId: null,
                appThreadId: parentThreadId,
                ownerNodeId: parentRootNodeId,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:parent-token-budget",
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:token-budget-parent-run"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: parentRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: parentRunId,
                threadId: parentThreadId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId: parentProviderThreadId,
                userMessageId: MessageId.make("message:parent-token-budget"),
                rootNodeId: parentRootNodeId,
                activeAttemptId: null,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              id: EventId.make("event:token-budget-parent-node"),
              type: "node.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: parentRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: parentRootNodeId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId: null,
                rootNodeId: parentRootNodeId,
                kind: "root_turn",
                status: "running",
                countsForRun: true,
                providerThreadId: parentProviderThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });

        const dispatched = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:token-budget-delegate"),
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNodeId,
          task: "Run budgeted child task",
          title: "Budgeted worker",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          resumedFromTaskId: priorTaskId,
          tokenBudget: { soft: 1_000, hard: 2_500 },
        });

        const taskEvent = dispatched.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        assert.isDefined(taskEvent);
        if (taskEvent?.event.type !== "subagent.updated") return;
        const taskId = taskEvent.event.payload.id;
        const childThreadId = taskEvent.event.payload.childThreadId!;

        // Verify SQLite payload_json persistence of tokenBudget, tokenBudgetState, and resumedFromTaskId.
        const initialParent = yield* orchestrator.getThreadProjection(parentThreadId);
        const persistedTask = initialParent.subagents.find((sub) => sub.id === taskId);
        assert.isDefined(persistedTask);
        assert.equal(persistedTask?.resumedFromTaskId, priorTaskId);
        assert.deepEqual(persistedTask?.tokenBudget, { soft: 1_000, hard: 2_500 });
        assert.deepEqual(persistedTask?.tokenBudgetState, {
          usedTokens: 0,
          softWarningIssued: false,
          hardLimitTriggered: false,
        });

        const childRecords = yield* orchestrator.getThreadProjection(childThreadId);
        const childRun = childRecords.runs[0]!;
        const childAttempt = childRecords.attempts.find((a) => a.id === childRun.activeAttemptId)!;
        const childAttemptId = childAttempt.id;
        const childRootNodeId = childRun.rootNodeId!;
        const childProviderThreadId = ProviderThreadId.make("provider-thread:child-token-budget");
        const turn1Id = ProviderTurnId.make("provider-turn:child-1");
        const turn2Id = ProviderTurnId.make("provider-turn:child-2");

        // Seed child provider thread and move child run + attempt to running so thread.stop interrupts cleanly.
        yield* eventSink.write({
          commandId: CommandId.make("command:token-budget-child-running"),
          events: [
            {
              id: EventId.make("event:token-budget-child-pt"),
              type: "provider-thread.updated",
              threadId: childThreadId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: childProviderThreadId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerSessionId: null,
                appThreadId: childThreadId,
                ownerNodeId: childRootNodeId,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:child-token-budget",
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:token-budget-child-run-running"),
              type: "run.updated",
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...childRun,
                providerThreadId: childProviderThreadId,
                status: "running",
                startedAt: now,
              },
            },
            {
              id: EventId.make("event:token-budget-child-attempt-running"),
              type: "run-attempt.updated",
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...childAttempt,
                providerThreadId: childProviderThreadId,
                status: "running",
                startedAt: now,
              },
            },
          ],
        });

        const awaitSubagentState = (
          afterSequence: number,
          predicate: (task: OrchestrationV2Subagent) => boolean,
        ) =>
          eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.threadId === parentThreadId &&
                stored.event.payload.id === taskId &&
                predicate(stored.event.payload),
            ),
            Stream.take(1),
            Stream.runHead,
          );

        // Tick 1: below soft ceiling (600 < 1000).
        const seqBeforeTick1 = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: CommandId.make("command:token-budget-tick-1"),
          events: [
            {
              id: EventId.make("event:token-budget-tick-1"),
              type: "provider-turn.updated",
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRootNodeId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: turn1Id,
                providerThreadId: childProviderThreadId,
                nodeId: childRootNodeId,
                runAttemptId: childAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
                tokenUsage: { usedTokens: 600, updatedAt: "2026-11-22T17:00:01.000Z" },
              },
            },
          ],
        });
        const tick1Stored = Option.getOrUndefined(
          yield* awaitSubagentState(
            seqBeforeTick1,
            (task) => task.tokenBudgetState?.usedTokens === 600,
          ),
        );
        assert.isDefined(tick1Stored);
        if (tick1Stored?.event.type === "subagent.updated") {
          assert.deepEqual(tick1Stored.event.payload.tokenBudgetState, {
            usedTokens: 600,
            softWarningIssued: false,
            hardLimitTriggered: false,
          });
        }

        // Tick 2: crosses soft ceiling (1200 >= 1000).
        const seqBeforeTick2 = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: CommandId.make("command:token-budget-tick-2"),
          events: [
            {
              id: EventId.make("event:token-budget-tick-2"),
              type: "provider-turn.updated",
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRootNodeId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: turn1Id,
                providerThreadId: childProviderThreadId,
                nodeId: childRootNodeId,
                runAttemptId: childAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
                tokenUsage: { usedTokens: 1_200, updatedAt: "2026-11-22T17:00:02.000Z" },
              },
            },
          ],
        });
        const tick2Stored = Option.getOrUndefined(
          yield* awaitSubagentState(
            seqBeforeTick2,
            (task) =>
              task.tokenBudgetState?.usedTokens === 1_200 &&
              task.tokenBudgetState?.softWarningIssued === true,
          ),
        );
        assert.isDefined(tick2Stored);
        if (tick2Stored?.event.type === "subagent.updated") {
          assert.deepEqual(tick2Stored.event.payload.tokenBudgetState, {
            usedTokens: 1_200,
            softWarningIssued: true,
            hardLimitTriggered: false,
          });
        }

        // Tick 3: re-delivery of turn1 (1200) must not double-count or trigger hard interrupt.
        yield* eventSink.write({
          commandId: CommandId.make("command:token-budget-tick-3-redeliver"),
          events: [
            {
              id: EventId.make("event:token-budget-tick-3-redeliver"),
              type: "provider-turn.updated",
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRootNodeId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: turn1Id,
                providerThreadId: childProviderThreadId,
                nodeId: childRootNodeId,
                runAttemptId: childAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
                tokenUsage: { usedTokens: 1_200, updatedAt: "2026-11-22T17:00:03.000Z" },
              },
            },
          ],
        });

        // Tick 4: second providerTurn adds 1500 -> total 2700 >= hard 2500 -> triggers one-shot clean interrupt.
        const seqBeforeTick4 = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: CommandId.make("command:token-budget-tick-4-hard"),
          events: [
            {
              id: EventId.make("event:token-budget-tick-4-hard"),
              type: "provider-turn.updated",
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRootNodeId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: turn2Id,
                providerThreadId: childProviderThreadId,
                nodeId: childRootNodeId,
                runAttemptId: childAttemptId,
                nativeTurnRef: null,
                ordinal: 2,
                status: "completed",
                startedAt: now,
                completedAt: now,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "complete",
                  inputTokens: 1_000,
                  outputTokens: 500,
                  hasSubagents: false,
                },
              },
            },
          ],
        });

        const settledHard = Option.getOrUndefined(
          yield* awaitSubagentState(
            seqBeforeTick4,
            (task) =>
              task.status === "interrupted" && task.tokenBudgetState?.hardLimitTriggered === true,
          ),
        );
        assert.isDefined(settledHard);
        if (settledHard?.event.type === "subagent.updated") {
          assert.equal(settledHard.event.payload.status, "interrupted");
          assert.equal(settledHard.event.payload.resumedFromTaskId, priorTaskId);
          assert.deepEqual(settledHard.event.payload.tokenBudget, { soft: 1_000, hard: 2_500 });
          assert.deepEqual(settledHard.event.payload.tokenBudgetState, {
            usedTokens: 2_700,
            softWarningIssued: true,
            hardLimitTriggered: true,
          });
        }

        // Verify deterministic hard-limit command receipt was committed once (replay returns replayed: true).
        const hardCommandId = subagentTokenBudgetHardCommandId(parentThreadId, taskId);
        const replayStop = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: hardCommandId,
          threadId: childThreadId,
          stopDelegatedTasks: true,
        });
        assert.equal(replayStop.replayed, true);

        // Tick 5: late re-delivery after hard interrupt updates usedTokens without re-triggering interrupt.
        const seqBeforeTick5 = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: CommandId.make("command:token-budget-tick-5-late"),
          events: [
            {
              id: EventId.make("event:token-budget-tick-5-late"),
              type: "provider-turn.updated",
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRootNodeId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: turn2Id,
                providerThreadId: childProviderThreadId,
                nodeId: childRootNodeId,
                runAttemptId: childAttemptId,
                nativeTurnRef: null,
                ordinal: 2,
                status: "completed",
                startedAt: now,
                completedAt: now,
                tokenUsage: { usedTokens: 1_700, updatedAt: "2026-11-22T17:00:05.000Z" },
              },
            },
          ],
        });
        const tick5Stored = Option.getOrUndefined(
          yield* awaitSubagentState(
            seqBeforeTick5,
            (task) => task.tokenBudgetState?.usedTokens === 2_900,
          ),
        );
        assert.isDefined(tick5Stored);
        if (tick5Stored?.event.type === "subagent.updated") {
          assert.equal(tick5Stored.event.payload.status, "interrupted");
          assert.deepEqual(tick5Stored.event.payload.tokenBudgetState, {
            usedTokens: 2_900,
            softWarningIssued: true,
            hardLimitTriggered: true,
          });
        }
      }).pipe(Effect.provide(layerOrchestratorTest)),
  );
});
