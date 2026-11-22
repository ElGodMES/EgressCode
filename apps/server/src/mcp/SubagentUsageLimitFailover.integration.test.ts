import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  type AgentRole,
  type AgentRoleAssignments,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@egresscode/contracts";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@egresscode/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readTeamScratchpadNotes, teamScratchpadScope } from "../teamScratchpadStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const codexDriver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: codexInstanceId,
    driver: codexDriver,
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T12:00:00.000Z",
    models: [
      {
        slug: "gpt-6.2-sol",
        name: "GPT 6.2 Sol",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      {
        slug: "gpt-6.2-astra",
        name: "GPT 6.2 Astra",
        isCustom: false,
        isDefault: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: claudeInstanceId,
    driver: claudeDriver,
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T12:00:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      {
        slug: "claude-opus-4-7",
        name: "Claude Opus 4.7",
        isCustom: false,
        isDefault: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

interface RecordedTurn {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
}

function makeMockAdapter(
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  defaultModel: string,
  cwd: string,
  turns: Array<RecordedTurn>,
  omitNativeThreadRef?: (threadId: ThreadId) => boolean,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: defaultModel,
            capabilities: ClaudeProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef:
                omitNativeThreadRef?.(threadId) === true
                  ? null
                  : {
                      driver,
                      nativeId: `native:${instanceId}:${threadId}`,
                      strength: "strong",
                    },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              turns.push({ driver, instanceId, turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
}

function makeHarness(
  name: string,
  cwd: string,
  turns: Array<RecordedTurn>,
  omitNativeThreadRef?: (threadId: ThreadId) => boolean,
) {
  const codexAdapter = makeMockAdapter(
    codexInstanceId,
    codexDriver,
    "gpt-6.2-sol",
    cwd,
    turns,
    omitNativeThreadRef,
  );
  const claudeAdapter = makeMockAdapter(
    claudeInstanceId,
    claudeDriver,
    "claude-sonnet-4-6",
    cwd,
    turns,
    omitNativeThreadRef,
  );
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(cwd, `${cwd}/.ec-${name}`).pipe(
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  );
  const layerProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(providers),
    refreshInstance: () => Effect.succeed(providers),
  });
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters([codexAdapter, claudeAdapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry({ name }, layerAdapters, {
    databaseLayer: layerDatabase,
    runEffectWorker: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(layerProviderRegistry, layerConfig, NodeServices.layer, NodeCrypto.layer),
    ),
  );
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    ),
  );
  const sweeps = new Map<string, Effect.Effect<void>>();
  const layerRecovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(jobName: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(jobName, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
        ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
        ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
      ),
    ),
  );
  const layer = Layer.mergeAll(
    OrchestratorMcpService.layer.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    ),
    layerRecovery,
    layerConfig,
    NodeServices.layer,
  ).pipe(
    Layer.provideMerge(layerOrchestration),
    Layer.provide(
      Layer.mergeAll(
        layerAdapters,
        layerProviderRegistry,
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedNone,
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ServerSettings.layerTest(),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  return { layer, sweeps };
}

const teamRoles: ReadonlyArray<AgentRole> = [
  { id: "orchestrator", label: "Orchestrator" },
  {
    id: "coder",
    label: "Coder",
    fallbackModelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
  },
  {
    id: "reviewer",
    label: "Reviewer",
    fallbackModelSelection: { instanceId: claudeInstanceId, model: "claude-opus-4-7" },
  },
];

const sharedAssignments: AgentRoleAssignments = {
  orchestrator: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
  coder: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
  reviewer: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
};

it.effect(
  "retries a wait-mode delegated subagent on its role fallbackModelSelection on the same taskId",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("subagent-failover-wait");
      const turns: Array<RecordedTurn> = [];
      const { layer } = makeHarness("subagent-failover-wait", cwd, turns);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const parentThreadId = ThreadId.make("thread:failover-wait-parent");

        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-wait-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:failover-wait"),
          title: "Team Lead",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("configure-wait-parent"),
          threadId: parentThreadId,
          agentRoles: teamRoles,
          agentRoleAssignments: sharedAssignments,
        });
        const parentRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === parentThreadId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-wait-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-wait-parent"),
          text: "You are leading an agent team.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:failover-wait"),
          requestNamespace: "provider-session:failover-wait",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:failover-wait",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const codexChildRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId !== parentThreadId &&
            event.providerInstanceId === codexInstanceId &&
            event.payload.status === "running",
        );
        const childDispatched = yield* watch(
          (event) => event.type === "thread.created" && event.threadId !== parentThreadId,
        );
        const waitFiber = yield* service
          .delegateTask(scope, {
            task: "Fix the parser edge case.",
            role: "implementation",
            mode: "wait",
            clientRequestId: "wait-coder-task",
          })
          .pipe(Effect.forkScoped);

        yield* Fiber.join(childDispatched);
        yield* worker.drain();
        yield* Fiber.join(codexChildRunning);

        const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
        const task = parentProjection.subagents[0]!;
        const childThreadId = task.childThreadId!;
        const primaryTurn = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const primaryProviderTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const fallbackRunCreated = yield* watch(
          (event) =>
            event.type === "run.created" &&
            event.threadId === childThreadId &&
            event.providerInstanceId === claudeInstanceId,
        );
        const fallbackRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.providerInstanceId === claudeInstanceId &&
            event.payload.status === "running",
        );
        const now = yield* DateTime.now;
        yield* Queue.offerAll(primaryTurn.events, [
          {
            type: "provider_turn.updated",
            driver: codexDriver,
            providerTurn: { ...primaryProviderTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: codexDriver,
            providerThreadId: primaryProviderTurn.providerThreadId,
            providerTurnId: primaryProviderTurn.id,
            runOrdinal: primaryTurn.turn.runOrdinal,
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Codex usage limit reached.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
            },
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(fallbackRunCreated);
        yield* worker.drain();
        yield* Fiber.join(fallbackRunning);

        assert.isUndefined(waitFiber.pollUnsafe());

        const fallbackTurn = turns.find(
          (entry) => entry.turn.threadId === childThreadId && entry.instanceId === claudeInstanceId,
        )!;
        assert.equal(fallbackTurn.turn.modelSelection.model, "claude-sonnet-4-6");
        assert.include(fallbackTurn.turn.message.text, "Continue where you left off.");
        assert.include(fallbackTurn.turn.message.text, "Fix the parser edge case.");

        const childMidProjection = yield* orchestrator.getThreadProjection(childThreadId);
        const fallbackProviderTurn = childMidProjection.providerTurns.find(
          (candidate) => candidate.runAttemptId === fallbackTurn.turn.attemptId,
        )!;
        const fallbackWaiting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === fallbackTurn.turn.runId &&
            event.payload.status === "waiting",
        );
        const taskFinalized = yield* watch(
          (event) =>
            event.type === "subagent.updated" &&
            event.threadId === parentThreadId &&
            event.payload.id === task.id &&
            event.payload.result !== null,
        );
        yield* Queue.offerAll(fallbackTurn.events, [
          {
            type: "turn_item.updated",
            driver: claudeDriver,
            turnItem: {
              id: TurnItemId.make("item:fallback-coder-answer"),
              threadId: childThreadId,
              runId: fallbackTurn.turn.runId,
              nodeId: fallbackTurn.turn.rootNodeId,
              providerThreadId: fallbackProviderTurn.providerThreadId,
              providerTurnId: fallbackProviderTurn.id,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: PositiveInt.make(1),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make("message:fallback-coder-answer"),
              text: "Implemented parser fix on Claude fallback.",
              streaming: false,
            },
          },
          {
            type: "provider_turn.updated",
            driver: claudeDriver,
            providerTurn: { ...fallbackProviderTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: claudeDriver,
            providerThreadId: fallbackProviderTurn.providerThreadId,
            providerTurnId: fallbackProviderTurn.id,
            runOrdinal: fallbackTurn.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(fallbackWaiting);
        yield* worker.drain();
        yield* Fiber.join(taskFinalized);
        yield* worker.drain();

        const result = yield* Fiber.join(waitFiber);
        assert.equal(result.taskId, task.id);
        assert.equal(result.status, "completed");
        assert.equal(result.providerInstanceId, claudeInstanceId);
        assert.equal(result.model, "claude-sonnet-4-6");
        assert.equal(result.summary, "Implemented parser fix on Claude fallback.");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "retries an async subagent with omitted role via prompt hint, logs timeline + scratchpad notices, and avoids choice cards or premature failure wakes",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("subagent-failover-async");
      const turns: Array<RecordedTurn> = [];
      const { layer, sweeps } = makeHarness("subagent-failover-async", cwd, turns);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const parentThreadId = ThreadId.make("thread:failover-async-parent");

        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-async-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:failover-async"),
          title: "Team Lead",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("configure-async-parent"),
          threadId: parentThreadId,
          agentRoles: teamRoles,
          agentRoleAssignments: sharedAssignments,
        });
        const parentRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === parentThreadId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-async-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-async-parent"),
          text: "You are leading an agent team.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:failover-async"),
          requestNamespace: "provider-session:failover-async",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:failover-async",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const codexChildRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId !== parentThreadId &&
            event.providerInstanceId === codexInstanceId &&
            event.payload.status === "running",
        );
        const launched = yield* service.delegateTask(scope, {
          task: "Team Reviewer: inspect the diff for regressions.",
          target: { providerInstanceId: codexInstanceId, model: "gpt-6.2-sol" },
          mode: "async",
          clientRequestId: "async-reviewer-task",
        });
        yield* worker.drain();
        yield* Fiber.join(codexChildRunning);

        const childThreadId = launched.childThreadId!;
        const primaryTurn = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const primaryProviderTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const fallbackRunCreated = yield* watch(
          (event) =>
            event.type === "run.created" &&
            event.threadId === childThreadId &&
            event.providerInstanceId === claudeInstanceId,
        );
        const fallbackRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.providerInstanceId === claudeInstanceId &&
            event.payload.status === "running",
        );
        const now = yield* DateTime.now;
        yield* Queue.offerAll(primaryTurn.events, [
          {
            type: "provider_turn.updated",
            driver: codexDriver,
            providerTurn: { ...primaryProviderTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: codexDriver,
            providerThreadId: primaryProviderTurn.providerThreadId,
            providerTurnId: primaryProviderTurn.id,
            runOrdinal: primaryTurn.turn.runOrdinal,
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Codex usage limit reached.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
            },
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(fallbackRunCreated);
        yield* worker.drain();
        yield* Fiber.join(fallbackRunning);
        yield* sweep;

        const parentAfterFailover = yield* orchestrator.getThreadProjection(parentThreadId);
        const parentTaskAfterFailover = parentAfterFailover.subagents[0]!;
        assert.isNull(parentTaskAfterFailover.result);
        assert.equal(parentTaskAfterFailover.status, "running");
        assert.equal(parentAfterFailover.messages.filter((m) => m.role === "user").length, 1);

        const childAfterFailover = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          childAfterFailover.runtimeRequests.filter((req) => req.status === "pending"),
          [],
        );
        const failoverNotice = childAfterFailover.turnItems.find(
          (item) => item.type === "system_notice" && item.title === "Usage limit failover",
        );
        assert.isDefined(failoverNotice);
        if (failoverNotice?.type === "system_notice") {
          assert.include(failoverNotice.message, "Reviewer");
          assert.include(failoverNotice.message, "claudeAgent/claude-opus-4-7");
        }

        const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
        const scratchpad = yield* readTeamScratchpadNotes(scratchpadScope);
        assert.isTrue(scratchpad.exists);
        assert.include(scratchpad.notes, "Usage limit failover (Reviewer)");
        assert.include(scratchpad.notes, "claudeAgent/claude-opus-4-7");
        assert.include(scratchpad.notes, launched.taskId);

        const runningStatus = yield* service.taskStatus(scope, launched.taskId);
        assert.equal(runningStatus.status, "running");
        assert.equal(runningStatus.workState, "working");
        assert.equal(runningStatus.providerInstanceId, claudeInstanceId);
        assert.equal(runningStatus.model, "claude-opus-4-7");

        const fallbackTurn = turns.find(
          (entry) => entry.turn.threadId === childThreadId && entry.instanceId === claudeInstanceId,
        )!;
        const fallbackProviderTurn = childAfterFailover.providerTurns.find(
          (candidate) => candidate.runAttemptId === fallbackTurn.turn.attemptId,
        )!;
        const fallbackWaiting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === fallbackTurn.turn.runId &&
            event.payload.status === "waiting",
        );
        const taskFinalized = yield* watch(
          (event) =>
            event.type === "subagent.updated" &&
            event.threadId === parentThreadId &&
            event.payload.id === launched.taskId &&
            event.payload.result !== null,
        );
        yield* Queue.offerAll(fallbackTurn.events, [
          {
            type: "turn_item.updated",
            driver: claudeDriver,
            turnItem: {
              id: TurnItemId.make("item:fallback-reviewer-answer"),
              threadId: childThreadId,
              runId: fallbackTurn.turn.runId,
              nodeId: fallbackTurn.turn.rootNodeId,
              providerThreadId: fallbackProviderTurn.providerThreadId,
              providerTurnId: fallbackProviderTurn.id,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: PositiveInt.make(1),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make("message:fallback-reviewer-answer"),
              text: "LGTM from fallback reviewer.",
              streaming: false,
            },
          },
          {
            type: "provider_turn.updated",
            driver: claudeDriver,
            providerTurn: { ...fallbackProviderTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: claudeDriver,
            providerThreadId: fallbackProviderTurn.providerThreadId,
            providerTurnId: fallbackProviderTurn.id,
            runOrdinal: fallbackTurn.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(fallbackWaiting);
        yield* worker.drain();
        yield* Fiber.join(taskFinalized);
        yield* worker.drain();

        const completedStatus = yield* service.taskStatus(scope, launched.taskId);
        assert.equal(completedStatus.taskId, launched.taskId);
        assert.equal(completedStatus.status, "completed");
        assert.equal(completedStatus.summary, "LGTM from fallback reviewer.");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "caps automatic subagent usage-limit failover at one retry when the fallback model also hits a usage limit",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("subagent-failover-cap");
      const turns: Array<RecordedTurn> = [];
      const { layer, sweeps } = makeHarness("subagent-failover-cap", cwd, turns);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const parentThreadId = ThreadId.make("thread:failover-cap-parent");

        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-cap-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:failover-cap"),
          title: "Team Lead",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("configure-cap-parent"),
          threadId: parentThreadId,
          agentRoles: teamRoles,
          agentRoleAssignments: sharedAssignments,
        });
        const parentRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === parentThreadId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-cap-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-cap-parent"),
          text: "You are leading an agent team.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:failover-cap"),
          requestNamespace: "provider-session:failover-cap",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:failover-cap",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const codexChildRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId !== parentThreadId &&
            event.providerInstanceId === codexInstanceId &&
            event.payload.status === "running",
        );
        const childCreated = yield* watch(
          (event) => event.type === "thread.created" && event.threadId !== parentThreadId,
        );
        const waitFiber = yield* service
          .delegateTask(scope, {
            task: "Fix the loop cap case.",
            role: "implementation",
            mode: "wait",
            clientRequestId: "cap-coder-task",
          })
          .pipe(Effect.forkScoped);

        yield* Fiber.join(childCreated);
        yield* worker.drain();
        yield* Fiber.join(codexChildRunning);

        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const primaryTurn = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const primaryProviderTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const fallbackRunCreated = yield* watch(
          (event) =>
            event.type === "run.created" &&
            event.threadId === childThreadId &&
            event.providerInstanceId === claudeInstanceId,
        );
        const fallbackRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.providerInstanceId === claudeInstanceId &&
            event.payload.status === "running",
        );
        const now = yield* DateTime.now;
        yield* Queue.offerAll(primaryTurn.events, [
          {
            type: "provider_turn.updated",
            driver: codexDriver,
            providerTurn: { ...primaryProviderTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: codexDriver,
            providerThreadId: primaryProviderTurn.providerThreadId,
            providerTurnId: primaryProviderTurn.id,
            runOrdinal: primaryTurn.turn.runOrdinal,
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Codex usage limit reached.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
            },
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(fallbackRunCreated);
        yield* worker.drain();
        yield* Fiber.join(fallbackRunning);

        const fallbackTurn = turns.find(
          (entry) => entry.turn.threadId === childThreadId && entry.instanceId === claudeInstanceId,
        )!;
        const fallbackProviderTurn = (yield* orchestrator.getThreadProjection(
          childThreadId,
        )).providerTurns.find(
          (candidate) => candidate.runAttemptId === fallbackTurn.turn.attemptId,
        )!;
        const taskFinalized = yield* watch(
          (event) =>
            event.type === "subagent.updated" &&
            event.threadId === parentThreadId &&
            event.payload.id === task.id &&
            event.payload.result !== null,
        );
        yield* Queue.offerAll(fallbackTurn.events, [
          {
            type: "provider_turn.updated",
            driver: claudeDriver,
            providerTurn: { ...fallbackProviderTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: claudeDriver,
            providerThreadId: fallbackProviderTurn.providerThreadId,
            providerTurnId: fallbackProviderTurn.id,
            runOrdinal: fallbackTurn.turn.runOrdinal,
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Claude usage limit reached.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
            },
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(taskFinalized);
        yield* worker.drain();
        yield* sweep;

        const result = yield* Fiber.join(waitFiber);
        assert.equal(result.taskId, task.id);
        assert.equal(result.status, "failed");

        const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(childFinal.runs.length, 2);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "preserves the task prompt on same-provider failover when no reusable native provider thread exists",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("subagent-failover-same-provider");
      const turns: Array<RecordedTurn> = [];
      const parentThreadId = ThreadId.make("thread:failover-same-provider-parent");
      let omitNextChildNativeRef = false;
      const { layer } = makeHarness("subagent-failover-same-provider", cwd, turns, (threadId) => {
        if (threadId !== parentThreadId && omitNextChildNativeRef) {
          omitNextChildNativeRef = false;
          return true;
        }
        return false;
      });

      const sameProviderRoles: ReadonlyArray<AgentRole> = [
        { id: "orchestrator", label: "Orchestrator" },
        {
          id: "coder",
          label: "Coder",
          fallbackModelSelection: { instanceId: codexInstanceId, model: "gpt-6.2-astra" },
        },
      ];

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;

        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-same-provider-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:failover-same-provider"),
          title: "Team Lead",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("configure-same-provider-parent"),
          threadId: parentThreadId,
          agentRoles: sameProviderRoles,
          agentRoleAssignments: {
            orchestrator: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
            coder: { instanceId: codexInstanceId, model: "gpt-6.2-sol" },
          },
        });
        const parentRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === parentThreadId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-same-provider-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-same-provider-parent"),
          text: "You are leading an agent team.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:failover-same-provider"),
          requestNamespace: "provider-session:failover-same-provider",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:failover-same-provider",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        // 1. Same-provider failover after threadDisposition: "broken" (providerThread.status === "error")
        const brokenChildRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId !== parentThreadId &&
            event.payload.status === "running",
        );
        const brokenLaunched = yield* service.delegateTask(scope, {
          task: "Preserve prompt after broken native thread.",
          target: { providerInstanceId: codexInstanceId, model: "gpt-6.2-sol" },
          mode: "async",
          clientRequestId: "same-provider-broken-task",
        });
        yield* worker.drain();
        yield* Fiber.join(brokenChildRunning);

        const brokenChildId = brokenLaunched.childThreadId!;
        const brokenPrimaryTurn = turns.find((entry) => entry.turn.threadId === brokenChildId)!;
        const brokenPrimaryProviderTurn = (yield* orchestrator.getThreadProjection(brokenChildId))
          .providerTurns[0]!;
        const brokenFallbackRunCreated = yield* watch(
          (event) => event.type === "run.created" && event.threadId === brokenChildId,
        );
        const brokenFallbackRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === brokenChildId &&
            event.payload.status === "running",
        );
        const now = yield* DateTime.now;
        yield* Queue.offerAll(brokenPrimaryTurn.events, [
          {
            type: "provider_turn.updated",
            driver: codexDriver,
            providerTurn: { ...brokenPrimaryProviderTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: codexDriver,
            providerThreadId: brokenPrimaryProviderTurn.providerThreadId,
            providerTurnId: brokenPrimaryProviderTurn.id,
            runOrdinal: brokenPrimaryTurn.turn.runOrdinal,
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Codex Sol usage limit reached.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
            },
            threadDisposition: "broken",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(brokenFallbackRunCreated);
        yield* worker.drain();
        yield* Fiber.join(brokenFallbackRunning);

        const brokenFallbackTurn = turns.findLast(
          (entry) => entry.turn.threadId === brokenChildId,
        )!;
        assert.equal(brokenFallbackTurn.turn.modelSelection.model, "gpt-6.2-astra");
        assert.include(brokenFallbackTurn.turn.message.text, "Previous user request:\n");
        assert.include(
          brokenFallbackTurn.turn.message.text,
          "Preserve prompt after broken native thread.",
        );

        // 2. Same-provider failover when nativeThreadRef === null
        omitNextChildNativeRef = true;
        const nullRefChildCreated = yield* watch(
          (event) =>
            event.type === "thread.created" &&
            event.threadId !== parentThreadId &&
            event.threadId !== brokenChildId,
        );
        const nullRefChildRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId !== parentThreadId &&
            event.threadId !== brokenChildId &&
            event.payload.status === "running",
        );
        const waitFiber = yield* service
          .delegateTask(scope, {
            task: "Preserve prompt when nativeThreadRef is null.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-6.2-sol" },
            mode: "wait",
            clientRequestId: "same-provider-null-ref-task",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(nullRefChildCreated);
        yield* worker.drain();
        yield* Fiber.join(nullRefChildRunning);

        const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
        const nullRefTask = parentProjection.subagents.find(
          (candidate) => candidate.childThreadId !== brokenChildId,
        )!;
        const nullRefChildId = nullRefTask.childThreadId!;
        const nullRefInitialProjection = yield* orchestrator.getThreadProjection(nullRefChildId);
        assert.isNull(nullRefInitialProjection.providerThreads[0]?.nativeThreadRef ?? null);

        const nullRefPrimaryTurn = turns.find((entry) => entry.turn.threadId === nullRefChildId)!;
        const nullRefPrimaryProviderTurn = nullRefInitialProjection.providerTurns[0]!;
        const nullRefFallbackRunCreated = yield* watch(
          (event) => event.type === "run.created" && event.threadId === nullRefChildId,
        );
        const nullRefFallbackRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === nullRefChildId &&
            event.payload.status === "running",
        );
        yield* Queue.offerAll(nullRefPrimaryTurn.events, [
          {
            type: "provider_turn.updated",
            driver: codexDriver,
            providerTurn: { ...nullRefPrimaryProviderTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: codexDriver,
            providerThreadId: nullRefPrimaryProviderTurn.providerThreadId,
            providerTurnId: nullRefPrimaryProviderTurn.id,
            runOrdinal: nullRefPrimaryTurn.turn.runOrdinal,
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Codex Sol usage limit reached before native thread persisted.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
            },
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(nullRefFallbackRunCreated);
        yield* worker.drain();
        yield* Fiber.join(nullRefFallbackRunning);

        const nullRefFallbackTurn = turns.findLast(
          (entry) => entry.turn.threadId === nullRefChildId,
        )!;
        assert.equal(nullRefFallbackTurn.turn.modelSelection.model, "gpt-6.2-astra");
        assert.include(nullRefFallbackTurn.turn.message.text, "Previous user request:\n");
        assert.include(
          nullRefFallbackTurn.turn.message.text,
          "Preserve prompt when nativeThreadRef is null.",
        );

        const nullRefMidProjection = yield* orchestrator.getThreadProjection(nullRefChildId);
        const nullRefFallbackProviderTurn = nullRefMidProjection.providerTurns.find(
          (candidate) => candidate.runAttemptId === nullRefFallbackTurn.turn.attemptId,
        )!;
        const nullRefFallbackWaiting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === nullRefFallbackTurn.turn.runId &&
            event.payload.status === "waiting",
        );
        const nullRefTaskFinalized = yield* watch(
          (event) =>
            event.type === "subagent.updated" &&
            event.threadId === parentThreadId &&
            event.payload.id === nullRefTask.id &&
            event.payload.result !== null,
        );
        yield* Queue.offerAll(nullRefFallbackTurn.events, [
          {
            type: "turn_item.updated",
            driver: codexDriver,
            turnItem: {
              id: TurnItemId.make("item:same-provider-fallback-answer"),
              threadId: nullRefChildId,
              runId: nullRefFallbackTurn.turn.runId,
              nodeId: nullRefFallbackTurn.turn.rootNodeId,
              providerThreadId: nullRefFallbackProviderTurn.providerThreadId,
              providerTurnId: nullRefFallbackProviderTurn.id,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: PositiveInt.make(1),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make("message:same-provider-fallback-answer"),
              text: "Completed on Codex Astra fallback.",
              streaming: false,
            },
          },
          {
            type: "provider_turn.updated",
            driver: codexDriver,
            providerTurn: { ...nullRefFallbackProviderTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver: codexDriver,
            providerThreadId: nullRefFallbackProviderTurn.providerThreadId,
            providerTurnId: nullRefFallbackProviderTurn.id,
            runOrdinal: nullRefFallbackTurn.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
        yield* Fiber.join(nullRefFallbackWaiting);
        yield* worker.drain();
        yield* Fiber.join(nullRefTaskFinalized);
        yield* worker.drain();

        const result = yield* Fiber.join(waitFiber);
        assert.equal(result.taskId, nullRefTask.id);
        assert.equal(result.status, "completed");
        assert.equal(result.providerInstanceId, codexInstanceId);
        assert.equal(result.model, "gpt-6.2-astra");
        assert.equal(result.summary, "Completed on Codex Astra fallback.");
      }).pipe(Effect.provide(layer));
    }),
);
