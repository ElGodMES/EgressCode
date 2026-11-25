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
  carriedSubagentTokens,
  evaluateSubagentTokenBudget,
  extractProviderTurnTokens,
  INITIAL_SUBAGENT_TOKEN_BUDGET_STATE,
  initialSubagentTokenBudgetState,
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
  prefix: "ec-orchestration-v2-token-budget-",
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

  it("extractProviderTurnTokens excludes cachedInputTokens without mutating raw telemetry", () => {
    const tokenUsage = {
      usedTokens: 845_000,
      inputTokens: 830_000,
      cachedInputTokens: 800_000,
      outputTokens: 15_000,
      updatedAt: "2026-11-22T17:00:00.000Z",
    };
    const turnTokenUsage = {
      usageScope: "main_agent" as const,
      usageStatus: "complete" as const,
      inputTokens: 830_000,
      cachedInputTokens: 800_000,
      outputTokens: 15_000,
      hasSubagents: false,
    };

    assert.equal(extractProviderTurnTokens({ tokenUsage }), 45_000);
    assert.equal(tokenUsage.usedTokens, 845_000);
    assert.equal(tokenUsage.inputTokens, 830_000);
    assert.equal(tokenUsage.cachedInputTokens, 800_000);

    assert.equal(extractProviderTurnTokens({ turnTokenUsage }), 45_000);

    // ACP usage_update can omit tokenUsage.cachedInputTokens while turnTokenUsage carries it.
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: { usedTokens: 845_000, updatedAt: "2026-11-22T17:00:00.000Z" },
        turnTokenUsage,
      }),
      45_000,
    );

    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: {
          usedTokens: 1_500,
          inputTokens: 1_000,
          cachedInputTokens: 2_000,
          outputTokens: 500,
          updatedAt: "2026-11-22T17:00:00.000Z",
        },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 1_000,
          cachedInputTokens: 2_000,
          outputTokens: 500,
          hasSubagents: false,
        },
      }),
      500,
    );

    const taskId = NodeId.make("node:task-cached");
    const run = makeRun({
      id: RunId.make("run:cached"),
      ordinal: 1,
      delegatedTaskId: taskId,
      rootNodeId: NodeId.make("node:run-cached"),
      activeAttemptId: RunAttemptId.make("attempt:cached"),
    });
    const turn = makeProviderTurn({
      id: ProviderTurnId.make("turn:cached"),
      runAttemptId: RunAttemptId.make("attempt:cached"),
      nodeId: NodeId.make("node:run-cached"),
      tokenUsage,
      turnTokenUsage,
    });
    const child: SubagentTokenBudgetChildRecords = {
      thread: { forkedFrom: { type: "node", nodeId: taskId } },
      runs: [run],
      messages: [],
      attempts: [
        { id: RunAttemptId.make("attempt:cached"), runId: run.id, providerTurnId: turn.id },
      ],
      providerTurns: [turn],
    };
    const usedTokens = aggregateSubagentTokens(child, taskId, turn);
    assert.equal(usedTokens, 45_000);

    const evaluated = evaluateSubagentTokenBudget({
      budget: { soft: 64_000, hard: 100_000 },
      previousState: undefined,
      usedTokens,
      isActive: true,
    });
    assert.equal(evaluated.nextState.usedTokens, 45_000);
    assert.equal(evaluated.nextState.softWarningIssued, false);
    assert.equal(evaluated.nextState.hardLimitTriggered, false);
    assert.equal(evaluated.shouldEmitSoftWarning, false);
    assert.equal(evaluated.shouldTriggerHardLimit, false);

    // Multi-step turn: single-step tokenUsage has 80_000 uncached tokens while cumulative
    // turnTokenUsage has 795_000 cached tokens; must not subtract cumulative cache from step input.
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: {
          usedTokens: 100_000,
          inputTokens: 95_000,
          cachedInputTokens: 20_000,
          outputTokens: 5_000,
          updatedAt: "2026-11-22T17:00:00.000Z",
        },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "partial",
          inputTokens: 800_000,
          cachedInputTokens: 795_000,
          outputTokens: 1_000,
          hasSubagents: false,
        },
      }),
      80_000,
    );

    // Same-turn totals where turnTokenUsage omits cachedInputTokens while tokenUsage includes it.
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage,
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 830_000,
          outputTokens: 15_000,
          hasSubagents: false,
        },
      }),
      45_000,
    );

    // Multi-step turn where turnTokenUsage omits cachedInputTokens on different totals must not
    // borrow step-level tokenUsage.cachedInputTokens.
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: {
          usedTokens: 100_000,
          inputTokens: 95_000,
          cachedInputTokens: 80_000,
          outputTokens: 5_000,
          updatedAt: "2026-11-22T17:00:00.000Z",
        },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "partial",
          inputTokens: 50_000,
          outputTokens: 5_000,
          hasSubagents: false,
        },
      }),
      55_000,
    );
  });

  it("extractProviderTurnTokens borrows turnTokenUsage.cachedInputTokens for matching ACP tokenUsage totals", () => {
    const turnTokenUsage = {
      usageScope: "main_agent" as const,
      usageStatus: "complete" as const,
      inputTokens: 830_000,
      cachedInputTokens: 800_000,
      outputTokens: 15_000,
      hasSubagents: false,
    };
    const usedTokens = extractProviderTurnTokens({
      tokenUsage: {
        usedTokens: 845_000,
        inputTokens: 830_000,
        outputTokens: 15_000,
        updatedAt: "2026-11-22T17:00:00.000Z",
      },
      turnTokenUsage,
    });
    assert.equal(usedTokens, 45_000);
    const evaluated = evaluateSubagentTokenBudget({
      budget: { soft: 64_000, hard: 100_000 },
      previousState: undefined,
      usedTokens,
      isActive: true,
    });
    assert.equal(evaluated.nextState.hardLimitTriggered, false);
  });

  it("extractProviderTurnTokens borrows turnTokenUsage.cachedInputTokens for zeroed ACP tokenUsage breakdowns", () => {
    const turnTokenUsage = {
      usageScope: "main_agent" as const,
      usageStatus: "complete" as const,
      inputTokens: 830_000,
      cachedInputTokens: 800_000,
      outputTokens: 15_000,
      hasSubagents: false,
    };
    const usedTokens = extractProviderTurnTokens({
      tokenUsage: {
        usedTokens: 845_000,
        inputTokens: 0,
        outputTokens: 0,
        updatedAt: "2026-11-22T17:00:00.000Z",
      },
      turnTokenUsage,
    });
    assert.equal(usedTokens, 45_000);
    const evaluated = evaluateSubagentTokenBudget({
      budget: { soft: 64_000, hard: 100_000 },
      previousState: undefined,
      usedTokens,
      isActive: true,
    });
    assert.equal(evaluated.nextState.hardLimitTriggered, false);
  });

  it("extractProviderTurnTokens does not subtract cumulative turnTokenUsage.cachedInputTokens from non-matching multi-step tokenUsage", () => {
    assert.equal(
      extractProviderTurnTokens({
        tokenUsage: {
          usedTokens: 100_000,
          inputTokens: 95_000,
          outputTokens: 5_000,
          updatedAt: "2026-11-22T17:00:00.000Z",
        },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "partial",
          inputTokens: 800_000,
          cachedInputTokens: 795_000,
          outputTokens: 1_000,
          hasSubagents: false,
        },
      }),
      100_000,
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

    // Jumping straight past both soft and hard triggers only hard interrupt (no soft steer race).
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
    assert.isFalse(jumpBoth.shouldEmitSoftWarning);
    assert.isTrue(jumpBoth.shouldTriggerHardLimit);

    // Terminal task never emits a soft wrap-up steer or triggers a hard interrupt,
    // while still recording softWarningIssued for analytics.
    const terminalSoft = evaluateSubagentTokenBudget({
      budget: { soft: 1_000, hard: 2_000 },
      previousState: undefined,
      usedTokens: 1_500,
      isActive: false,
    });
    assert.deepEqual(terminalSoft.nextState, {
      usedTokens: 1_500,
      softWarningIssued: true,
      hardLimitTriggered: false,
    });
    assert.isFalse(terminalSoft.shouldEmitSoftWarning);
    assert.isFalse(terminalSoft.shouldTriggerHardLimit);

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
    assert.isFalse(terminal.shouldEmitSoftWarning);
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

        // Jumping straight across both soft and hard fires only hard interrupt (no soft steer race).
        assert.equal(softWarnings.length, 0);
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
    "makeSubagentTokenBudgetGuard suppresses soft wrap-up steers on terminal turns and inactive tasks",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:parent-terminal-soft");
        const childThreadId = ThreadId.make("thread:child-terminal-soft");
        const taskId = NodeId.make("node:task-terminal-soft");
        const taskRef = yield* Ref.make<OrchestrationV2Subagent>(
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            tokenBudget: { soft: 1_000, hard: 4_000 },
          }),
        );
        const softWarningsRef = yield* Ref.make<Array<SubagentTokenBudgetSoftWarning>>([]);
        const childRecords: SubagentTokenBudgetChildRecords = {
          thread: { forkedFrom: { type: "node", nodeId: taskId } },
          runs: [
            makeRun({
              id: RunId.make("run:terminal-soft"),
              threadId: childThreadId,
              rootNodeId: NodeId.make("node:run-terminal-soft"),
              activeAttemptId: RunAttemptId.make("attempt:terminal-soft"),
            }),
          ],
          messages: [],
          attempts: [
            {
              id: RunAttemptId.make("attempt:terminal-soft"),
              runId: RunId.make("run:terminal-soft"),
              providerTurnId: ProviderTurnId.make("turn:terminal-soft"),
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
          interruptChild: () => Effect.void,
        });

        // Case 1: task is still marked running, but the provider-turn.updated is terminal ("completed").
        yield* guard.handleProviderTurnUpdated({
          sequence: 1,
          commandId: CommandId.make("command:terminal-soft:1"),
          event: {
            id: EventId.make("event:terminal-soft:1"),
            type: "provider-turn.updated",
            threadId: childThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeProviderTurn({
              id: ProviderTurnId.make("turn:terminal-soft"),
              status: "completed",
              completedAt: now,
              tokenUsage: { usedTokens: 1_500, updatedAt: "2026-11-22T17:00:01.000Z" },
            }),
          },
        });
        assert.equal((yield* Ref.get(softWarningsRef)).length, 0);
        assert.deepEqual((yield* Ref.get(taskRef)).tokenBudgetState, {
          usedTokens: 1_500,
          softWarningIssued: true,
          hardLimitTriggered: false,
        });

        // Case 2: task is already completed ("!isActive") and receives a late running-turn tick crossing soft.
        yield* Ref.update(taskRef, (task) => ({
          ...task,
          status: "completed" as const,
          tokenBudgetState: undefined,
        }));
        yield* guard.handleProviderTurnUpdated({
          sequence: 2,
          commandId: CommandId.make("command:terminal-soft:2"),
          event: {
            id: EventId.make("event:terminal-soft:2"),
            type: "provider-turn.updated",
            threadId: childThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeProviderTurn({
              id: ProviderTurnId.make("turn:terminal-soft"),
              status: "running",
              tokenUsage: { usedTokens: 1_600, updatedAt: "2026-11-22T17:00:02.000Z" },
            }),
          },
        });
        assert.equal((yield* Ref.get(softWarningsRef)).length, 0);
        assert.deepEqual((yield* Ref.get(taskRef)).tokenBudgetState, {
          usedTokens: 1_600,
          softWarningIssued: true,
          hardLimitTriggered: false,
        });
      }),
  );

  it.effect(
    "makeSubagentTokenBudgetGuard enforces cumulative turnTokenUsage and dispatches soft warnings outside the parent lock",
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
            tokenBudget: { soft: 1_000, hard: 4_000 },
          }),
        );
        const softWarningsRef = yield* Ref.make<Array<SubagentTokenBudgetSoftWarning>>([]);
        const lockHeldRef = yield* Ref.make(false);
        const softWarningSawLockRef = yield* Ref.make<Array<boolean>>([]);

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
          withParentLock: (_parentId, effect) =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                yield* Ref.set(lockHeldRef, true);
                const result = yield* effect;
                yield* Ref.set(lockHeldRef, false);
                return result;
              }),
            ),
          loadParentSubagents: () => Ref.get(taskRef).pipe(Effect.map((task) => [task])),
          loadChildTokenRecords: () => Effect.succeed(childRecords),
          writeSubagentUpdated: (_parentId, updated) => Ref.set(taskRef, updated),
          onSoftWarning: (warning) =>
            Ref.get(lockHeldRef).pipe(
              Effect.tap((held) => Ref.update(softWarningSawLockRef, (items) => [...items, held])),
              Effect.andThen(Ref.update(softWarningsRef, (items) => [...items, warning])),
            ),
          interruptChild: () => Effect.void,
        });

        const turnEvent = (sequence: number): OrchestrationV2StoredEvent => ({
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
              // Context fill alone stays under the soft limit; cumulative spend exceeds it.
              tokenUsage: { usedTokens: 400, updatedAt: "2026-11-22T17:00:01.000Z" },
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "partial",
                inputTokens: 1_100,
                outputTokens: 500,
                hasSubagents: false,
              },
            }),
          },
        });

        yield* guard.handleProviderTurnUpdated(turnEvent(1));
        // Re-delivering the same turn at the same spend must not re-fire the warning.
        yield* guard.handleProviderTurnUpdated(turnEvent(2));

        const softWarnings = yield* Ref.get(softWarningsRef);
        const sawLock = yield* Ref.get(softWarningSawLockRef);
        const finalTask = yield* Ref.get(taskRef);

        assert.equal(softWarnings.length, 1);
        assert.equal(softWarnings[0]?.usedTokens, 1_600);
        // The steer runs after the parent lock is released so it can re-enter it.
        assert.deepEqual(sawLock, [false]);
        assert.deepEqual(finalTask.tokenBudgetState, {
          usedTokens: 1_600,
          softWarningIssued: true,
          hardLimitTriggered: false,
        });
      }),
  );

  it("initialSubagentTokenBudgetState carries a resumed source's spend only under the same ceiling", () => {
    const source = makeSubagent({
      tokenBudget: { soft: 2_000, hard: 6_000 },
      tokenBudgetState: { usedTokens: 2_400, softWarningIssued: true, hardLimitTriggered: true },
    });
    assert.deepEqual(initialSubagentTokenBudgetState({ soft: 2_000, hard: 6_000 }, source), {
      usedTokens: 2_400,
      softWarningIssued: true,
      hardLimitTriggered: false,
    });
    assert.equal(carriedSubagentTokens({ soft: 2_000, hard: 6_000 }, source), 2_400);
    // A different explicit ceiling starts the lineage fresh.
    assert.deepEqual(
      initialSubagentTokenBudgetState({ soft: 500, hard: 900 }, source),
      INITIAL_SUBAGENT_TOKEN_BUDGET_STATE,
    );
    assert.equal(carriedSubagentTokens({ soft: 500, hard: 900 }, source), 0);
    assert.deepEqual(
      initialSubagentTokenBudgetState({ soft: 2_000, hard: 6_000 }, undefined),
      INITIAL_SUBAGENT_TOKEN_BUDGET_STATE,
    );
    assert.deepEqual(
      initialSubagentTokenBudgetState(
        { soft: 2_000, hard: 6_000 },
        makeSubagent({ tokenBudget: { soft: 2_000, hard: 6_000 } }),
      ),
      INITIAL_SUBAGENT_TOKEN_BUDGET_STATE,
    );
  });

  it.effect(
    "makeSubagentTokenBudgetGuard accumulates resumed lineage spend across hops unless the budget is overridden",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:parent");
        const lineageBudget = { soft: 2_000, hard: 6_000 };
        const tasksRef = yield* Ref.make(new Map<NodeId, OrchestrationV2Subagent>());
        const softWarningsRef = yield* Ref.make<Array<SubagentTokenBudgetSoftWarning>>([]);
        const hardInterruptsRef = yield* Ref.make<Array<SubagentTokenBudgetHardInterrupt>>([]);
        const putTask = (task: OrchestrationV2Subagent) =>
          Ref.update(tasksRef, (map) => new Map(map).set(task.id, task));
        const taskOnChild = (childThreadId: ThreadId) =>
          Ref.get(tasksRef).pipe(
            Effect.map((map) => [...map.values()].filter((t) => t.childThreadId === childThreadId)),
          );

        const guard = makeSubagentTokenBudgetGuard({
          appOwnedSubagentParentThreadId: () => Effect.succeed(parentThreadId),
          withParentLock: (_parentId, effect) => effect,
          loadParentSubagents: (_parentId, childThreadId) => taskOnChild(childThreadId),
          loadChildTokenRecords: (childThreadId) =>
            taskOnChild(childThreadId).pipe(
              Effect.map((tasks): SubagentTokenBudgetChildRecords => ({
                thread: { forkedFrom: { type: "node", nodeId: tasks[0]!.id } },
                runs: [
                  makeRun({
                    id: RunId.make(`run:${childThreadId}`),
                    threadId: childThreadId,
                    rootNodeId: NodeId.make(`node:run:${childThreadId}`),
                    activeAttemptId: RunAttemptId.make(`attempt:${childThreadId}`),
                  }),
                ],
                messages: [],
                attempts: [],
                providerTurns: [],
              })),
            ),
          loadResumeSourceTask: (_parentId, taskId) =>
            Ref.get(tasksRef).pipe(Effect.map((map) => map.get(taskId))),
          writeSubagentUpdated: (_parentId, updated) => putTask(updated),
          onSoftWarning: (warning) => Ref.update(softWarningsRef, (items) => [...items, warning]),
          interruptChild: (interrupt) =>
            Ref.update(hardInterruptsRef, (items) => [...items, interrupt]),
        });

        let sequence = 0;
        const tick = (childThreadId: ThreadId, usedTokens: number) => {
          sequence += 1;
          return guard.handleProviderTurnUpdated({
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
                id: ProviderTurnId.make(`turn:${childThreadId}`),
                nodeId: NodeId.make(`node:run:${childThreadId}`),
                tokenUsage: { usedTokens, updatedAt: "2026-11-22T17:00:01.000Z" },
              }),
            },
          });
        };
        // Mirrors the decider: a resume under the same ceiling seeds the source's spend.
        const startHop = (
          n: number,
          tokenBudget: { readonly soft: number; readonly hard: number },
          resumedFromTaskId?: NodeId,
        ) =>
          Effect.gen(function* () {
            const taskId = NodeId.make(`node:hop-${n}`);
            const childThreadId = ThreadId.make(`thread:hop-${n}`);
            const source =
              resumedFromTaskId === undefined
                ? undefined
                : (yield* Ref.get(tasksRef)).get(resumedFromTaskId);
            const inherits =
              source?.tokenBudgetState !== undefined &&
              source.tokenBudget?.soft === tokenBudget.soft &&
              source.tokenBudget?.hard === tokenBudget.hard;
            yield* putTask(
              makeSubagent({
                id: taskId,
                threadId: parentThreadId,
                childThreadId,
                tokenBudget,
                tokenBudgetState: inherits
                  ? {
                      usedTokens: source!.tokenBudgetState!.usedTokens,
                      softWarningIssued: source!.tokenBudgetState!.softWarningIssued,
                      hardLimitTriggered: false,
                    }
                  : { usedTokens: 0, softWarningIssued: false, hardLimitTriggered: false },
                ...(resumedFromTaskId === undefined ? {} : { resumedFromTaskId }),
              }),
            );
            return { taskId, childThreadId };
          });
        const failHop = (taskId: NodeId) =>
          Ref.update(tasksRef, (map) =>
            new Map(map).set(taskId, { ...map.get(taskId)!, status: "failed" }),
          );

        const hop1 = yield* startHop(1, lineageBudget);
        yield* tick(hop1.childThreadId, 1_500);
        yield* failHop(hop1.taskId);

        // Hop 2 spends only 600 itself, but the lineage total (2_100) crosses soft.
        const hop2 = yield* startHop(2, lineageBudget, hop1.taskId);
        yield* tick(hop2.childThreadId, 600);
        yield* tick(hop2.childThreadId, 900);
        yield* failHop(hop2.taskId);

        // Hop 3 trips hard at total spend (2_400 carried + 3_600 = 6_000).
        const hop3 = yield* startHop(3, lineageBudget, hop2.taskId);
        yield* tick(hop3.childThreadId, 3_600);

        // An explicit, different ceiling on a resume starts fresh.
        const hop4 = yield* startHop(4, { soft: 500, hard: 900 }, hop1.taskId);
        yield* tick(hop4.childThreadId, 600);

        const tasks = yield* Ref.get(tasksRef);
        const softWarnings = yield* Ref.get(softWarningsRef);
        const hardInterrupts = yield* Ref.get(hardInterruptsRef);
        assert.deepEqual(
          softWarnings.map((warning) => [warning.taskId, warning.usedTokens, warning.softLimit]),
          [
            [hop2.taskId, 2_100, 2_000],
            [hop4.taskId, 600, 500],
          ],
        );
        assert.deepEqual(
          hardInterrupts.map((interrupt) => [interrupt.taskId, interrupt.usedTokens]),
          [[hop3.taskId, 6_000]],
        );
        assert.deepEqual(tasks.get(hop1.taskId)?.tokenBudgetState?.usedTokens, 1_500);
        assert.deepEqual(tasks.get(hop2.taskId)?.tokenBudgetState, {
          usedTokens: 2_400,
          softWarningIssued: true,
          hardLimitTriggered: false,
        });
        assert.deepEqual(tasks.get(hop3.taskId)?.tokenBudgetState, {
          usedTokens: 6_000,
          softWarningIssued: true,
          hardLimitTriggered: true,
        });
        assert.deepEqual(tasks.get(hop3.taskId)?.tokenBudget, lineageBudget);
        assert.deepEqual(tasks.get(hop4.taskId)?.tokenBudgetState, {
          usedTokens: 600,
          softWarningIssued: true,
          hardLimitTriggered: false,
        });
      }),
  );

  it.effect(
    "makeSubagentTokenBudgetGuard deduplicates token accounting when failover or continuation subagent entries share a childThreadId",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:parent-shared-child");
        const sharedChildId = ThreadId.make("thread:shared-child-budget");
        const task1Id = NodeId.make("node:shared-task-1");
        const task2Id = NodeId.make("node:shared-task-2");
        const run1Id = RunId.make("run:shared-1");
        const run2Id = RunId.make("run:shared-2");
        const turn1Id = ProviderTurnId.make("turn:shared-1");
        const turn2Id = ProviderTurnId.make("turn:shared-2");

        const tasksRef = yield* Ref.make<Array<OrchestrationV2Subagent>>([
          makeSubagent({
            id: task1Id,
            threadId: parentThreadId,
            childThreadId: sharedChildId,
            status: "running",
            tokenBudget: { soft: 1_000, hard: 2_000 },
            updatedAt: DateTime.makeUnsafe("2026-11-22T17:00:00.000Z"),
          }),
          makeSubagent({
            id: task2Id,
            threadId: parentThreadId,
            childThreadId: sharedChildId,
            status: "running",
            tokenBudget: { soft: 1_000, hard: 2_000 },
            updatedAt: DateTime.makeUnsafe("2026-11-22T17:01:00.000Z"),
          }),
        ]);
        const updatesRef = yield* Ref.make<Array<OrchestrationV2Subagent>>([]);
        const softWarningsRef = yield* Ref.make<Array<SubagentTokenBudgetSoftWarning>>([]);
        const hardInterruptsRef = yield* Ref.make<Array<SubagentTokenBudgetHardInterrupt>>([]);

        const childRecords: SubagentTokenBudgetChildRecords = {
          thread: { forkedFrom: { type: "node", nodeId: task1Id } },
          runs: [
            makeRun({
              id: run1Id,
              threadId: sharedChildId,
              rootNodeId: NodeId.make("node:run-shared-1"),
              activeAttemptId: RunAttemptId.make("attempt:shared-1"),
            }),
          ],
          messages: [],
          attempts: [
            {
              id: RunAttemptId.make("attempt:shared-1"),
              runId: run1Id,
              providerTurnId: turn1Id,
            },
          ],
          providerTurns: [],
        };

        const guard = makeSubagentTokenBudgetGuard({
          appOwnedSubagentParentThreadId: () => Effect.succeed(parentThreadId),
          withParentLock: (_parentId, effect) => effect,
          loadParentSubagents: () => Ref.get(tasksRef),
          loadChildTokenRecords: () => Effect.succeed(childRecords),
          loadResumeSourceTask: (_parentId, sourceId) =>
            Ref.get(tasksRef).pipe(Effect.map((list) => list.find((t) => t.id === sourceId))),
          writeSubagentUpdated: (_parentId, updated) =>
            Ref.update(tasksRef, (list) =>
              list.map((entry) => (entry.id === updated.id ? updated : entry)),
            ).pipe(Effect.andThen(Ref.update(updatesRef, (list) => [...list, updated]))),
          onSoftWarning: (warning) => Ref.update(softWarningsRef, (list) => [...list, warning]),
          interruptChild: (interrupt) =>
            Ref.update(hardInterruptsRef, (list) => [...list, interrupt]),
        });

        // Tick 1: crosses soft ceiling -> must update and warn ONCE, not twice.
        yield* guard.handleProviderTurnUpdated({
          sequence: 1,
          commandId: CommandId.make("command:shared-tick-1"),
          event: {
            id: EventId.make("event:shared-tick-1"),
            type: "provider-turn.updated",
            threadId: sharedChildId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeProviderTurn({
              id: turn1Id,
              runAttemptId: RunAttemptId.make("attempt:shared-1"),
              nodeId: NodeId.make("node:run-shared-1"),
              tokenUsage: { usedTokens: 1_200, updatedAt: "2026-11-22T17:01:05.000Z" },
            }),
          },
        });
        assert.equal((yield* Ref.get(updatesRef)).length, 1);
        assert.equal((yield* Ref.get(softWarningsRef)).length, 1);

        // Tick 2: crosses hard ceiling -> must interrupt ONCE, not twice.
        yield* guard.handleProviderTurnUpdated({
          sequence: 2,
          commandId: CommandId.make("command:shared-tick-2"),
          event: {
            id: EventId.make("event:shared-tick-2"),
            type: "provider-turn.updated",
            threadId: sharedChildId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeProviderTurn({
              id: turn1Id,
              runAttemptId: RunAttemptId.make("attempt:shared-1"),
              nodeId: NodeId.make("node:run-shared-1"),
              tokenUsage: { usedTokens: 2_100, updatedAt: "2026-11-22T17:01:10.000Z" },
            }),
          },
        });
        assert.equal((yield* Ref.get(hardInterruptsRef)).length, 1);

        // Part B: resumedFromTaskId on the SAME childThreadId must not double-count overlapping turns.
        const resumeChildId = ThreadId.make("thread:same-child-resume");
        const resumeSrcId = NodeId.make("node:same-child-src");
        const resumeDstId = NodeId.make("node:same-child-dst");
        const resumeSrcTask = makeSubagent({
          id: resumeSrcId,
          threadId: parentThreadId,
          childThreadId: resumeChildId,
          status: "failed",
          tokenBudget: { soft: 1_500, hard: 2_500 },
          tokenBudgetState: {
            usedTokens: 1_000,
            softWarningIssued: false,
            hardLimitTriggered: false,
          },
          updatedAt: DateTime.makeUnsafe("2026-11-22T17:02:00.000Z"),
        });
        const resumeDstTask = makeSubagent({
          id: resumeDstId,
          threadId: parentThreadId,
          childThreadId: resumeChildId,
          resumedFromTaskId: resumeSrcId,
          status: "running",
          tokenBudget: { soft: 1_500, hard: 2_500 },
          tokenBudgetState: {
            usedTokens: 1_000,
            softWarningIssued: false,
            hardLimitTriggered: false,
          },
          updatedAt: DateTime.makeUnsafe("2026-11-22T17:03:00.000Z"),
        });
        const resumeTasksRef = yield* Ref.make<Array<OrchestrationV2Subagent>>([
          resumeSrcTask,
          resumeDstTask,
        ]);
        const resumeSoftRef = yield* Ref.make<Array<SubagentTokenBudgetSoftWarning>>([]);
        const resumeChildRecords: SubagentTokenBudgetChildRecords = {
          thread: { forkedFrom: { type: "node", nodeId: resumeDstId } },
          runs: [
            makeRun({
              id: run1Id,
              threadId: resumeChildId,
              rootNodeId: NodeId.make("node:resume-run-1"),
              activeAttemptId: RunAttemptId.make("attempt:resume-1"),
            }),
            makeRun({
              id: run2Id,
              threadId: resumeChildId,
              rootNodeId: NodeId.make("node:resume-run-2"),
              activeAttemptId: RunAttemptId.make("attempt:resume-2"),
            }),
          ],
          messages: [],
          attempts: [
            {
              id: RunAttemptId.make("attempt:resume-1"),
              runId: run1Id,
              providerTurnId: turn1Id,
            },
            {
              id: RunAttemptId.make("attempt:resume-2"),
              runId: run2Id,
              providerTurnId: turn2Id,
            },
          ],
          providerTurns: [
            makeProviderTurn({
              id: turn1Id,
              runAttemptId: RunAttemptId.make("attempt:resume-1"),
              nodeId: NodeId.make("node:resume-run-1"),
              status: "failed",
              tokenUsage: { usedTokens: 1_000, updatedAt: "2026-11-22T17:02:05.000Z" },
            }),
          ],
        };
        const resumeGuard = makeSubagentTokenBudgetGuard({
          appOwnedSubagentParentThreadId: () => Effect.succeed(parentThreadId),
          withParentLock: (_parentId, effect) => effect,
          loadParentSubagents: () => Ref.get(resumeTasksRef),
          loadChildTokenRecords: () => Effect.succeed(resumeChildRecords),
          loadResumeSourceTask: (_parentId, sourceId) =>
            Ref.get(resumeTasksRef).pipe(Effect.map((list) => list.find((t) => t.id === sourceId))),
          writeSubagentUpdated: (_parentId, updated) =>
            Ref.update(resumeTasksRef, (list) =>
              list.map((entry) => (entry.id === updated.id ? updated : entry)),
            ),
          onSoftWarning: (warning) => Ref.update(resumeSoftRef, (list) => [...list, warning]),
          interruptChild: () => Effect.void,
        });

        yield* resumeGuard.handleProviderTurnUpdated({
          sequence: 3,
          commandId: CommandId.make("command:same-child-resume-tick"),
          event: {
            id: EventId.make("event:same-child-resume-tick"),
            type: "provider-turn.updated",
            threadId: resumeChildId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeProviderTurn({
              id: turn2Id,
              runAttemptId: RunAttemptId.make("attempt:resume-2"),
              nodeId: NodeId.make("node:resume-run-2"),
              tokenUsage: { usedTokens: 400, updatedAt: "2026-11-22T17:03:05.000Z" },
            }),
          },
        });
        const updatedResumeDst = (yield* Ref.get(resumeTasksRef)).find(
          (entry) => entry.id === resumeDstId,
        );
        assert.equal(updatedResumeDst?.tokenBudgetState?.usedTokens, 1_400);
        assert.equal((yield* Ref.get(resumeSoftRef)).length, 0);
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
