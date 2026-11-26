import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
  DEFAULT_AGENT_ROLES,
  EnvironmentId,
  EventId,
  GitCommandError,
  MessageId,
  NodeId,
  PlanId,
  ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS,
  ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  type Project,
  OrchestratorMcpTarget,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  ScheduledTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
  ServerSettings as ServerSettingsContract,
} from "@egresscode/contracts";
import { acpRegistryPromptFailure } from "@egresscode/provider-acp-registry/testing";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { checkpointWorkspace } from "@egresscode/provider-testing/replayWorkspace";
import * as EffectAcpErrors from "effect-acp/errors";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { resolveRegisteredProjectLessonPath } from "./projectLessonStorage.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  claimChecklistItemForDelegation,
  listTeamCompletionReceipts,
  listTeamReservations,
  mutateTeamChecklist,
  mutateTeamScratchpad,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  readTeamScratchpadNotes,
  readTeamScratchpad,
  recordChecklistVerificationAttempt,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  reserveTeamFiles,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import { settleProjectedTeamDelegatedTask } from "../teamTaskLifecycle.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import {
  ACP_CALLER_DRIVERS,
  ACP_INLINE_CAP_BYTES,
  ACP_REGISTRY_INLINE_CAP_BYTES,
  ACP_REGISTRY_WAIT_CAP_MS,
  ACP_WAIT_CAP_MS,
  acpCallerWaitCapMs,
  resolveCallerDriver,
} from "./acpCallers.ts";
import {
  HOST_ENVIRONMENT_GUIDANCE,
  isLeafInspectorPrompt,
  isPlannerPrompt,
  LEAF_INSPECTOR_PROMPT_MARKER,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  resolveRuntimeMode,
  STANDING_CHILD_PREAMBLE,
  taskPrompt,
} from "./delegatedTaskModes.ts";
import {
  formatHostEnvironmentXml,
  HostEnvironmentProbe,
} from "../environment/HostEnvironmentProbe.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);
const decodeDelegateTaskInput = Schema.decodeUnknownResult(OrchestratorMcpDelegateTaskInput);
const decodeServerSettings = Schema.decodeUnknownResult(ServerSettingsContract);

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const literalSeedRoot = "/fixture/seed ";

function seedFilesystem(fs: FileSystem.FileSystem, literal: string, trimmed: string) {
  const physical = (target: string) => {
    for (const [virtual, directory] of [
      [literalSeedRoot, literal],
      [literalSeedRoot.trim(), trimmed],
    ] as const) {
      if (target.startsWith(virtual + "/")) return directory + target.slice(virtual.length);
    }
    return target;
  };
  return Layer.merge(
    NodePath.layerPosix,
    Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.FileSystem.of({
        ...fs,
        stat: (target) => fs.stat(physical(target)),
        readFileString: (target, encoding) => fs.readFileString(physical(target), encoding),
        readDirectory: (target) => fs.readDirectory(physical(target)),
      }),
    ),
  );
}

describe("OrchestratorMcpService", () => {
  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: "terminal result",
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: childRunId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
          {
            id: RunId.make("run:mcp-ack-continuation"),
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
        ],
        contextTransfers: [
          {
            id: resultTransferId,
            type: "subagent_result",
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { runId: childRunId },
          },
        ],
        messages: [
          {
            id: MessageId.make("message:mcp-ack-result"),
            runId: childRunId,
            role: "assistant",
            text: "terminal result",
            createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ],
        turnItems: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              if (threadId !== parentThreadId) {
                return hasNestedWork
                  ? {
                      ...childProjection,
                      contextTransfers: [],
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection;
              }
              const snapshot = hasNestedWork
                ? {
                    ...parentProjection,
                    subagents: parentProjection.subagents.map((task) => ({
                      ...task,
                      result: null,
                      status: "running" as const,
                    })),
                  }
                : parentProjection;
              if (settleAfterTaskRead) {
                settleAfterTaskRead = false;
                hasNestedWork = false;
              }
              return snapshot;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (commandIds) => [
              ...commandIds,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.isNull(pending.resultContextTransferId);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        // Completion lands after task selection, before the remaining parent/child reads.
        hasNestedWork = true;
        settleAfterTaskRead = true;
        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        assert.equal(result.resultContextTransferId, resultTransferId);
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: cutRunId,
            ordinal: 1,
            status: "cancelled",
            delegatedTaskId: taskId,
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
          { id: RunId.make("run:mcp-restart-later"), ordinal: 2, status: "running" },
        ],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let childRuns = childProjection.runs;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection
                : { ...childProjection, runs: childRuns },
            ),
          delegatedTaskResultPending: () =>
            readFails
              ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
              : Effect.succeed(awaitsRestart),
          dispatch: () => Ref.update(dispatched, (count) => count + 1).pipe(Effect.as({} as never)),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = {
          id: continuationRunId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          restartContinuationOfRunId: cutRunId,
        } as unknown as (typeof childRuns)[number];
        childRuns = [...childProjection.runs, continuationRun];
        const continuing = yield* service.taskStatus(scope, taskId);
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...childProjection.runs,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
        ];
        const unstarted = yield* service.taskStatus(scope, taskId);
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, taskId);
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a child run the provider has not started yet as starting", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-starting-parent");
      const childThreadId = ThreadId.make("thread:mcp-starting-child");
      const childRunId = RunId.make("run:mcp-starting-child");
      const taskId = NodeId.make("node:mcp-starting-task");
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: null,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      let providerStarted = false;
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: providerStarted ? "running" : "starting",
              startedAt: providerStarted ? DateTime.makeUnsafe("2026-10-24T10:00:00Z") : null,
              delegatedTaskId: taskId,
            },
          ],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [{ status: "not_loaded", pendingBackgroundTasks: [] }],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-starting"),
        requestNamespace: "provider-session:mcp-starting",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-starting",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service.taskStatus(scope, taskId);
        assert.equal(waiting.status, "starting");
        assert.equal(waiting.workState, "working");
        assert.equal(waiting.childRunId, childRunId);
        providerStarted = true;
        const started = yield* service.taskStatus(scope, taskId);
        assert.equal(started.status, "running");
        assert.equal(started.workState, "working");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [taskA, taskB].map((id) => ({
          id,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          driver: "codex",
          model: "gpt-5.6-terra",
          status: "running",
          result: null,
          completionDelivery: null,
        })),
      } as unknown as OrchestrationV2ThreadProjection;
      const run = (ordinal: number, delegatedTaskId: NodeId) => ({
        id: RunId.make(`run:mcp-report-${ordinal}`),
        ordinal,
        status: "completed",
        delegatedTaskId,
        startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
        completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
      });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The mock ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs,
          contextTransfers: [],
          messages: reports.map(([ordinal, text]) => ({
            id: MessageId.make(`message:mcp-report-${ordinal}`),
            runId: runs[ordinal - 1]!.id,
            role: "assistant",
            text,
            createdAt: runs[ordinal - 1]!.completedAt,
            updatedAt: runs[ordinal - 1]!.completedAt,
          })),
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, taskA);
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, taskA);
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      let finished = false;
      let pendingRequest = false;
      const parentProjection = () =>
        ({
          thread: { id: parentThreadId },
          runs: [],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending" },
            },
          ],
        }) as unknown as OrchestrationV2ThreadProjection;
      const childRun = () => ({
        id: RunId.make("run:mcp-next-child"),
        ordinal: 1,
        status: finished ? ("completed" as const) : ("running" as const),
        delegatedTaskId: taskId,
      });
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs: [childRun()],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: pendingRequest ? [{ status: "pending" }] : [],
          nodes: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection() : childProjection()),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          getProjectThreadRecords: () => Effect.succeed(childProjection()),
          waitForThread: () =>
            Effect.succeed({
              threadId: childThreadId,
              run: childRun() as unknown as OrchestrationV2ThreadProjection["runs"][number],
              timedOut: !finished,
            }),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = true;
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");
        pendingRequest = false;

        finished = true;
        const completed = yield* service.taskStatus(scope, taskId);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("does not dispose delivery when a nonterminal task has no active child run", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-child");
      const taskId = NodeId.make("node:mcp-cancel-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel"),
        requestNamespace: "provider-session:mcp-cancel",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-unstarted-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make("running");
        const parentProjection = (taskStatus: string) =>
          ({
            thread: { id: parentThreadId },
            runs: [],
            contextTransfers: [],
            subagents: [
              {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                origin: "app_owned",
                childThreadId,
                driver: "codex",
                model: "gpt-5.6-terra",
                status: taskStatus,
                result: null,
                completionDelivery: { state: "pending" },
              },
            ],
          }) as unknown as OrchestrationV2ThreadProjection;
        // A finished run whose binding to the follow-up was lost.
        const childProjection = {
          thread: { id: childThreadId, title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [{ id: RunId.make("run:mcp-orphan-child"), ordinal: 1, status: "completed" }],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              threadId === parentThreadId
                ? Effect.map(Ref.get(status), parentProjection)
                : Effect.succeed(childProjection),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            delegatedTaskResultPending: () => Effect.succeed(false),
            stopDelegatedTasks: () => Effect.void,
            cancelDelegatedTask: ({ command }) =>
              Ref.update(dispatched, (commands) => [...commands, command]),
            // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  command.type === "subagent.stop" ? Ref.set(status, "cancelled") : Effect.void,
                ),
                Effect.as({} as never),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("does not dispose delivery when the child stop fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(Effect.fail(new Error("simulated stop failure") as never)),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: new Error("simulated stop failure"),
                  }) as never,
                ),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-failed"),
        requestNamespace: "provider-session:mcp-cancel-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-failed-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.equal(
          error.message,
          `Unable to stop delegated task ${taskId}: simulated stop failure`,
        );
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect(
    "reports the dispatch cause instead of the generic wrapper when disposing a finished task's completion delivery fails",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-parent");
        const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-child");
        const taskId = NodeId.make("node:mcp-cancel-dispose-cause-task");
        const parentProjection = {
          thread: { id: parentThreadId },
          runs: [],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: "completed",
              result: "Done.",
              completionDelivery: { state: "pending" },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const childProjection = {
          thread: { id: childThreadId, title: "Child" },
          runs: [],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            stopDelegatedTasks: () => Effect.void,
            cancelDelegatedTask: () => Effect.void,
            dispatch: (command) =>
              command.type === "delegated_task.completion-delivery.dispose"
                ? Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("refused by the orchestrator"),
                    }) as never,
                  )
                : Effect.succeed({} as never),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-cause"),
          requestNamespace: "provider-session:mcp-cancel-dispose-cause",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-cancel-dispose-cause",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .cancelTask(scope, { taskId, clientRequestId: "cancel-dispose-dispatch-cause" })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        assert.equal(error.code, "orchestration_error");
        assert.equal(
          error.message,
          `Unable to dispose delegated task ${taskId} completion delivery: refused by the orchestrator`,
        );
      }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId, runtimeMode: "approval-required", interactionMode: "plan" },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  const cancelOverRaisedGrandchild = (child: {
    readonly deleted: boolean;
    readonly raisedDuringStop?: boolean;
  }) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) => ({
        id: NodeId.make(id),
        threadId,
        origin: "app_owned",
        childThreadId: childId,
        driver: "codex",
        model: "gpt-5.6-terra",
        status: settled === undefined ? "running" : "completed",
        result: settled === undefined ? null : "Done.",
        completionDelivery: { state: settled === undefined ? "pending" : "delivered" },
      });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map([
        [
          parentThreadId,
          {
            thread: {
              id: parentThreadId,
              runtimeMode: "approval-required",
              interactionMode: "default",
            },
            runs: [],
            contextTransfers: [],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          },
        ],
        [
          childThreadId,
          {
            thread: { id: childThreadId, title: "Child" },
            runs: [{ id: RunId.make("run:mcp-cancel-grandchild-child"), status: "running" }],
            contextTransfers: [],
            messages: [],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
          },
        ],
        [
          settledThreadId,
          {
            thread: { id: settledThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            runtimeRequests: [],
          },
        ],
        [
          grandchildThreadId,
          {
            thread: { id: grandchildThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
          },
        ],
      ]) as unknown as ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId, fields, filter) =>
            ((fields as ReadonlyArray<string>).includes("subagents")
              ? Ref.update(subagentReads, (reads) => [...reads, filter])
              : Effect.void
            ).pipe(Effect.as(projections.get(threadId)!)),
          listAppOwnedChildThreadIds: (threadId) =>
            Effect.succeed(
              projections
                .get(threadId)!
                .subagents.flatMap((task) =>
                  task.origin === "app_owned" && task.childThreadId !== null
                    ? [task.childThreadId]
                    : [],
                ),
            ),
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === grandchildThreadId && child.raisedDuringStop !== true
                ? liveThreadShell(threadId)
                : threadId === childThreadId && child.deleted
                  ? null
                  : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              const limit = yield* DispatchModeLimit;
              if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                const refusal: DispatchModeRefusal = {
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                };
                yield* Ref.set(limit.refused, refusal);
                return yield* new OrchestratorThreadAboveModeLimitError({
                  commandId: CommandId.make("stop-grandchild"),
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                });
              }
              yield* Ref.set(stoppedBelow, true);
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
          .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: false }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("reports a task under the child that its user raises while it is being stopped", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({ deleted: false, raisedDuringStop: true });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
    }),
  );

  it.effect("checks the tasks under a deleted child before cancelling it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: true }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );
});

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const acpRegistryInstanceId = ProviderInstanceId.make("acpRegistry");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false
      ? { message: "Provider is disabled in Egress Code settings." }
      : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        lineage: { rootThreadId: parentThreadId, parentThreadId: null, relationshipToParent: null },
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      subagents: (
        subagents as ReadonlyArray<Partial<OrchestrationV2ThreadProjection["subagents"][number]>>
      ).map((task) => ({ prompt: "", ...task })),
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId, title: "Child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect.each(["planner", "inspector"] as const)(
    "denies a %s caller before forwarding a delegate to another environment",
    (role) =>
      Effect.gen(function* () {
        const delegate = parentProjection([]);
        const caller = {
          ...delegate,
          thread: {
            ...delegate.thread,
            id: childThreadId,
            lineage: {
              ...delegate.thread.lineage,
              parentThreadId,
              relationshipToParent: "subagent" as const,
            },
          },
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === childThreadId
                  ? caller
                  : parentProjection([
                      {
                        origin: "app_owned",
                        childThreadId,
                        prompt: taskPrompt({ role, task: "Survey the workspace" }),
                      },
                    ]),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const rejected = yield* service
            .delegateTask(
              { ...scope, thread: { ...scope.thread!, threadId: childThreadId } },
              {
                role: "inspector",
                task: "Inspect another environment",
                target: { environmentId: EnvironmentId.make("environment:remote") },
              },
            )
            .pipe(Effect.flip);
          assert.equal(rejected.code, "capability_denied");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each(["planner", "inspector"] as const)(
    "denies direct taskStatus and cancelTask for %s on non-Inspector or remote tasks before side effects",
    (role) =>
      Effect.gen(function* () {
        const dispatched: Array<string> = [];
        let remoteCancelled = false;
        const ownedNonInspectorId = NodeId.make("node:owned-coder");
        const ownedRemoteInspectorId = NodeId.make("node:owned-remote-inspector");
        const delegate = parentProjection([]);
        const caller = {
          ...delegate,
          thread: {
            ...delegate.thread,
            id: childThreadId,
            lineage: {
              ...delegate.thread.lineage,
              parentThreadId,
              relationshipToParent: "subagent" as const,
            },
          },
          subagents: [
            {
              id: ownedNonInspectorId,
              threadId: childThreadId,
              runId: parentRunId,
              parentNodeId,
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver: "codex" as const,
              providerInstanceId: codexInstanceId,
              providerThreadId: null,
              childThreadId: ThreadId.make("thread:nested-coder"),
              nativeTaskRef: null,
              prompt: taskPrompt({ role: "implementation", task: "Implement" }),
              title: null,
              model: "gpt-5.4",
              status: "completed" as const,
              result: "done",
              startedAt: null,
              completedAt: null,
              updatedAt: delegate.thread.updatedAt,
            },
            {
              id: ownedRemoteInspectorId,
              threadId: childThreadId,
              runId: parentRunId,
              parentNodeId,
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver: "codex" as const,
              providerInstanceId: codexInstanceId,
              providerThreadId: null,
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("environment:remote"),
                threadId: ThreadId.make("thread:remote-inspector"),
              },
              nativeTaskRef: null,
              prompt: taskPrompt({ role: "inspector", task: "Inspect" }),
              title: null,
              model: "gpt-5.4",
              status: "running" as const,
              result: null,
              startedAt: null,
              completedAt: null,
              updatedAt: delegate.thread.updatedAt,
            },
          ],
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === childThreadId
                  ? (caller as unknown as OrchestrationV2ThreadProjection)
                  : parentProjection([
                      {
                        origin: "app_owned",
                        childThreadId,
                        prompt: taskPrompt({ role, task: "Coordinate" }),
                      },
                    ]),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
              }) as never,
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({
            cancel: () =>
              Effect.sync(() => {
                remoteCancelled = true;
              }) as never,
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const callerScope = { ...scope, thread: { ...scope.thread!, threadId: childThreadId } };
          for (const targetTaskId of [ownedNonInspectorId, ownedRemoteInspectorId]) {
            const statusRejected = yield* service
              .taskStatus(callerScope, targetTaskId)
              .pipe(Effect.flip);
            assert.equal(statusRejected.code, "capability_denied");
            const cancelRejected = yield* service
              .cancelTask(callerScope, { taskId: targetTaskId })
              .pipe(Effect.flip);
            assert.equal(cancelRejected.code, "capability_denied");
          }
          assert.deepEqual(dispatched, []);
          assert.isFalse(remoteCancelled);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "Node fetch's 300 s idle timeout",
    "wait timeout racing with completion",
    "wait timeout racing with interruption",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminalRace =
        wake === "wait timeout racing with completion"
          ? "completed"
          : wake === "wait timeout racing with interruption"
            ? "interrupted"
            : undefined;
      const terminal = wake.endsWith("completion") || terminalRace !== undefined;
      let ready = false;
      const task = () => ({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: ready && terminal ? (terminalRace ?? "completed") : "running",
        result:
          ready && (wake === "parent completion" || terminalRace !== undefined) ? "done" : null,
      });
      const child = () =>
        ({
          ...childProjection,
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status:
                wake === "nested child completion" || (ready && terminal)
                  ? (terminalRace ?? "completed")
                  : "running",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
            },
          ],
          subagents:
            wake === "nested child completion"
              ? [{ id: nestedId, status: ready ? "completed" : "running" }]
              : [],
          nodes: [{ id: childRootId, runId: childRunId }],
          runtimeRequests:
            ready && !terminal
              ? [
                  {
                    id: "request:mcp-wait-answer",
                    nodeId: childRootId,
                    kind: wake === "child question" ? "user_input" : "command",
                    status: "pending",
                    responseCapability: { type: "live" },
                    createdAt: DateTime.makeUnsafe(0),
                  },
                ]
              : [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() => (threadId === parentThreadId ? parentProjection([task()]) : child())),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.threadId === eventThreadId && input.eventType === eventType
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                  Stream.ensuring(
                    Effect.sync(() => {
                      if (terminalRace !== undefined) ready = true;
                    }),
                  ),
                )
              : Stream.never,
          dispatch: () =>
            Effect.succeed({
              sequence: 1,
              storedEvents: [{ event: { type: "subagent.updated", payload: task() } }],
            } as never),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        if (terminalRace !== undefined) {
          // Persist the outcome as the timed-out subscription closes, without publishing a wake.
          yield* TestClock.adjust(Duration.millis(ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS));
          const result = yield* Fiber.join(waiting);
          assert.equal(result.status, terminalRace);
          assert.isFalse(result.waitTimedOut);
          assert.equal(result.summary, "done");
          const status = yield* service.taskStatus(scope, taskId);
          assert.equal(status.status, terminalRace);
          assert.isFalse(status.waitTimedOut);
          assert.include(status.summary ?? "", "Result already returned by delegate_task");
          return;
        }
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
          }
          return;
        }
        ready = true;
        if (wake === "parent completion") {
          yield* Queue.offer(events, {
            sequence: 2,
            event: {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: { ...task(), id: nestedId },
            },
          } as unknown as OrchestrationV2StoredEvent);
        }
        yield* Queue.offer(events, {
          sequence: 3,
          event: {
            type: eventType,
            threadId: eventThreadId,
            payload: { id: wake === "parent completion" ? taskId : nestedId },
          },
        } as unknown as OrchestrationV2StoredEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (wake === "parent completion") {
            assert.equal(result.summary, "done");
            const deduped = yield* service.taskStatus(scope, taskId);
            assert.include(deduped.summary ?? "", "Result already returned by delegate_task");
          }
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "fetches a wait-delivered result body once, keeps async/timeout/later-run reads, and scopes callers",
    () =>
      Effect.gen(function* () {
        const asyncTaskId = NodeId.make("node:mcp-dedup-async");
        const timeoutTaskId = NodeId.make("node:mcp-dedup-timeout");
        const asyncChildThreadId = ThreadId.make("thread:mcp-dedup-async-child");
        const timeoutChildThreadId = ThreadId.make("thread:mcp-dedup-timeout-child");
        const childRunId = RunId.make("run:mcp-dedup-child");
        const laterRunId = RunId.make("run:mcp-dedup-later");
        const asyncRunId = RunId.make("run:mcp-dedup-async");
        const timeoutRunId = RunId.make("run:mcp-dedup-timeout");
        const bodyReads = yield* Ref.make(0);
        let laterRunStarted = false;
        let timeoutSettled = false;
        const task = (
          id: NodeId,
          childThread: ThreadId,
          status: "running" | "completed",
          result: string | null,
        ) => ({
          id,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          providerInstanceId: codexInstanceId,
          driver: "codex",
          childThreadId: childThread,
          model: "gpt-5.4",
          status,
          result,
        });
        const tasks = () => [
          task(taskId, childThreadId, "completed", "done"),
          task(asyncTaskId, asyncChildThreadId, "completed", "async done"),
          task(
            timeoutTaskId,
            timeoutChildThreadId,
            timeoutSettled ? "completed" : "running",
            timeoutSettled ? "timeout done" : null,
          ),
        ];
        const run = (
          id: RunId,
          ordinal: number,
          owner: NodeId,
          status: "running" | "completed",
        ) => ({
          id,
          ordinal,
          status,
          delegatedTaskId: owner,
          startedAt: DateTime.makeUnsafe(ordinal * 10),
          completedAt: status === "completed" ? DateTime.makeUnsafe(ordinal * 10 + 1) : null,
        });
        const childRecords = (threadId: ThreadId) =>
          ({
            ...childProjection,
            thread: { id: threadId, title: "Child" },
            runs:
              threadId === asyncChildThreadId
                ? [run(asyncRunId, 1, asyncTaskId, "completed")]
                : threadId === timeoutChildThreadId
                  ? [run(timeoutRunId, 1, timeoutTaskId, timeoutSettled ? "completed" : "running")]
                  : laterRunStarted
                    ? [
                        run(childRunId, 1, taskId, "completed"),
                        run(laterRunId, 2, taskId, "completed"),
                      ]
                    : [run(childRunId, 1, taskId, "completed")],
            messages:
              laterRunStarted && threadId === childThreadId
                ? [
                    {
                      id: MessageId.make("message:mcp-dedup-later"),
                      runId: laterRunId,
                      role: "assistant",
                      text: "later run report",
                      createdAt: DateTime.makeUnsafe(30),
                      updatedAt: DateTime.makeUnsafe(30),
                    },
                  ]
                : [],
          }) as unknown as OrchestrationV2ThreadProjection;
        const dispatchedPrompts = yield* Ref.make<ReadonlyArray<string>>([]);
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId, _fields, filter) =>
              // The terminal result body is the records call that names run ids.
              (filter?.turnItemRunIds !== undefined || filter?.messageRunIds !== undefined
                ? Ref.update(bodyReads, (count) => count + 1)
                : Effect.void
              ).pipe(
                Effect.as(
                  threadId === parentThreadId ? parentProjection(tasks()) : childRecords(threadId),
                ),
              ),
            getThreadEventSequence: () => Effect.succeed(0),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            dispatch: (command) =>
              command.type === "delegated_task.request"
                ? Ref.update(dispatchedPrompts, (prompts) => [...prompts, command.task]).pipe(
                    Effect.andThen(
                      Ref.modify(dispatchedTaskPayloads, (queue) => [queue[0], queue.slice(1)]),
                    ),
                    Effect.map(
                      (payload) =>
                        ({
                          sequence: 1,
                          storedEvents: [{ event: { type: "subagent.updated", payload } }],
                        }) as never,
                    ),
                  )
                : Effect.succeed({} as never),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const dispatchedTaskPayloads = yield* Ref.make([tasks()[0]!, tasks()[2]!, tasks()[1]!]);

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const reads = () => Ref.get(bodyReads);

          // One delivery: a completed synchronous wait returns the body once.
          const beforeWait = yield* reads();
          const waited = yield* service.delegateTask(scope, {
            task: "Review the change.",
            mode: "wait",
            clientRequestId: "request:mcp-dedup-wait",
          });
          assert.equal(waited.status, "completed");
          assert.equal(waited.summary, "done");
          assert.equal((yield* reads()) - beforeWait, 1);

          // task_status does not fetch the same terminal body again.
          const deduped = yield* service.taskStatus(scope, taskId);
          assert.include(deduped.summary ?? "", "Result already returned by delegate_task");
          assert.isNull(deduped.latestTerminalSummary);
          yield* service.taskStatus(scope, taskId);
          assert.equal((yield* reads()) - beforeWait, 1);

          // A task that never came back through mode:wait still returns its result.
          const asyncResult = yield* service.taskStatus(scope, asyncTaskId);
          assert.equal(asyncResult.summary, "async done");
          assert.equal((yield* reads()) - beforeWait, 2);

          // A wait that timed out did not deliver, so the completed body is fetched.
          const timedOut = yield* service
            .delegateTask(scope, {
              task: "Keep working.",
              mode: "wait",
              timeoutMs: 100,
              clientRequestId: "request:mcp-dedup-timeout",
            })
            .pipe(Effect.forkChild);
          yield* TestClock.adjust(Duration.millis(100));
          const timedOutResult = yield* Fiber.join(timedOut);
          assert.isTrue(timedOutResult.waitTimedOut);
          assert.equal(timedOutResult.status, "running");
          for (const id of [timeoutTaskId, NodeId.make("unknown-handoff")]) {
            const invalid = yield* service
              .delegateTask(scope, {
                task: "Use a handoff",
                handoffTaskIds: [id],
              })
              .pipe(Effect.flip);
            assert.equal(invalid.code, "invalid_request");
          }
          assert.lengthOf(yield* Ref.get(dispatchedPrompts), 2);
          yield* service.delegateTask(scope, {
            task: "Continue from the handoff",
            handoffTaskIds: [taskId, taskId],
          });
          const prompt = (yield* Ref.get(dispatchedPrompts)).at(-1) ?? "";
          assert.include(
            prompt,
            `<handoff_context chars="${`### Handoff (${taskId})\ndone`.length}">\n### Handoff (${taskId})\ndone\n</handoff_context>\n\nContinue from the handoff`,
          );
          timeoutSettled = true;
          const afterTimeout = yield* service.taskStatus(scope, timeoutTaskId);
          assert.equal(afterTimeout.summary, "timeout done");

          // A terminal run newer than the delivered one fetches its own body.
          laterRunStarted = true;
          const readsBeforeLaterRun = yield* reads();
          const afterLaterRun = yield* service.taskStatus(scope, taskId);
          assert.equal(afterLaterRun.latestTerminalRunId, laterRunId);
          assert.equal(afterLaterRun.latestTerminalSummary, "later run report");
          assert.equal((yield* reads()) - readsBeforeLaterRun, 1);

          // Caller authorization still runs before any suppression decision.
          const otherThreadScope: McpInvocationScope = {
            ...scope,
            requestNamespace: "provider-session:mcp-dedup-other",
            thread: {
              threadId: ThreadId.make("thread:mcp-dedup-other"),
              providerSessionId: "provider-session:mcp-dedup-other",
              providerInstanceId: codexInstanceId,
            },
          };
          const notFound = yield* service.taskStatus(otherThreadScope, taskId).pipe(Effect.flip);
          assert.equal(notFound.code, "task_not_found");
          const denied = yield* service
            .taskStatus({ ...scope, capabilities: new Set(["worktree"]) }, taskId)
            .pipe(Effect.flip);
          assert.equal(denied.code, "capability_denied");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each([
    {
      name: "default",
      timeoutMs: undefined,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS,
      wakeFailures: 0,
    },
    {
      name: "capped",
      timeoutMs: 600_000,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
      wakeFailures: 2,
    },
    {
      name: "env override ceiling",
      timeoutMs: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
      envMaxWaitTimeoutMs: "90000",
      budgetMs: 90_000,
      wakeFailures: 0,
    },
    {
      name: "invalid env ceiling fallback",
      timeoutMs: 3_600_000,
      envMaxWaitTimeoutMs: "500",
      budgetMs: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
      wakeFailures: 0,
    },
    {
      name: "shorter requested",
      timeoutMs: 500,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: 500,
      wakeFailures: 3,
    },
    {
      name: "already upgraded",
      timeoutMs: 500,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: 500,
      wakeFailures: 1,
    },
    {
      name: "wake dispatch defect",
      timeoutMs: 500,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: 500,
      wakeFailures: 1,
    },
    {
      name: "acpRegistry caller capped",
      timeoutMs: 600_000,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: ACP_REGISTRY_WAIT_CAP_MS,
      wakeFailures: 0,
      caller: {
        instanceId: ProviderInstanceId.make("devin-acp"),
        driver: ProviderDriverKind.make("acpRegistry"),
      },
    },
    {
      name: "antigravity caller capped",
      timeoutMs: 200_000,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: ACP_WAIT_CAP_MS,
      wakeFailures: 0,
      caller: {
        instanceId: antigravityInstanceId,
        driver: ProviderDriverKind.make("antigravity"),
      },
    },
    {
      name: "acpRegistry caller under cap",
      timeoutMs: 80_000,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: 80_000,
      wakeFailures: 0,
      caller: {
        instanceId: acpRegistryInstanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
      },
    },
    {
      name: "unregistered caller uncapped",
      timeoutMs: 600_000,
      envMaxWaitTimeoutMs: undefined,
      budgetMs: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
      wakeFailures: 0,
      caller: { instanceId: ProviderInstanceId.make("unregistered"), driver: undefined },
    },
  ] as ReadonlyArray<{
    readonly name: string;
    readonly timeoutMs: number | undefined;
    readonly envMaxWaitTimeoutMs: string | undefined;
    readonly budgetMs: number;
    readonly wakeFailures: number;
    readonly caller?: {
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind | undefined;
    };
  }>)("handles the $name wait budget and completion wake", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const wakeAttempts = yield* Ref.make(0);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const callerInstanceId = scenario.caller?.instanceId ?? codexInstanceId;
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(
          HostProcess.Environment,
          scenario.envMaxWaitTimeoutMs === undefined
            ? {}
            : { ECCODE_MCP_MAX_WAIT_TIMEOUT_MS: scenario.envMaxWaitTimeoutMs },
        ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Ref.get(wakeAttempts).pipe(
              Effect.map((attempts) => {
                if (threadId !== parentThreadId) return childProjection;
                const projection = parentProjection([
                  {
                    ...task,
                    ...(attempts > 0 && scenario.name === "already upgraded"
                      ? { completionWake: "always" }
                      : {}),
                  },
                ]);
                return callerInstanceId === codexInstanceId
                  ? projection
                  : {
                      ...projection,
                      runs: projection.runs.map((run) => ({
                        ...run,
                        providerInstanceId: callerInstanceId,
                      })),
                    };
              }),
            ),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          waitForThread: (input) =>
            Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
              Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.flatMap(() =>
                command.type !== "delegated_task.wake-policy"
                  ? Effect.succeed(false)
                  : Ref.updateAndGet(wakeAttempts, (attempts) => attempts + 1).pipe(
                      Effect.map((attempts) => attempts <= scenario.wakeFailures),
                    ),
              ),
              Effect.flatMap((fails) => {
                if (fails && scenario.name === "wake dispatch defect") {
                  return Effect.die(new Error("Wake dispatch defect"));
                }
                return fails
                  ? Effect.fail(
                      new OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: "Temporary projection failure",
                      }),
                    )
                  : Effect.succeed({
                      sequence: 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                    } as never);
              }),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          ...(scenario.caller?.driver === undefined
            ? []
            : [
                providerSnapshot({
                  instanceId: scenario.caller.instanceId,
                  driver: scenario.caller.driver,
                }),
              ]),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const callerScope: McpInvocationScope =
          scenario.caller === undefined
            ? scope
            : {
                ...scope,
                thread: {
                  threadId: parentThreadId,
                  providerSessionId: "provider-session:mcp-providers",
                  providerInstanceId: scenario.caller.instanceId,
                },
              };
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(callerScope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.result,
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Effect.raceFirst(Deferred.await(subscribed), Deferred.await(returned));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        if (scenario.wakeFailures === 3 || scenario.name === "wake dispatch defect") {
          assert(Result.isFailure(result));
          assert.equal(result.failure.code, "orchestration_error");
          assert.include(result.failure.message, "Could not upgrade the completion wake");
        } else {
          assert(Result.isSuccess(result));
          assert.include(result.success, {
            taskId,
            childThreadId,
            status: "running",
            waitTimedOut: true,
          });
        }
        const wakeCommands = (yield* Ref.get(dispatched)).filter(
          (command) => command.type === "delegated_task.wake-policy",
        );
        assert.lengthOf(
          wakeCommands,
          scenario.wakeFailures === 1 ? 1 : Math.min(3, scenario.wakeFailures + 1),
        );
        assert.equal(
          new Set(wakeCommands.map((command) => command.commandId)).size,
          wakeCommands.length,
        );
        assert.include(wakeCommands.at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        yield* service.waitForThread(callerScope, { threadId: parentThreadId, ...budget });
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it("detects ACP-harnessed caller drivers and exposes wait and inline caps", () => {
    const devinInstanceId = ProviderInstanceId.make("devin-acp");
    const claudeInstanceId = ProviderInstanceId.make("claude-custom");
    const providers = [
      { instanceId: codexInstanceId, driver: ProviderDriverKind.make("codex") },
      { instanceId: claudeInstanceId, driver: ProviderDriverKind.make("claude") },
      { instanceId: antigravityInstanceId, driver: ProviderDriverKind.make("antigravity") },
      { instanceId: devinInstanceId, driver: ProviderDriverKind.make("acpRegistry") },
    ];

    assert.equal(ACP_WAIT_CAP_MS, 150_000);
    assert.equal(ACP_INLINE_CAP_BYTES, 10_240);
    assert.deepEqual([...ACP_CALLER_DRIVERS].toSorted(), [
      ProviderDriverKind.make("acpRegistry"),
      ProviderDriverKind.make("antigravity"),
    ]);
    assert.equal(
      resolveCallerDriver(providers, devinInstanceId),
      ProviderDriverKind.make("acpRegistry"),
    );
    assert.isUndefined(resolveCallerDriver(providers, ProviderInstanceId.make("missing")));
    assert.equal(acpCallerWaitCapMs(providers, antigravityInstanceId), ACP_WAIT_CAP_MS);
    assert.equal(acpCallerWaitCapMs(providers, devinInstanceId), ACP_REGISTRY_WAIT_CAP_MS);
    assert.isUndefined(acpCallerWaitCapMs(providers, codexInstanceId));
    assert.isUndefined(acpCallerWaitCapMs(providers, claudeInstanceId));
    assert.isUndefined(acpCallerWaitCapMs(providers, ProviderInstanceId.make("missing")));
    assert.isUndefined(acpCallerWaitCapMs(providers, undefined));
  });

  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("bounds the scratchpad handoff pointer to 600 UTF-8 bytes with an actionable lookup hint", () => {
    const pointer = OrchestratorMcpService.formatHandoffPointer({
      taskId: "node:delegated-task:abc",
      status: "completed",
      heading: "Route report",
      author: "Coder",
      files: ["apps/server/src/a.ts", "apps/server/src/b.ts"],
      summary: "Implemented the guard.\nAll tests pass.",
    });
    assert.include(pointer, "node:delegated-task:abc");
    assert.include(pointer, "### [Coder] Route report");
    assert.include(pointer, 'ec_scratchpad(action: "read", author: "Coder", tail: 5)');
    // `heading` is not an ec_scratchpad read filter, so the hint must not offer it.
    assert.notInclude(pointer, "heading:");
    assert.include(pointer, "apps/server/src/a.ts, apps/server/src/b.ts");
    assert.include(pointer, "Implemented the guard. All tests pass.");
    assert.isAtMost(Buffer.byteLength(pointer, "utf8"), 600);

    const emoji = "\u{1F600}";
    const worstInput = {
      taskId: `node:${"t".repeat(400)}`,
      status: "completed",
      heading: `${emoji.repeat(80)} heading`,
      author: `C${"\u00e9".repeat(60)}`,
      files: Array.from(
        { length: 200 },
        (_, index) => `apps/server/src/${"\u00fc".repeat(40)}/file-${index}.ts`,
      ),
      summary: emoji.repeat(2_000),
    };
    const worst = OrchestratorMcpService.formatHandoffPointer(worstInput);
    assert.isAtMost(Buffer.byteLength(worst, "utf8"), 600);
    assert.equal(Buffer.from(worst, "utf8").toString("utf8"), worst);
    assert.notMatch(worst, loneSurrogate);
    assert.include(worst, 'ec_scratchpad(action: "read", author: "C');
    assert.match(worst, /- files: .*(\(\+\d+ more\)|\d+ changed)/);

    const sectionHeading = `### Handoff (${worstInput.taskId})\n`;
    const reserved = OrchestratorMcpService.formatHandoffPointer({
      ...worstInput,
      maxBytes: 600 - Buffer.byteLength(sectionHeading, "utf8"),
    });
    assert.isAtMost(Buffer.byteLength(sectionHeading + reserved, "utf8"), 600);
    assert.notMatch(reserved, loneSurrogate);
  });

  it("caps recoveryContext before Turn-1 budget deduction, preserves </preinjected_workspace_context>, and omits empty handoffContext", () => {
    const oversizedRecovery = [
      "### Metadata",
      ...Array.from({ length: 400 }, (_, i) => `- recovery line ${i}: ${"r".repeat(60)}`),
    ].join("\n");
    const workspaceBody = Array.from(
      { length: 140 },
      (_, i) => `rule-${i}: ${"w".repeat(60)}`,
    ).join("\n");
    const workspaceContext = `<preinjected_workspace_context root="/repo">\n### AGENTS.md\n${workspaceBody}\n</preinjected_workspace_context>`;
    const handoffContext = `### Handoff (task-1)\n${"h".repeat(8_000)}`;

    // 1. Even when raw recoveryContext is ~30 KiB, formatRecoveryContext caps it to <=16 KiB first,
    // leaving >=16 KiB of the 32 KiB Turn-1 budget for workspace + handoff blocks.
    const fullBudget = OrchestratorMcpService.boundTurn1ContextBlocks({
      recoveryContext: oversizedRecovery,
      preinjectedRootContext: workspaceContext,
      handoffContext,
    });
    assert.isDefined(fullBudget.formattedRecoveryContext);
    const recoveryBytes = Buffer.byteLength(fullBudget.formattedRecoveryContext!, "utf8");
    assert.isAbove(recoveryBytes, 15_000);
    assert.isAtMost(recoveryBytes, 16_384);
    assert.equal(fullBudget.preinjectedRootContext, workspaceContext);
    assert.isDefined(fullBudget.handoffContext);
    assert.isAbove(fullBudget.handoffContext!.length, 0);

    // 2. When workspace context must be truncated to fit remaining budget, it preserves a valid
    // opening and closing </preinjected_workspace_context> tag.
    const tightCap = recoveryBytes + 2_000;
    const tightBudget = OrchestratorMcpService.boundTurn1ContextBlocks({
      recoveryContext: oversizedRecovery,
      preinjectedRootContext: workspaceContext,
      handoffContext,
      maxBytes: tightCap,
    });
    assert.isDefined(tightBudget.formattedRecoveryContext);
    assert.isDefined(tightBudget.preinjectedRootContext);
    assert.isBelow(
      Buffer.byteLength(tightBudget.preinjectedRootContext!, "utf8"),
      Buffer.byteLength(workspaceContext, "utf8"),
    );
    assert.isTrue(
      tightBudget.preinjectedRootContext!.startsWith(
        '<preinjected_workspace_context root="/repo">\n',
      ),
    );
    assert.isTrue(
      tightBudget.preinjectedRootContext!.endsWith("\n</preinjected_workspace_context>"),
    );
    assert.include(tightBudget.preinjectedRootContext!, "workspace context truncated");
    assert.isAtMost(
      Buffer.byteLength(tightBudget.formattedRecoveryContext!, "utf8") +
        Buffer.byteLength(tightBudget.preinjectedRootContext!, "utf8"),
      tightCap,
    );

    // 3. When remaining budget reaches 0 before handoffContext, handoffContext is undefined
    // (never "") so taskPrompt never emits <handoff_context chars="0">.
    const exhaustedBudget = OrchestratorMcpService.boundTurn1ContextBlocks({
      recoveryContext: oversizedRecovery,
      preinjectedRootContext: workspaceContext,
      handoffContext,
      maxBytes: recoveryBytes + Buffer.byteLength(workspaceContext, "utf8"),
    });
    assert.equal(exhaustedBudget.preinjectedRootContext, workspaceContext);
    assert.isUndefined(exhaustedBudget.handoffContext);

    const rendered = taskPrompt(
      { role: "implementation", task: "Continue work." },
      {
        preinjectedRootContext: exhaustedBudget.preinjectedRootContext,
        handoffContext: exhaustedBudget.handoffContext,
      },
    );
    assert.notInclude(rendered, '<handoff_context chars="0">');
    assert.notInclude(rendered, "<handoff_context");
  });

  it("keeps a leading <host_environment> block intact while truncating Turn-1 workspace context", () => {
    const hostXml = formatHostEnvironmentXml({
      os: "linux",
      arch: "x64",
      shell: "bash 5.2.21",
      runtimes: {
        node: "24.1.0",
        python: "absent",
        git: "2.47.1",
        rustc: "absent",
        cargo: "absent",
      },
      cli: { vp: "absent", pnpm: "10.0.0", npm: "10.9.0" },
      browsers: { chrome: "absent", msedge: "absent" },
    });
    const workspaceBody = Array.from(
      { length: 140 },
      (_, i) => `rule-${i}: ${"w".repeat(60)}`,
    ).join("\n");
    const workspaceContext = `<preinjected_workspace_context root="/repo">\n### AGENTS.md\n${workspaceBody}\n</preinjected_workspace_context>`;
    const combined = `${hostXml}\n\n${workspaceContext}`;
    const hostBytes = Buffer.byteLength(`${hostXml}\n\n`, "utf8");

    const tight = OrchestratorMcpService.boundTurn1ContextBlocks({
      preinjectedRootContext: combined,
      maxBytes: hostBytes + 2_000,
    });
    assert.isDefined(tight.preinjectedRootContext);
    assert.isTrue(tight.preinjectedRootContext!.startsWith(`${hostXml}\n\n`));
    const boundedWorkspace = tight.preinjectedRootContext!.slice(hostBytes);
    assert.isTrue(boundedWorkspace.startsWith('<preinjected_workspace_context root="/repo">\n'));
    assert.isTrue(boundedWorkspace.endsWith("\n</preinjected_workspace_context>"));
    assert.include(boundedWorkspace, "workspace context truncated");
    assert.isAtMost(Buffer.byteLength(tight.preinjectedRootContext!, "utf8"), hostBytes + 2_000);

    const hostOnlyBudget = OrchestratorMcpService.boundTurn1ContextBlocks({
      preinjectedRootContext: combined,
      maxBytes: hostBytes + 8,
    });
    assert.equal(hostOnlyBudget.preinjectedRootContext, hostXml);

    assert.equal(
      OrchestratorMcpService.boundTurn1ContextBlocks({ preinjectedRootContext: hostXml })
        .preinjectedRootContext,
      hostXml,
    );
    assert.isUndefined(
      OrchestratorMcpService.boundTurn1ContextBlocks({
        preinjectedRootContext: combined,
        maxBytes: hostBytes - 10,
      }).preinjectedRootContext,
    );
  });

  it("caps task_status for ACP callers on UTF-8 boundaries with a continuation hint", () => {
    const base: Parameters<typeof OrchestratorMcpService.capTaskStatusForInline>[0] = {
      taskId: NodeId.make("node:cap-task"),
      childThreadId: ThreadId.make("thread:cap-child"),
      childRunId: null,
      childNodeId: NodeId.make("node:cap-child"),
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      latestTerminalRunId: null,
      latestTerminalStatus: "completed",
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      providerInstanceId: codexInstanceId,
      model: null,
      summary: "short",
      resultContextTransferId: null,
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    };
    const serialized = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

    // Under the cap the payload is returned untouched.
    assert.strictEqual(
      OrchestratorMcpService.capTaskStatusForInline(base, ACP_INLINE_CAP_BYTES),
      base,
    );

    // Multi-byte text plus JSON-escaped quotes and newlines must still fit once serialized.
    const huge = `${'\u{1F600}"\n'.repeat(4_000)}`;
    const transferId = ContextTransferId.make("transfer:cap-result");
    const capped = OrchestratorMcpService.capTaskStatusForInline(
      { ...base, summary: huge, latestTerminalSummary: huge, resultContextTransferId: transferId },
      ACP_INLINE_CAP_BYTES,
    );
    assert.isAtMost(serialized(capped), ACP_INLINE_CAP_BYTES);
    assert.isNull(capped.latestTerminalSummary);
    assert.isString(capped.summary);
    assert.notMatch(capped.summary!, loneSurrogate);
    assert.isTrue(huge.startsWith(capped.summary!.split("\n[task_status truncated")[0]!));
    assert.include(capped.summary!, "ec_thread_read on childThreadId thread:cap-child");
    assert.include(capped.summary!, "resultContextTransferId transfer:cap-result");
    // Most of the budget carries real output, not just the hint.
    assert.isAbove(serialized(capped), ACP_INLINE_CAP_BYTES - 64);

    // With no summary, latestTerminalSummary is the field that gets bounded.
    const terminalOnly = OrchestratorMcpService.capTaskStatusForInline(
      { ...base, summary: null, latestTerminalSummary: "\u00e9".repeat(20_000) },
      ACP_INLINE_CAP_BYTES,
    );
    assert.isAtMost(serialized(terminalOnly), ACP_INLINE_CAP_BYTES);
    assert.isNull(terminalOnly.summary);
    assert.include(terminalOnly.latestTerminalSummary!, "[task_status truncated");
  });

  it.effect(
    "exposes durationMs, activeDurationMs, and summed multi-turn usage on delegate_task (mode: wait) and task_status, with usage: null when absent",
    () =>
      Effect.gen(function* () {
        const childRunId = RunId.make("run:mcp-telemetry-child");
        const attemptId = "attempt:mcp-telemetry-child";
        const rootNodeId = NodeId.make("node:mcp-telemetry-root");
        let withUsage = true;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          providerInstanceId: codexInstanceId,
          driver: "codex",
          childThreadId,
          model: "gpt-5.4",
          status: "completed",
          result: "Telemetry work finished.",
          startedAt: DateTime.makeUnsafe(1_000),
          completedAt: DateTime.makeUnsafe(11_000),
        };
        const child = () =>
          ({
            ...childProjection,
            runs: [
              {
                id: childRunId,
                ordinal: 1,
                status: "completed",
                delegatedTaskId: taskId,
                activeAttemptId: attemptId,
                rootNodeId,
                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                requestedAt: DateTime.makeUnsafe(500),
                startedAt: DateTime.makeUnsafe(1_000),
                completedAt: DateTime.makeUnsafe(11_000),
              },
            ],
            providerTurns: withUsage
              ? [
                  {
                    id: ProviderTurnId.make("provider-turn:telemetry-1"),
                    nodeId: rootNodeId,
                    runAttemptId: attemptId,
                    ordinal: 1,
                    status: "completed",
                    startedAt: DateTime.makeUnsafe(1_200),
                    completedAt: DateTime.makeUnsafe(4_200),
                    turnTokenUsage: {
                      usageScope: "main_agent",
                      usageStatus: "complete",
                      hasSubagents: false,
                      inputTokens: 1_000,
                      cachedInputTokens: 250,
                      outputTokens: 300,
                      reasoningTokens: 40,
                    },
                  },
                  {
                    id: ProviderTurnId.make("provider-turn:telemetry-2"),
                    nodeId: rootNodeId,
                    runAttemptId: attemptId,
                    ordinal: 2,
                    status: "completed",
                    startedAt: DateTime.makeUnsafe(5_000),
                    completedAt: DateTime.makeUnsafe(9_500),
                    tokenUsage: {
                      usedTokens: 1_800,
                      inputTokens: 800,
                      cachedInputTokens: 150,
                      outputTokens: 200,
                      reasoningOutputTokens: 60,
                      updatedAt: "2026-11-23T00:00:09.500Z",
                    },
                  },
                ]
              : [
                  {
                    id: ProviderTurnId.make("provider-turn:telemetry-no-usage"),
                    nodeId: rootNodeId,
                    runAttemptId: attemptId,
                    ordinal: 1,
                    status: "completed",
                    startedAt: DateTime.makeUnsafe(2_000),
                    completedAt: DateTime.makeUnsafe(5_000),
                  },
                ],
          }) as unknown as OrchestrationV2ThreadProjection;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.sync(() => (threadId === parentThreadId ? parentProjection([task]) : child())),
            getThreadEventSequence: () => Effect.succeed(0),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            dispatch: () =>
              Effect.succeed({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const waited = yield* service.delegateTask(scope, {
            task: "Compute telemetry.",
            mode: "wait",
          });
          assert.equal(waited.durationMs, 10_000);
          assert.equal(waited.activeDurationMs, 7_500);
          assert.deepEqual(waited.usage, {
            inputTokens: 1_800,
            cachedInputTokens: 400,
            outputTokens: 500,
            reasoningTokens: 100,
          });

          const polled = yield* service.taskStatus(scope, taskId);
          assert.equal(polled.durationMs, 10_000);
          assert.equal(polled.activeDurationMs, 7_500);
          assert.deepEqual(polled.usage, {
            inputTokens: 1_800,
            cachedInputTokens: 400,
            outputTokens: 500,
            reasoningTokens: 100,
          });

          withUsage = false;
          const withoutUsage = yield* service.taskStatus(scope, taskId);
          assert.equal(withoutUsage.durationMs, 10_000);
          assert.equal(withoutUsage.activeDurationMs, 3_000);
          assert.isNull(withoutUsage.usage);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "exposes durationMs, activeDurationMs, and usage on ec_thread_read top-level and per recentRuns item",
    () =>
      Effect.gen(function* () {
        const readThreadId = ThreadId.make("thread:mcp-read-telemetry");
        const run1Id = RunId.make("run:mcp-read-telemetry-1");
        const run2Id = RunId.make("run:mcp-read-telemetry-2");
        const attempt1 = "attempt:mcp-read-telemetry-1";
        const attempt2 = "attempt:mcp-read-telemetry-2";
        const root1 = NodeId.make("node:mcp-read-telemetry-1");
        const root2 = NodeId.make("node:mcp-read-telemetry-2");
        yield* TestClock.setTime(20_000);
        const shell = {
          id: readThreadId,
          projectId,
          title: "Telemetry Thread",
          lineage: { rootThreadId: readThreadId, parentThreadId: null, relationshipToParent: null },
          createdBy: "user",
          creationSource: "web",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          linkedPullRequest: null,
          titleRegeneration: null,
          branch: null,
          worktreePath: null,
          archivedAt: null,
          deletedAt: null,
          settled: false,
          settledAt: null,
          snoozedUntil: null,
          pinnedAt: null,
          pendingBackgroundTasks: [],
          createdAt: DateTime.makeUnsafe(0),
          updatedAt: DateTime.makeUnsafe(20_000),
        } as unknown as OrchestrationV2ThreadShell;
        const targetRecords = {
          thread: shell,
          runs: [
            {
              id: run1Id,
              ordinal: 1,
              status: "completed",
              activeAttemptId: attempt1,
              rootNodeId: root1,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              requestedAt: DateTime.makeUnsafe(1_000),
              startedAt: DateTime.makeUnsafe(1_000),
              completedAt: DateTime.makeUnsafe(6_000),
            },
            {
              id: run2Id,
              ordinal: 2,
              status: "running",
              activeAttemptId: attempt2,
              rootNodeId: root2,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              requestedAt: DateTime.makeUnsafe(10_000),
              startedAt: DateTime.makeUnsafe(12_000),
              completedAt: null,
            },
          ],
          runtimeRequests: [],
          providerTurns: [
            {
              id: ProviderTurnId.make("provider-turn:read-1"),
              nodeId: root1,
              runAttemptId: attempt1,
              ordinal: 1,
              status: "completed",
              startedAt: DateTime.makeUnsafe(1_500),
              completedAt: DateTime.makeUnsafe(5_000),
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                hasSubagents: false,
                inputTokens: 500,
                cachedInputTokens: 100,
                outputTokens: 120,
                reasoningTokens: 20,
              },
            },
            {
              id: ProviderTurnId.make("provider-turn:read-2"),
              nodeId: root2,
              runAttemptId: attempt2,
              ordinal: 1,
              status: "running",
              startedAt: DateTime.makeUnsafe(15_000),
              completedAt: null,
              tokenUsage: {
                usedTokens: 450,
                inputTokens: 300,
                cachedInputTokens: 50,
                outputTokens: 80,
                reasoningOutputTokens: 10,
                updatedAt: "2026-11-23T00:00:18.000Z",
              },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: (_input, fields) =>
              Effect.succeed(
                (fields as ReadonlyArray<string>).includes("providerTurns")
                  ? ({ providerTurns: targetRecords.providerTurns } as never)
                  : (targetRecords as never),
              ),
            getRunCount: () => Effect.succeed(2),
            getTimelinePage: () =>
              Effect.succeed({
                items: [],
                totalItems: 0,
                nextPosition: null,
                earlierPosition: null,
                hasMore: false,
                hasEarlier: false,
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const read = yield* service.readThread(scope, { threadId: readThreadId });
          assert.equal(read.recentRuns.length, 2);
          assert.equal(read.recentRuns[0]!.runId, run2Id);
          assert.equal(read.recentRuns[0]!.durationMs, 8_000);
          assert.equal(read.recentRuns[0]!.activeDurationMs, 5_000);
          assert.deepEqual(read.recentRuns[0]!.usage, {
            inputTokens: 300,
            cachedInputTokens: 50,
            outputTokens: 80,
            reasoningTokens: 10,
          });

          assert.equal(read.recentRuns[1]!.runId, run1Id);
          assert.equal(read.recentRuns[1]!.durationMs, 5_000);
          assert.equal(read.recentRuns[1]!.activeDurationMs, 3_500);
          assert.deepEqual(read.recentRuns[1]!.usage, {
            inputTokens: 500,
            cachedInputTokens: 100,
            outputTokens: 120,
            reasoningTokens: 20,
          });

          assert.equal(read.thread.durationMs, 13_000);
          assert.equal(read.thread.activeDurationMs, 8_500);
          assert.deepEqual(read.thread.usage, {
            inputTokens: 800,
            cachedInputTokens: 150,
            outputTokens: 200,
            reasoningTokens: 30,
          });
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each([
    {
      name: "antigravity",
      instanceId: antigravityInstanceId,
      driver: ProviderDriverKind.make("antigravity"),
      expectedCapBytes: ACP_INLINE_CAP_BYTES,
    },
    {
      name: "acpRegistry",
      instanceId: acpRegistryInstanceId,
      driver: ProviderDriverKind.make("acpRegistry"),
      expectedCapBytes: ACP_REGISTRY_INLINE_CAP_BYTES,
    },
    {
      name: "codex (uncapped)",
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      expectedCapBytes: undefined,
    },
  ] as const)(
    "applies acpCallerInlineCapBytes via capTaskStatusForInline on synchronous delegate_task (mode: wait) for $name while preserving telemetry",
    ({ instanceId, driver, expectedCapBytes }) =>
      Effect.gen(function* () {
        const childRunId = RunId.make("run:mcp-wait-inline-cap");
        const attemptId = "attempt:mcp-wait-inline-cap";
        const rootNodeId = NodeId.make("node:mcp-wait-inline-cap-root");
        const oversizedSummary = "S".repeat(18_500);
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          providerInstanceId: codexInstanceId,
          driver: "codex",
          childThreadId,
          model: "gpt-5.4",
          status: "completed",
          result: oversizedSummary,
        };
        const child = {
          ...childProjection,
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: "completed",
              delegatedTaskId: taskId,
              activeAttemptId: attemptId,
              rootNodeId,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              requestedAt: DateTime.makeUnsafe(0),
              startedAt: DateTime.makeUnsafe(1_000),
              completedAt: DateTime.makeUnsafe(7_000),
            },
          ],
          providerTurns: [
            {
              id: ProviderTurnId.make("provider-turn:wait-cap-1"),
              nodeId: rootNodeId,
              runAttemptId: attemptId,
              ordinal: 1,
              status: "completed",
              startedAt: DateTime.makeUnsafe(1_500),
              completedAt: DateTime.makeUnsafe(6_000),
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                hasSubagents: false,
                inputTokens: 2_000,
                cachedInputTokens: 600,
                outputTokens: 700,
                reasoningTokens: 120,
              },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const callerScope: McpInvocationScope = {
          ...scope,
          thread: {
            ...scope.thread!,
            providerInstanceId: instanceId,
          },
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? (() => {
                      const baseParent = parentProjection([task], {
                        instanceId,
                        model: "gpt-5.4",
                      });
                      return {
                        ...baseParent,
                        runs: baseParent.runs.map((run) => ({
                          ...run,
                          providerInstanceId: instanceId,
                        })),
                      } as unknown as OrchestrationV2ThreadProjection;
                    })()
                  : child,
              ),
            getThreadEventSequence: () => Effect.succeed(0),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            dispatch: () =>
              Effect.succeed({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({ instanceId, driver, model: "gpt-5.4" }),
            ...(instanceId === codexInstanceId
              ? []
              : [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ]),
          ]),
          adapterRegistryLayer([instanceId, codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(callerScope, {
            task: "Produce large summary.",
            mode: "wait",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
          });
          const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
          if (expectedCapBytes !== undefined) {
            assert.isAtMost(bytes, expectedCapBytes);
            if (expectedCapBytes === ACP_INLINE_CAP_BYTES) {
              assert.isAbove(bytes, ACP_REGISTRY_INLINE_CAP_BYTES);
            }
            assert.include(result.summary ?? "", "[task_status truncated");
          } else {
            assert.equal(result.summary, oversizedSummary);
          }
          assert.equal(result.durationMs, 6_000);
          assert.equal(result.activeDurationMs, 4_500);
          assert.deepEqual(result.usage, {
            inputTokens: 2_000,
            cachedInputTokens: 600,
            outputTokens: 700,
            reasoningTokens: 120,
          });
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "pre-injects AGENTS.md, skills index, and path-filtered lessons into worker and leaf Inspector delegate_task prompts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const primaryRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-delegate-primary-" });
          const secondaryRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-delegate-secondary-",
          });

          yield* fs.writeFileString(
            path.join(primaryRoot, "AGENTS.md"),
            "# Primary Workspace Instructions\nKeep orchestration deterministic.\n",
          );
          const primarySkillDir = path.join(primaryRoot, ".agents", "skills", "browser-check");
          yield* fs.makeDirectory(primarySkillDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(primarySkillDir, "SKILL.md"),
            [
              "---",
              "name: browser-check",
              "description: Run browser preview snapshot assertions.",
              "---",
              "",
              "Always call preview_status before preview_open.",
            ].join("\n"),
          );
          yield* fs.writeFileString(
            path.join(primaryRoot, ".agents", "lessons.md"),
            [
              "## 2026-11-21",
              "",
              "- 11111111 In apps/server/src/mcp/OrchestratorMcpService.ts, clamp timeoutMs via resolveMaxWaitTimeoutMs.",
              '  <!-- ec_lesson: {"updatedAt":"2026-11-21T10:00:00.000Z","occurrences":1} -->',
              "- 22222222 In apps/mobile/src/MetroClient.ts, disable developer FAB during captures.",
              '  <!-- ec_lesson: {"updatedAt":"2026-11-21T11:00:00.000Z","occurrences":1} -->',
            ].join("\n"),
          );

          yield* fs.writeFileString(
            path.join(secondaryRoot, "AGENTS.md"),
            "# Secondary Companion Instructions\nUse companion RPC contracts.\n",
          );

          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          const recordedTasks = yield* Ref.make<
            ReadonlyArray<{
              readonly id: NodeId;
              readonly threadId: ThreadId;
              readonly origin: "app_owned";
              readonly childThreadId: ThreadId;
              readonly providerInstanceId: ProviderInstanceId;
              readonly driver: string;
              readonly model: string;
              readonly prompt: string;
              readonly status: string;
              readonly result: string | null;
            }>
          >([]);

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            ServerConfig.layerTest(primaryRoot, { prefix: "ec-delegate-context-state-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(recordedTasks).pipe(
                  Effect.map((tasks) =>
                    threadId === parentThreadId ? parentProjection(tasks) : childProjection,
                  ),
                ),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  yield* Ref.update(dispatched, (prev) => [...prev, command]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(recordedTasks);
                    const createdTask = {
                      id: NodeId.make(`node:ctx-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "completed",
                      result: "ok",
                    };
                    yield* Ref.set(recordedTasks, [...current, createdTask]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: createdTask } }],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              additionalWorkspaceRoots: [secondaryRoot],
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
                inspector: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            providerRegistryLayer([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ]),
            adapterRegistryLayer([codexInstanceId]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "Primary Project",
                        workspaceRoot: primaryRoot,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Run browser-check and update apps/server/src/mcp/OrchestratorMcpService.ts",
              clientRequestId: "worker-primary",
            });

            yield* service.delegateTask(scope, {
              role: "inspector",
              task: "Inspect apps/server/src/mcp/OrchestratorMcpService.ts",
              clientRequestId: "inspector-primary",
            });

            yield* service.delegateTask(scope, {
              role: "implementation",
              task: `Workspace Root: ${secondaryRoot}\nAudit companion handlers.`,
              clientRequestId: "worker-secondary",
            });

            yield* service.delegateTask(scope, {
              role: "planner",
              task: "Plan the companion handler audit.",
              interactionMode: "default",
              clientRequestId: "planner-primary",
            });
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 4);

          const workerPrompt = requests[0]!.task;
          assert.isTrue(
            workerPrompt.startsWith("Act as the implementation sub-agent for this task."),
          );
          assert.isFalse(isLeafInspectorPrompt(workerPrompt));
          assert.include(workerPrompt, PREINJECTED_ROOT_CONTEXT_GUIDANCE);
          assert.include(workerPrompt, `<preinjected_workspace_context root="${primaryRoot}">`);
          assert.include(workerPrompt, "# Primary Workspace Instructions");
          assert.include(
            workerPrompt,
            "- browser-check (.agents/skills/browser-check/SKILL.md): Run browser preview snapshot assertions.",
          );
          assert.include(workerPrompt, "Always call preview_status before preview_open.");
          assert.include(workerPrompt, "showing 1 top-ranked of 2 total");
          assert.include(workerPrompt, "resolveMaxWaitTimeoutMs");
          assert.notInclude(workerPrompt, "MetroClient.ts");

          const inspectorPrompt = requests[1]!.task;
          assert.isTrue(inspectorPrompt.startsWith(LEAF_INSPECTOR_PROMPT_MARKER));
          assert.isTrue(isLeafInspectorPrompt(inspectorPrompt));
          assert.include(inspectorPrompt, 'ec_scratchpad or ec_checklist with action: "read" only');
          assert.include(inspectorPrompt, PREINJECTED_ROOT_CONTEXT_GUIDANCE);
          assert.include(inspectorPrompt, `<preinjected_workspace_context root="${primaryRoot}">`);
          assert.include(inspectorPrompt, "# Primary Workspace Instructions");
          assert.include(
            inspectorPrompt,
            "- browser-check (.agents/skills/browser-check/SKILL.md): Run browser preview snapshot assertions.",
          );
          assert.notInclude(inspectorPrompt, "Always call preview_status before preview_open.");
          assert.include(inspectorPrompt, "showing 1 top-ranked of 2 total");
          assert.include(inspectorPrompt, "resolveMaxWaitTimeoutMs");
          assert.notInclude(inspectorPrompt, "MetroClient.ts");

          const secondaryPrompt = requests[2]!.task;
          assert.include(
            secondaryPrompt,
            `<preinjected_workspace_context root="${secondaryRoot}">`,
          );
          assert.include(secondaryPrompt, "# Secondary Companion Instructions");
          assert.equal(requests[3]!.interactionMode, "plan");
          assert.isTrue(isPlannerPrompt(requests[3]!.task));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "literal",
    "default",
    "explicit",
    "legacy",
    "wrong-project",
    "wrong-root",
    "later-run",
    "shell",
    "ancestor",
    "retarget",
  ] as const)(
    "scopes pre-injected lessons to the requested delegate_task role with %s selection",
    (selection) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-delegate-role-lessons-" });
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-delegate-role-state-" });
          const configLayer = ServerConfig.layerTest(root, baseDir).pipe(
            Layer.provide(NodeServices.layer),
          );
          const secondary = yield* fs.makeTempDirectoryScoped();
          yield* fs.writeFileString(path.join(secondary, "AGENTS.md"), "# Secondary Role Root");
          if (selection === "literal") {
            const skill = path.join(root, ".agents", "skills", "receipt-review");
            yield* fs.makeDirectory(skill, { recursive: true });
            yield* fs.writeFileString(path.join(skill, "SKILL.md"), "# Receipt review");
          }
          const restricted = "Validate queue receipts before publishing decisions.";
          const registry = Layer.mock(ProjectStore.ProjectStoreV2)({
            list: () =>
              Effect.succeed([{ projectId, workspaceRoot: root } as ProjectStore.ProjectRow]),
          });
          const storedPath = (yield* Effect.gen(function* () {
            const { stateDir } = yield* ServerConfig.ServerConfig;
            return yield* resolveRegisteredProjectLessonPath(root, stateDir, projectId);
          }).pipe(Effect.provide(Layer.merge(configLayer, registry))))!;
          yield* fs.makeDirectory(path.dirname(storedPath), { recursive: true });
          yield* fs.writeFileString(
            storedPath,
            [
              "## 2026-11-22",
              `- 33445566 ${restricted}`,
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
            ].join("\n"),
          );
          yield* fs.writeFileString(path.join(root, "AGENTS.md"), "# Role Lessons Root\n");
          yield* fs.makeDirectory(path.join(root, ".agents"), { recursive: true });
          yield* fs.writeFileString(
            path.join(root, ".agents", "lessons.md"),
            [
              "## 2026-11-22",
              "- [coder-scoped] Keep durable queue order when editing.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
              "- [reviewer-scoped] Check receipts against the diff.",
              '  <!-- ec_lesson: {"roles":["reviewer"],"severity":"high"} -->',
              `- ${restricted}`,
            ].join("\n"),
          );

          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          const recordedTasks = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            registry,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getProjectThreadRecords: ({ threadId }) => {
                const record = parentProjection([]);
                const launch = {
                  ...record.runs[0]!,
                  workspacePreparation:
                    selection === "default"
                      ? { type: "root" as const }
                      : {
                          type: "root" as const,
                          root: selection === "literal" ? literalSeedRoot : root,
                        },
                };
                const proof = {
                  projectId:
                    selection === "wrong-project" ? ProjectId.make("another-project") : projectId,
                  root: selection === "wrong-root" ? secondary : root,
                };
                const proven = { ...launch, lessonRootBinding: proof };
                const runs =
                  selection === "ancestor" && threadId === parentThreadId
                    ? []
                    : selection === "later-run"
                      ? [{ ...proven, ordinal: 2 }, launch]
                      : [selection === "legacy" || selection === "literal" ? launch : proven];
                return Effect.succeed({ ...record, runs });
              },
              getThreadShell: () =>
                Effect.succeed({ ...liveThreadShell(childThreadId), projectId }),
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(recordedTasks).pipe(
                  Effect.map((tasks) =>
                    threadId === parentThreadId
                      ? {
                          ...parentProjection(tasks),
                          messages: [
                            { ...childProjection.messages[0]!, text: "Check the queue receipts." },
                          ],
                          thread: {
                            ...parentProjection(tasks).thread,
                            ...(selection === "shell" ? { worktreePath: root } : {}),
                            ...(selection === "ancestor"
                              ? {
                                  delegatedFrom: {
                                    threadId: childThreadId,
                                    environmentId: scope.environmentId,
                                    title: "Ancestor",
                                  },
                                }
                              : {}),
                          },
                        }
                      : childProjection,
                  ),
                ),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  yield* Ref.update(dispatched, (prev) => [...prev, command]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(recordedTasks);
                    const createdTask = {
                      id: NodeId.make(`node:role-lessons-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "completed",
                      result: "ok",
                    };
                    yield* Ref.set(recordedTasks, [...current, createdTask]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: createdTask } }],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              additionalWorkspaceRoots: [secondary],
              agentRoleAssignments: {
                reviewer: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            providerRegistryLayer([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ]),
            adapterRegistryLayer([codexInstanceId]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "Role Lessons",
                        workspaceRoot: root,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              task:
                selection === "retarget"
                  ? `Check the queue receipts in ${secondary}`
                  : "Check the queue receipts.",
              clientRequestId: "role-lessons-omitted",
            });
            yield* service.delegateTask(scope, {
              role: "review",
              task: "Check the queue receipts.",
              clientRequestId: "role-lessons-review",
            });
          }).pipe(
            (effect) =>
              selection === "literal"
                ? Effect.provide(effect, seedFilesystem(fs, root, secondary))
                : effect,
            Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))),
          );

          const prompts = (yield* Ref.get(dispatched)).flatMap((cmd) =>
            cmd.type === "delegated_task.request" ? [cmd.task] : [],
          );
          assert.lengthOf(prompts, 2);
          if (selection === "retarget") {
            assert.include(prompts[0], "# Secondary Role Root");
            assert.notInclude(prompts[0], restricted);
            return;
          }
          assert.include(prompts[0], "# Role Lessons Root");
          assert.notInclude(prompts[0], "# Secondary Role Root");
          if (selection === "literal") {
            assert.include(prompts[0], "receipt-review (.agents/skills/receipt-review/SKILL.md)");
            assert.include(prompts[0], "[reviewer-scoped]");
          }
          if (selection !== "default" && selection !== "explicit") {
            assert.notInclude(prompts[0], `[33445566] ${restricted}`);
            assert.include(prompts[1], restricted);
            return;
          }
          assert.include(prompts[0], "[coder-scoped]");
          assert.include(prompts[0], "[reviewer-scoped]");
          assert.include(prompts[0], `[33445566] ${restricted}`);
          assert.include(prompts[1], "# Role Lessons Root");
          assert.notInclude(prompts[1], restricted);
          assert.include(prompts[1], "[reviewer-scoped]");
          assert.notInclude(prompts[1], "[coder-scoped]");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "pre-injects <host_environment> once into delegate_task prompts with and without AGENTS.md",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const primaryRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-delegate-host-env-",
          });
          const emptyRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-delegate-host-env-empty-",
          });
          yield* fs.writeFileString(
            path.join(primaryRoot, "AGENTS.md"),
            "# Host Env Rules\nTrust the probe.\n",
          );
          const hostXml = formatHostEnvironmentXml({
            os: "win32",
            arch: "x64",
            shell: "pwsh 7.5.0",
            runtimes: {
              node: "24.1.0",
              python: "3.12.4",
              git: "2.47.1",
              rustc: "1.90.0",
              cargo: "1.90.0",
            },
            cli: { vp: "0.1.0", pnpm: "10.0.0", npm: "10.9.0" },
            browsers: { chrome: "absent", msedge: "absent" },
          });
          const probeCalls = yield* Ref.make(0);

          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          const recordedTasks = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(HostEnvironmentProbe, {
              getSnapshot: () => Effect.die("getSnapshot is unused"),
              getFormattedXml: () => Ref.update(probeCalls, (n) => n + 1).pipe(Effect.as(hostXml)),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(recordedTasks).pipe(
                  Effect.map((tasks) =>
                    threadId === parentThreadId ? parentProjection(tasks) : childProjection,
                  ),
                ),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  yield* Ref.update(dispatched, (prev) => [...prev, command]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(recordedTasks);
                    const createdTask = {
                      id: NodeId.make(`node:host-env-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "completed",
                      result: "ok",
                    };
                    yield* Ref.set(recordedTasks, [...current, createdTask]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: createdTask } }],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              additionalWorkspaceRoots: [emptyRoot],
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            providerRegistryLayer([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ]),
            adapterRegistryLayer([codexInstanceId]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "Host Env",
                        workspaceRoot: primaryRoot,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Fix the queue.",
              clientRequestId: "host-env-primary",
            });
            yield* service.delegateTask(scope, {
              role: "implementation",
              task: `Workspace Root: ${emptyRoot}\nFix the empty root.`,
              clientRequestId: "host-env-empty",
            });
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));

          const prompts = (yield* Ref.get(dispatched)).flatMap((cmd) =>
            cmd.type === "delegated_task.request" ? [cmd.task] : [],
          );
          assert.lengthOf(prompts, 2);
          const hostBlock = `${HOST_ENVIRONMENT_GUIDANCE}\n\n${hostXml}`;
          for (const prompt of prompts) {
            assert.equal(prompt.split(hostXml).length - 1, 1);
            assert.equal(prompt.split(HOST_ENVIRONMENT_GUIDANCE).length - 1, 1);
            assert.include(prompt, hostBlock);
          }
          const [primaryPrompt, emptyPrompt] = prompts as [string, string];
          assert.include(primaryPrompt, `<preinjected_workspace_context root="${primaryRoot}">`);
          assert.include(primaryPrompt, "# Host Env Rules");
          assert.isBelow(
            primaryPrompt.indexOf(hostXml),
            primaryPrompt.indexOf("<preinjected_workspace_context root="),
          );
          assert.include(primaryPrompt, PREINJECTED_STANDING_CHILD_PREAMBLE);
          assert.notInclude(primaryPrompt, STANDING_CHILD_PREAMBLE);
          assert.notInclude(emptyPrompt, "<preinjected_workspace_context root=");
          assert.notInclude(emptyPrompt, PREINJECTED_ROOT_CONTEXT_GUIDANCE);
          assert.include(emptyPrompt, STANDING_CHILD_PREAMBLE);
          assert.notInclude(emptyPrompt, PREINJECTED_STANDING_CHILD_PREAMBLE);
          assert.isAtLeast(yield* Ref.get(probeCalls), 2);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "defers new worktree delegate context, resolves shared and review delegates to the bound run root, and guards the home fallback boundary",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const boundRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-delegate-bound-" });
          yield* fs.writeFileString(
            path.join(boundRoot, "AGENTS.md"),
            "# Bound Workspace Instructions\nStay in the bound checkout.\n",
          );
          const homeRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-delegate-home-" });
          yield* fs.writeFileString(
            path.join(homeRoot, "AGENTS.md"),
            "# Home Fallback Instructions\nFallback only when detached.\n",
          );
          const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-delegate-proj-" });
          const worktreeSha = "cccccccccccccccccccccccccccccccccccccccc";
          const boundRun = {
            ...parentProjection([]).runs[0]!,
            workspacePreparation: { type: "root" as const, root: boundRoot },
          };
          const detachedRef = yield* Ref.make(false);

          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          const recordedTasks = yield* Ref.make<
            ReadonlyArray<{
              readonly id: NodeId;
              readonly threadId: ThreadId;
              readonly origin: "app_owned";
              readonly childThreadId: ThreadId;
              readonly providerInstanceId: ProviderInstanceId;
              readonly driver: string;
              readonly model: string;
              readonly prompt: string;
              readonly status: string;
              readonly result: string | null;
            }>
          >([]);

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(HostProcess.HomeDirectory, homeRoot),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(recordedTasks).pipe(
                  Effect.map((tasks) =>
                    threadId === parentThreadId ? parentProjection(tasks) : childProjection,
                  ),
                ),
              getProjectThreadRecords: ({ threadId: requestedThreadId }) =>
                Ref.get(detachedRef).pipe(
                  Effect.map((detached) =>
                    requestedThreadId === parentThreadId
                      ? ({
                          ...parentProjection([]),
                          runs: detached ? [] : [boundRun],
                        } as never)
                      : ({ ...childProjection, runs: [] } as never),
                  ),
                ),
              getThreadShell: () => Effect.succeed(null),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  yield* Ref.update(dispatched, (prev) => [...prev, command]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(recordedTasks);
                    const createdTask = {
                      id: NodeId.make(`node:bound-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "completed",
                      result: "ok",
                    };
                    yield* Ref.set(recordedTasks, [...current, createdTask]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: createdTask } }],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              additionalWorkspaceRoots: [homeRoot],
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
                reviewer: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            providerRegistryLayer([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ]),
            adapterRegistryLayer([codexInstanceId]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Ref.get(detachedRef).pipe(
                  Effect.map((detached) =>
                    !detached && requestedId === projectId
                      ? Option.some({
                          id: projectId,
                          title: "Bound Project",
                          workspaceRoot: projectRoot,
                        } as Project)
                      : Option.none(),
                  ),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () => Effect.succeed({ commitSha: worktreeSha }),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              task: "Implement the isolated change.",
              mode: "async",
              clientRequestId: "worktree-deferred",
            });
            yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "shared",
              task: "Implement the shared change.",
              mode: "async",
              clientRequestId: "shared-bound",
            });
            yield* service.delegateTask(scope, {
              role: "review",
              task: `Review the shared diff (ignore ${homeRoot}/.ec/config).`,
              mode: "async",
              clientRequestId: "review-bound",
            });
            yield* Ref.set(detachedRef, true);
            yield* service.delegateTask(scope, {
              role: "review",
              task: "Review without an attached project.",
              mode: "async",
              clientRequestId: "review-home-fallback",
            });
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))),
            Effect.provideService(HostProcess.HomeDirectory, homeRoot),
          );

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 4);

          const worktreePrompt = requests[0]!.task;
          assert.notInclude(worktreePrompt, "<preinjected_workspace_context root=");
          assert.deepEqual(requests[0]!.workspaceStrategy, {
            type: "worktree",
            baseRef: worktreeSha,
            startFromOrigin: false,
          });

          assert.include(requests[1]!.task, `<preinjected_workspace_context root="${boundRoot}">`);
          assert.include(requests[1]!.task, "# Bound Workspace Instructions");
          assert.isUndefined(requests[1]!.workspaceStrategy);

          assert.include(requests[2]!.task, `<preinjected_workspace_context root="${boundRoot}">`);
          assert.include(requests[2]!.task, "# Bound Workspace Instructions");
          assert.notInclude(requests[2]!.task, "# Home Fallback Instructions");

          assert.include(requests[3]!.task, `<preinjected_workspace_context root="${homeRoot}">`);
          assert.include(requests[3]!.task, "# Home Fallback Instructions");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { env: {}, cap: 3 },
    { env: { ECCODE_MCP_MAX_ACTIVE_LEAF_INSPECTORS: "2" }, cap: 2 },
    { env: { ECCODE_MCP_MAX_ACTIVE_LEAF_INSPECTORS: "0" }, cap: 1 },
    { env: { ECCODE_MCP_MAX_ACTIVE_LEAF_INSPECTORS: "22" }, cap: 8 },
  ])(
    "admits $cap concurrent Inspector dispatches and keeps each reservation until it settles",
    ({ env, cap }) =>
      Effect.gen(function* () {
        const entered = yield* Queue.unbounded<void>();
        const gates = yield* Effect.forEach(Array.from({ length: cap }), () =>
          Deferred.make<void>(),
        );
        const tasks = yield* Ref.make<OrchestrationV2ThreadProjection["subagents"]>([]);
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(HostProcess.Environment, env),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Ref.get(tasks).pipe(
                Effect.map((recorded) =>
                  threadId === parentThreadId ? parentProjection(recorded) : childProjection,
                ),
              ),
            delegatedTaskResultPending: () => Effect.succeed(false),
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type !== "delegated_task.request")
                  return yield* Effect.die("Unexpected command");
                const ordinal = Number(command.task.at(-1));
                yield* Queue.offer(entered, undefined);
                const gate = gates[ordinal];
                if (gate === undefined)
                  return yield* Effect.die("An over-cap dispatch was admitted");
                yield* Deferred.await(gate);
                const recorded = parentProjection([
                  {
                    id: NodeId.make(`inspector-task-${ordinal}`),
                    origin: "app_owned",
                    threadId: parentThreadId,
                    childThreadId,
                    providerInstanceId: codexInstanceId,
                    model: "gpt-5.4",
                    prompt: command.task,
                    status: "running",
                    result: null,
                  },
                ]).subagents[0]!;
                yield* Ref.update(tasks, (current) => [...current, recorded]);
                return {
                  sequence: ordinal + 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: recorded } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            agentRoleAssignments: { inspector: { instanceId: codexInstanceId, model: "gpt-5.4" } },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const dispatch = (ordinal: number) =>
            service.delegateTask(scope, {
              role: "inspector",
              task: `Inspect area ${ordinal}`,
              clientRequestId: `inspector-request-${ordinal}`,
            });
          const workers = yield* Effect.forEach(gates, (_, ordinal) =>
            dispatch(ordinal).pipe(Effect.forkChild({ startImmediately: true })),
          );
          yield* Queue.takeN(entered, cap);
          const rejected = yield* dispatch(cap).pipe(Effect.flip);
          assert.equal(rejected.code, "invalid_request");
          assert.include(rejected.message, `limit of ${cap}`);

          yield* Deferred.succeed(gates[0]!, undefined);
          yield* Fiber.join(workers[0]!);
          const stillFull = yield* dispatch(cap + 1).pipe(Effect.flip);
          assert.equal(stillFull.code, "invalid_request");
          assert.include(stillFull.message, `limit of ${cap}`);

          yield* Effect.forEach(gates.slice(1), (gate) => Deferred.succeed(gate, undefined));
          const admitted = yield* Effect.forEach(workers.slice(1), Fiber.join);
          assert.lengthOf(admitted, cap - 1);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each([
    { name: "ten-minute default", timeoutMs: undefined, budgetMs: 600_000 },
    { name: "one-hour maximum", timeoutMs: 3_600_000, budgetMs: 3_600_000 },
  ])("keeps a secret request pending for its $name", (scenario) =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed({ ...parentProjection([]), turnItems: [] }),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
              Effect.andThen(Deferred.succeed(pending, undefined)),
              Effect.as({} as never),
            );
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
            ...(scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs }),
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Ref.get(runId).pipe(
              Effect.map((id) => {
                const projection = parentProjection([]);
                return {
                  ...projection,
                  runs: projection.runs.map((run) => ({ ...run, id })),
                  turnItems: [],
                };
              }),
            ),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return (
              command.secretStatus === "pending"
                ? Queue.offer(pending, {
                    commandId: command.commandId,
                    turnItemId: command.turnItemId,
                  })
                : Effect.void
            ).pipe(Effect.as({} as never));
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("pi")]: {
                driver: ProviderDriverKind.make("pi"),
                enabled: true,
              },
              [ProviderInstanceId.make("acpRegistry")]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
              },
              [antigravityInstanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
              },
              [projectDisabledInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
          }),
          adapterRegistryLayer([
            codexInstanceId,
            projectDisabledInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
            disabledAntigravityInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                  ],
                  promptInjectedValues: ["high"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) => model(slug, { isLegacy: slug === "oc/m03" })),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (
      search?: string,
      agentRoleAssignments?: Record<string, { instanceId: ProviderInstanceId; model: string }>,
    ) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadRecords: () =>
                    Effect.succeed(
                      parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                    ),
                }),
                ServerSettings.layerTest({
                  favorites: [
                    { provider: codexInstanceId, model: "gpt-4" },
                    { provider: opencodeInstanceId, model: "oc/m10" },
                  ],
                  providerInstances: {
                    [codexInstanceId]: { driver: "codex", enabled: true },
                    [opencodeInstanceId]: { driver: "opencode", enabled: true },
                  },
                  providerModelPreferences: {
                    [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
                  },
                  ...(agentRoleAssignments === undefined ? {} : { agentRoleAssignments }),
                }),
                providerRegistryLayer(catalog),
                adapterRegistryLayer([codexInstanceId, opencodeInstanceId]),
                Layer.mock(ProjectService.ProjectService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              ),
            ),
          ),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, keeps pinned models, and narrows to resolved teammates in team mode",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
          const teamCapabilities = yield* capabilitiesWith(undefined, {
            orchestrator: { instanceId: codexInstanceId, model: "gpt-6" },
            coder: { instanceId: opencodeInstanceId, model: "oc/m05" },
            inspector: { instanceId: opencodeInstanceId, model: "oc/m01" },
          });
          assert.deepEqual(listing(teamCapabilities), [
            { id: codexInstanceId, models: ["gpt-6"], omitted: 0 },
            { id: opencodeInstanceId, models: ["oc/m05", "oc/m01"], omitted: 0 },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4" },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect(
    "lists only resolved teammates, caches them per project, and recomputes on provider or settings change",
    () =>
      Effect.gen(function* () {
        const opencodeInstanceId = ProviderInstanceId.make("opencode");
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const otherProjectId = ProjectId.make("project:mcp-capabilities-other");
        const otherThreadId = ThreadId.make("thread:mcp-capabilities-other");
        const model = (slug: string) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        });
        let providers: ReadonlyArray<ServerProvider> = [
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
            models: [model("gpt-6"), model("gpt-5")],
          },
          {
            ...providerSnapshot({
              instanceId: opencodeInstanceId,
              driver: ProviderDriverKind.make("opencode"),
            }),
            models: [model("oc/m05"), model("oc/m07")],
          },
          // A roster slot pointing at a disabled provider is omitted entirely.
          providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-1",
            enabled: false,
          }),
        ];
        const otherParent = {
          thread: {
            id: otherThreadId,
            projectId: otherProjectId,
            title: "Other project parent",
            runtimeMode: "full-access",
            interactionMode: "default",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-6" },
          },
          runs: [],
          contextTransfers: [],
          subagents: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerSettings = ServerSettings.layerTest({
          providerInstances: {
            [codexInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
            [opencodeInstanceId]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
            [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
          },
          agentRoleAssignments: {
            orchestrator: { instanceId: codexInstanceId, model: "gpt-6" },
            coder: { instanceId: opencodeInstanceId, model: "oc/m05" },
            reviewer: { instanceId: claudeInstanceId, model: "claude-1" },
          },
        });
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection([]) : otherParent),
          }),
          layerSettings,
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
          }),
          adapterRegistryLayer([codexInstanceId, opencodeInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const otherScope: McpInvocationScope = {
          ...scope,
          requestNamespace: "provider-session:mcp-capabilities-other",
          thread: {
            threadId: otherThreadId,
            providerSessionId: "provider-session:mcp-capabilities-other",
            providerInstanceId: codexInstanceId,
          },
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          const resolved = (result: OrchestratorMcpCapabilitiesResult) =>
            result.providers.map((provider) => [
              provider.providerInstanceId,
              provider.models.map((entry) => entry.id),
            ]);

          // Team mode returns resolved entries (id/model/constraints), nothing else.
          const first = yield* service.capabilities(scope);
          assert.deepEqual(
            first.providers.map((provider) => ({
              providerInstanceId: provider.providerInstanceId,
              driverKind: provider.driverKind,
              displayName: provider.displayName,
              models: provider.models,
              canRunChildTask: provider.canRunChildTask,
              canRunCrossProviderChildTask: provider.canRunCrossProviderChildTask,
              constraints: provider.constraints,
            })),
            [
              {
                providerInstanceId: codexInstanceId,
                driverKind: ProviderDriverKind.make("codex"),
                displayName: null,
                models: [{ id: "gpt-6" }],
                canRunChildTask: true,
                canRunCrossProviderChildTask: true,
                constraints: [],
              },
              {
                providerInstanceId: opencodeInstanceId,
                driverKind: ProviderDriverKind.make("opencode"),
                displayName: null,
                models: [{ id: "oc/m05" }],
                canRunChildTask: true,
                canRunCrossProviderChildTask: true,
                constraints: [],
              },
            ],
          );

          // The same project's second call reuses the cached listing.
          const second = yield* service.capabilities(scope);
          assert.strictEqual(first.providers, second.providers);

          // A provider snapshot change recomputes it.
          providers = [
            ...providers,
            providerSnapshot({
              instanceId: ProviderInstanceId.make("pi"),
              driver: ProviderDriverKind.make("pi"),
              model: "pi-1",
            }),
          ];
          const third = yield* service.capabilities(scope);
          assert.notStrictEqual(first.providers, third.providers);
          assert.deepEqual(resolved(third), resolved(first));

          // A settings change recomputes it too.
          yield* settings.updateSettings({
            agentRoleAssignments: {
              orchestrator: { instanceId: codexInstanceId, model: "gpt-6" },
              coder: { instanceId: opencodeInstanceId, model: "oc/m07" },
              reviewer: { instanceId: claudeInstanceId, model: "claude-1" },
            },
          });
          const fourth = yield* service.capabilities(scope);
          assert.notStrictEqual(third.providers, fourth.providers);
          assert.deepEqual(resolved(fourth), [
            [codexInstanceId, ["gpt-6"]],
            [opencodeInstanceId, ["oc/m07"]],
          ]);

          // Each caller project keeps its own entry: another project's override
          // recomputes that project and leaves this one cached.
          const otherFirst = yield* service.capabilities(otherScope);
          const otherSecond = yield* service.capabilities(otherScope);
          assert.strictEqual(otherFirst.providers, otherSecond.providers);
          assert.notStrictEqual(otherFirst.providers, fourth.providers);
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [otherProjectId]: {
                providerInstances: { [codexInstanceId]: { enabled: false } },
              },
            },
          });
          const otherThird = yield* service.capabilities(otherScope);
          assert.notStrictEqual(otherFirst.providers, otherThird.providers);
          assert.deepEqual(resolved(otherThird), [[opencodeInstanceId, ["oc/m07"]]]);
          const fifth = yield* service.capabilities(scope);
          assert.strictEqual(fourth.providers, fifth.providers);

          // A provider disabled globally drops out of the resolved roster.
          yield* settings.updateProviderInstance({
            operation: "upsert",
            instanceId: opencodeInstanceId,
            instance: { driver: ProviderDriverKind.make("opencode"), enabled: false },
          });
          const sixth = yield* service.capabilities(scope);
          assert.deepEqual(resolved(sixth), [[codexInstanceId, ["gpt-6"]]]);
        }).pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(dependencies),
              Layer.provideMerge(layerSettings),
            ),
          ),
        );
      }),
  );

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<unknown> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: museInstanceId,
          model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(availability === "already advertised" ? model : "muse-spark-1.3"),
            ]),
            refreshInstance: (instanceId) =>
              Effect.sync(() => {
                refreshedInstances.push(instanceId);
                return [provider(availability === "still unavailable" ? "muse-spark-1.3" : model)];
              }),
          }),
          adapterRegistryLayer([museInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: museInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [museInstanceId],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("rejects delegation to a provider without a registered adapter", () =>
    Effect.gen(function* () {
      const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
      const forkShadow = yield* buildUnavailableProviderSnapshot({
        driverKind: "forkOnly",
        instanceId: forkOnlyInstanceId,
        reason: "Driver 'forkOnly' is not registered in this build.",
        checkedAt: "2026-09-13T00:00:00.000Z",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const byInstance = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: forkOnlyInstanceId },
            mode: "async",
            clientRequestId: "delegate-fork-1",
          })
          .pipe(Effect.flip);
        assert.equal(byInstance.code, "provider_unavailable");
        assert.isTrue(byInstance.message.includes("No V2 provider adapter is registered."));

        const byDriver = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("forkOnly") },
            mode: "async",
            clientRequestId: "delegate-fork-2",
          })
          .pipe(Effect.flip);
        assert.equal(byDriver.code, "provider_unavailable");
        assert.isTrue(
          byDriver.message.includes("No V2 provider adapter is registered for driver forkOnly."),
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports the dispatch cause instead of the generic wrapper when delegating fails", () =>
    Effect.gen(function* () {
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: new Error("refused by the orchestrator"),
              }) as never,
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const error = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            mode: "async",
            clientRequestId: "delegate-dispatch-cause",
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      assert.equal(error.code, "orchestration_error");
      assert.equal(error.message, "Unable to create delegated task: refused by the orchestrator");
    }),
  );

  it.effect.each([
    { failingType: "thread.create", prefix: "Unable to create thread 1: " },
    { failingType: "message.dispatch", prefix: "Unable to start thread 1: " },
    {
      failingType: "thread.created.record",
      prefix: "Unable to record thread 1 in the parent timeline: ",
    },
  ] as const)(
    "reports the dispatch cause instead of the generic wrapper when create_threads' $failingType dispatch fails",
    ({ failingType, prefix }) =>
      Effect.gen(function* () {
        const childThreadId = ThreadId.make("thread:mcp-providers-create-child");
        const childShell = {
          thread: {
            id: childThreadId,
            title: "Child",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          },
          runs: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childShell),
            dispatch: (command) =>
              command.type === failingType
                ? Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("refused by the orchestrator"),
                    }) as never,
                  )
                : Effect.succeed({ storedEvents: [] } as never),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .createThreads(scope, {
              threads: [{ prompt: "Summarize the diff." }],
              clientRequestId: `create-threads-dispatch-cause-${failingType}`,
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        assert.equal(error.code, "orchestration_error");
        assert.equal(error.message, `${prefix}refused by the orchestrator`);
      }),
  );

  it.effect("an unadvertised model refusal names advertised slugs to retry with", () =>
    Effect.gen(function* () {
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...codex,
            models: [
              { slug: "claude-opus-4-1", isLegacy: true },
              ...Array.from({ length: 9 }, (_, index) => ({ slug: `claude-opus-5-${index + 1}` })),
            ].map((model) => ({ ...model, name: model.slug, isCustom: false, capabilities: null })),
            version: "2.1.302",
            updateRequiredModels: [
              { slug: "claude-fable-5-2", name: "Claude Fable 5.2", minVersion: "2.1.321" },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const refuse = (model: string) =>
          service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target: { providerInstanceId: codexInstanceId, model },
              mode: "async",
              clientRequestId: `delegate-unadvertised-${model}`,
            })
            .pipe(Effect.flip);

        const prefixed = yield* refuse("anthropic/claude-opus-5-3");
        assert.equal(prefixed.code, "model_unavailable");
        assert.equal(
          prefixed.message,
          "Model anthropic/claude-opus-5-3 is not advertised by provider codex. " +
            "Did you mean claude-opus-5-3?",
        );

        const unmatched = yield* refuse("opus-5.5");
        assert.equal(
          unmatched.message,
          "Model opus-5.5 is not advertised by provider codex. Advertised models: " +
            "claude-opus-5-1, claude-opus-5-2, claude-opus-5-3, claude-opus-5-4, claude-opus-5-5, " +
            "claude-opus-5-6, claude-opus-5-7, claude-opus-5-8 and 2 more; " +
            "orchestrator_capabilities with search finds them.",
        );

        const updateRequired = yield* refuse("claude-fable-5-2");
        assert.equal(updateRequired.code, "model_unavailable");
        assert.include(updateRequired.message, "v2.1.302");
        assert.include(updateRequired.message, "2.1.321");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: altInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== codexInstanceId),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            instanceId === codexInstanceId
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId,
                    instanceId,
                  }),
                )
              : Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: altInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId, altInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest(),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect(
    "retrying an accepted driver-only delegation replays even after the project disables every candidate",
    () =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const accepted = yield* Ref.make(false);
        const everyCandidateDisabled = yield* Ref.make(false);
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Ref.get(accepted).pipe(
                Effect.map((isAccepted) =>
                  threadId === parentThreadId
                    ? parentProjection(isAccepted ? [task] : [])
                    : childProjection,
                ),
              ),
            hasReceipt: () => Ref.get(accepted),
            isProviderInstanceEnabledForProject: () =>
              Ref.get(everyCandidateDisabled).pipe(Effect.map((disabled) => !disabled)),
            assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
              Effect.all([Ref.get(accepted), Ref.get(everyCandidateDisabled)]).pipe(
                Effect.flatMap(([isAccepted, disabled]) =>
                  isAccepted || !disabled
                    ? Effect.void
                    : Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      ),
                ),
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(Ref.set(accepted, true)),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: task },
                    },
                  ],
                } as never),
              ),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: altInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, altInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ServerSettings.layerTest(),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const first = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("codex") },
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.equal(first.status, "running");

          yield* Ref.set(everyCandidateDisabled, true);

          const retry = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("codex") },
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.equal(retry.status, "running");

          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 2);
          const retryCommand = commands[1] as {
            modelSelection: { instanceId: string; model: string };
          };
          assert.equal(retryCommand.modelSelection.instanceId, codexInstanceId);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
          [codexInstanceId, altInstanceId].map((instanceId) => ({
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () =>
              Effect.die("These tests exercise committed commands before provider execution."),
          })),
        );
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-create-retry", runtimePolicyOverride: { cwd } },
          layerRegistry,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const layerSettings = ServerSettings.layerTest({
          providerInstances: {
            [codexInstanceId]: { driver: "codex", enabled: true },
            [altInstanceId]: { driver: "codex", enabled: true },
          },
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
          },
        });
        const layerThreads = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layerOrchestrator),
          Layer.provide(
            LegacyV1ThreadImporter.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(layerDatabase),
            ),
          ),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
          Layer.provideMerge(layerSettings),
        );
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerRegistry,
              layerSettings,
              providerRegistryLayer([
                providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
                providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
              ]),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Create a thread.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altInstanceId, model: "gpt-5.5" };
          assert.equal(first.threads.length, 1);
          assert.equal(child.providerInstanceId, selection.instanceId);
          assert.equal(child.model, selection.model);
          assert.deepEqual(yield* service.createThreads(scope, request), first);

          // The creation receipt exists, but this prompt has not been accepted yet.
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          const started = yield* service.createThreads(scope, withPrompt);
          assert.equal(started.threads[0]?.threadId, child.threadId);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, selection);
          assert.equal(before.messages.length, 1);
          const empty = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "empty",
          });
          const raised = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          });
          const raisedId = raised.threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created-thread"),
            threadId: raisedId,
            runtimeMode: "full-access",
          });
          const rejected = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "runtime_mode_escalation_denied");
          assert.equal((yield* orchestrator.getThreadProjection(raisedId)).runs.length, 0);

          const emojiAtLimit = yield* service.createThreads(scope, {
            threads: [{ ...request.threads[0]!, prompt: `${"a".repeat(76)}😀 and more work.` }],
            clientRequestId: "emoji-title",
          });
          const titled = yield* orchestrator.getThreadProjection(emojiAtLimit.threads[0]!.threadId);
          assert.equal(titled.thread.title, `${"a".repeat(76)}...`);
          // One commit holds a prompted thread and its run, so no client sees it idle between.
          const promptedCommits = yield* orchestrator
            .streamStoredEventsFrom({ threadId: titled.thread.id })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "thread.created" || event.type === "run.created",
              ),
              Stream.take(2),
              Stream.runCollect,
            );
          assert.equal(promptedCommits[0]?.commandId, promptedCommits[1]?.commandId);

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexInstanceId]: { enabled: false },
                  [altInstanceId]: { enabled: false },
                },
              },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          const after = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(after.thread.modelSelection, selection);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(after.messages, before.messages);

          const freshError = yield* service
            .createThreads(scope, {
              ...request,
              clientRequestId: "fresh",
            })
            .pipe(Effect.flip);
          assert.equal(freshError.code, "provider_unavailable");
          const promptError = yield* service
            .createThreads(scope, {
              ...withPrompt,
              clientRequestId: "empty",
            })
            .pipe(Effect.flip);
          assert.equal(promptError.code, "invalid_request");
          assert.include(promptError.message, "disabled");
          const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
          assert.equal(untouched.messages.length, 0);
          assert.equal(untouched.runs.length, 0);
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["local", "remote", "planner"] as const)(
    "blocking %s delegation persists the Plan Mode summary or preserves the wake on cancellation",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          {
            instanceId: codexInstanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("The child never starts: the effect worker is off."),
          },
        ]);
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-wait-cancelled" },
          layerRegistry,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const layerSettings = ServerSettings.layerTest({
          providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        });
        const layerThreads = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layerOrchestrator),
          Layer.provide(
            LegacyV1ThreadImporter.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(layerDatabase),
            ),
          ),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
          Layer.provideMerge(layerSettings),
        );
        const waiting = yield* Deferred.make<void>();
        const layerWatchedThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            return {
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            } satisfies ThreadManagementService.ThreadManagementService["Service"];
          }),
        ).pipe(Layer.provideMerge(layerThreads));
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        // Records the task as the real delegation does once the linked environment launched it.
        const layerRemoteDelegation = Layer.unwrap(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (_scope, input) =>
                Effect.gen(function* () {
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild,
                    completionWake: "settled_only",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return { taskId: parent.subagents[0]!.id };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed(null),
            });
          }),
        ).pipe(Layer.provide(layerWatchedThreads));
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerWatchedThreads),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-wait-" })),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              layerRegistry,
              layerSettings,
              providerRegistryLayer([
                providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
              ]),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              layerRemoteDelegation,
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate a review and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const call = yield* service
            .delegateTask(scope, {
              task: placement === "planner" ? "Plan the routing change." : "Review the change.",
              ...(placement === "planner"
                ? { role: "planner", recordToScratchpad: { heading: "Routing plan" } }
                : {}),
              ...(placement === "remote"
                ? { target: { environmentId: remoteChild.environmentId } }
                : {}),
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          if (placement === "planner") {
            const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
            const childId = task.childThreadId!;
            const child = yield* orchestrator.getThreadProjection(childId);
            const run = child.runs[0]!;
            assert.equal(child.thread.interactionMode, "plan");
            assert.include(
              child.messages.find((message) => message.id === run.userMessageId)?.text ?? "",
              "[[egresscode:planner:v1]]",
            );
            const now = yield* DateTime.now;
            const markdown =
              "## Routing plan\n\n1. Reproduce the fallback.\n2. Update and verify the routing.";
            const item = (ordinal: number, id: string) => ({
              id: TurnItemId.make(id),
              threadId: childId,
              runId: run.id,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed" as const,
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            });
            const planItem = {
              ...item(3, "item:planner-plan"),
              type: "proposed_plan",
              planId: PlanId.make("plan:routing"),
              markdown,
              streaming: false,
            } as const;
            const turnItems = [
              {
                ...item(1, "item:planner-commentary"),
                type: "assistant_message",
                phase: "commentary",
                messageId: MessageId.make("message:planner-commentary"),
                text: "I'll inspect the routing before proposing a plan.",
                streaming: false,
              },
              {
                ...item(2, "item:planner-tool"),
                type: "command_execution",
                input: "rg routing",
              },
              planItem,
            ] as const;
            const eventSink = yield* EventSink.EventSinkV2;
            yield* eventSink.write({
              commandId: CommandId.make("command:planner:complete"),
              events: [
                ...turnItems.map((turnItem) => ({
                  id: EventId.make(`event:${turnItem.id}`),
                  type: "turn-item.updated" as const,
                  threadId: childId,
                  runId: run.id,
                  occurredAt: now,
                  payload: turnItem,
                })),
                {
                  id: EventId.make("event:planner:completed-run"),
                  type: "run.updated",
                  threadId: childId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "completed", startedAt: now, completedAt: now },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTask(childId);
            const waited = yield* Fiber.join(call);
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const transfer = parent.contextTransfers.find(
              (entry) => entry.type === "subagent_result",
            );
            const recorded = (yield* readTeamScratchpad(parentThreadId)).entries.find(
              (entry) => entry.heading === "Routing plan",
            );
            assert.equal(parent.subagents.find((entry) => entry.id === task.id)?.result, markdown);
            assert.equal(transfer?.sourcePoint.turnItemId, planItem.id);
            assert.equal(waited.status, "completed");
            assert.equal(waited.summary, markdown);
            assert.equal(waited.resultContextTransferId, transfer?.id);
            assert.isFalse(waited.waitTimedOut);
            assert.isTrue(recorded?.text.endsWith(`\n${markdown}`));
            return;
          }
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(call);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(
            task?.completionWake,
            "always",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
          let delegated = false;
          const layerDependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentModelSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: null,
                        event: { type: "subagent.updated", payload: task },
                      },
                    ],
                  } as never),
                ),
            }),
            ServerSettings.layerTest(),
            providerRegistryLayer([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver,
                model: "gpt-5.4",
                enabled: testCase.inheritedEnabled,
              }),
              providerSnapshot({
                instanceId: codexAltInstanceId,
                driver: testCase.candidateDriver,
                model: "codex-alt-model",
                enabled: testCase.peerEnabled,
              }),
            ]),
            adapterRegistryLayer(
              testCase.name === "explicit-disabled-without-adapter"
                ? [codexAltInstanceId]
                : [codexInstanceId, codexAltInstanceId],
            ),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              testCase.name === "inherited-unavailable"
                ? undefined
                : testCase.explicit
                  ? ({
                      providerInstanceId:
                        testCase.selectedInstanceId === null
                          ? codexInstanceId
                          : testCase.selectedInstanceId,
                    } as const)
                  : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://ec.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
    ) =>
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed(threadId === boundThreadId ? boundThread : null),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  workspaceRoot: "/repo/scheduled",
                  defaultModelSelection: saved.modelSelection,
                } as Project),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.succeed({ tasks }),
              upsert: () =>
                Ref.update(upserted, (count) => count + 1).pipe(Effect.as({ task: saved })),
            }),
          ),
        ),
      );

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(service([task({})], null, upserted)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("lists only the named task within the requested project", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const first = task({});
        const second = task({ id: ScheduledTaskId.make("scheduled-task:second") });
        const elsewhere = task({
          id: ScheduledTaskId.make("scheduled-task:elsewhere"),
          projectId: ProjectId.make("project:elsewhere"),
        });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([first, second, elsewhere], null, upserted)),
        );
        const ids = (input: OrchestratorMcpListScheduledTasksInput) =>
          mcp
            .listScheduledTasks(supervisedClient, input)
            .pipe(Effect.map(({ tasks }) => tasks.map((summary) => summary.scheduledTaskId)));
        assert.deepEqual(yield* ids({ scheduledTaskId: second.id }), [second.id]);
        assert.deepEqual(yield* ids({ projectId, scheduledTaskId: elsewhere.id }), []);
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const hook = task({});
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const created = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([hook], null, upserted)),
        );
        assert.equal(created.webhookUrl, "https://ec.example/hooks/secret");
        const converted = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([timer], null, upserted, hook)),
        );
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect("reports a saved task even when its bound thread cannot be read", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const lookups = yield* Ref.make(0);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  NodeCrypto.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadShell: (threadId) =>
                      Ref.getAndUpdate(lookups, (count) => count + 1).pipe(
                        Effect.flatMap((count) =>
                          count === 0
                            ? Effect.succeed(
                                liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                              )
                            : Effect.fail(new OrchestratorProjectionError({ threadId })),
                        ),
                      ),
                  }),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    list: () => Effect.succeed({ tasks: [bound] }),
                    upsert: () =>
                      Ref.update(upserted, (count) => count + 1).pipe(Effect.as({ task: bound })),
                  }),
                ),
              ),
            ),
          ),
        );
        const updated = yield* mcp.updateScheduledTask(supervisedClient, {
          scheduledTaskId: bound.id,
          prompt: "Something else",
        });
        assert.equal(yield* Ref.get(upserted), 1);
        assert.equal(updated.scheduledTaskId, bound.id);
        assert.equal(updated.webhookUrl, undefined);
      }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      task: ScheduledTask = existing,
      inputs?: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
      } = { project: existing.modelSelection },
    ) =>
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)(git)),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
            }),
            ServerSettings.layerTest(
              defaults.environment === undefined
                ? {}
                : { defaultModelSelection: defaults.environment },
            ),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.succeed({ tasks: [task] }),
              upsert: (input) =>
                Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                  Effect.andThen(
                    inputs === undefined
                      ? Effect.void
                      : Ref.update(inputs, (all) => [...all, input]),
                  ),
                  Effect.as({ task }),
                ),
            }),
          ),
        ),
      );
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              existing,
              inputs,
              { project: null, environment: environmentDefault },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [environmentDefault],
        );
      }),
    );

    it.effect.each([
      {
        name: "drops an emoji the limit splits",
        prompt: `${"a".repeat(79)}😀 rest`,
        title: "a".repeat(79),
      },
      {
        name: "keeps an emoji that ends at the limit",
        prompt: `${"a".repeat(78)}😀 rest`,
        title: `${"a".repeat(78)}😀`,
      },
    ])("a prompt-derived title $name", ({ prompt, title }) =>
      Effect.gen(function* () {
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              existing,
              inputs,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt, schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.title),
          [title],
        );
      }),
    );

    it.effect("keeps one thread when fresh sessions are turned off before the first run", () =>
      Effect.gen(function* () {
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              { ...existing, threadMode: "fresh_session" },
              inputs,
            ),
          ),
        );
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          freshSession: false,
        });
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          bindToCurrentThread: false,
        });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.threadMode),
          ["continue", "new_thread"],
        );
      }),
    );

    it.effect(
      "refuses unbinding into fresh sessions in one call, which would keep the thread",
      () =>
        Effect.gen(function* () {
          const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
                {
                  ...existing,
                  threadId: ThreadId.make("thread:scheduled-base"),
                  threadMode: "continue",
                },
                inputs,
              ),
            ),
          );
          const refused = yield* mcp
            .updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              bindToCurrentThread: false,
              freshSession: true,
            })
            .pipe(Effect.flip);
          assert.include(refused.message, "first unbind it");
          assert.deepEqual(yield* Ref.get(inputs), []);
        }),
    );

    it.effect("follows the default branch when a task is unbound from its thread", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(masterRepository, saved, {
              ...existing,
              threadId: ThreadId.make("thread:scheduled-base"),
              threadMode: "continue",
            }),
          ),
        );
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          bindToCurrentThread: false,
        });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("keeps the saved workspace when an unbound task stays unbound", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          bindToCurrentThread: false,
        });
        assert.deepEqual(yield* Ref.get(saved), [{ type: "root" }]);
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no remote, main and master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/heads/main"],
        baseRef: "main",
      },
      {
        name: "no remote, neither main nor master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/develop"],
        baseRef: "main",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "origin/main",
      },
      {
        name: "no recorded HEAD, master only on the remote",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "no recorded HEAD, local main and master only on the remote",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "no recorded HEAD, nothing conventional on the remote, local main",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/main", "refs/remotes/origin/develop"],
        baseRef: "main",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
      {
        name: "a remote not called origin, no recorded HEAD",
        remote: "upstream",
        remoteDefault: null,
        refs: ["refs/remotes/upstream/main"],
        baseRef: "upstream/main",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });
  it.effect(
    "reports the child run's selection after a restart and the thread selection before launch",
    () =>
      Effect.gen(function* () {
        const runSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent-personal"),
          model: "claude-opus-4-6",
          options: [
            { id: "effort", value: "max" },
            { id: "fastMode", value: true },
          ],
        } as const;
        const threadSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        let hasRun = true;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent-work"),
          model: "claude-sonnet-4-6",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection([task])
                  : ({
                      ...childProjection,
                      thread: { ...childProjection.thread, modelSelection: threadSelection },
                      runs: hasRun
                        ? [
                            {
                              id: RunId.make("run:mcp-restarted-child"),
                              ordinal: 1,
                              status: "running",
                              modelSelection: runSelection,
                              activeAttemptId: "attempt:mcp-restarted-child",
                            },
                          ]
                        : [],
                      // Claude ran the requested Opus on Sonnet.
                      providerTurns: [
                        {
                          runAttemptId: "attempt:mcp-restarted-child",
                          ordinal: 1,
                          model: "claude-sonnet-4-6",
                        },
                      ],
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          for (const [selection, executedModel] of [
            [runSelection, "claude-sonnet-4-6"],
            [threadSelection, null],
          ] as const) {
            const result = yield* service.taskStatus(scope, taskId);
            assert.equal(result.providerInstanceId, selection.instanceId);
            assert.equal(result.model, selection.model);
            assert.deepEqual(result.options, selection.options);
            assert.equal(result.executedModel, executedModel);
            hasRun = false;
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const cases = [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object",
            target: { options: {} },
            expected: { ...inherited, options: [] },
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          ...(["implementation", "inspector"] as const).map((role) => ({
            name: `saved ${role} drops unsupported model options`,
            role,
            target: {},
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [{ id: "effort", value: "high" }],
            },
          })),
        ] as const;
        for (const testCase of cases) {
          const commands: Array<unknown> = [];
          const task = {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
            result: null,
          };
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(
                        commands.length > 0 ? [task] : [],
                        "parent" in testCase ? testCase.parent : inherited,
                      )
                    : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: {
                  ...inherited,
                  model: "ultracode-model",
                  options: [...inherited.options, { id: "effort", value: "high" }],
                },
                inspector: {
                  ...inherited,
                  model: "ultracode-model",
                  options: [...inherited.options, { id: "effort", value: "high" }],
                },
              },
            }),
            providerRegistryLayer([
              {
                ...providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: inherited.model,
                }),
                models: [
                  ...[inherited.model, "other-model"].map((model) => ({
                    slug: model,
                    name: model,
                    isCustom: false,
                    capabilities: null,
                    ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
                  })),
                  {
                    slug: "ultracode-model",
                    name: "ultracode-model",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "effort",
                          label: "Reasoning",
                          type: "select",
                          options: [
                            { id: "high", label: "High" },
                            { id: "xhigh", label: "Extra High" },
                          ],
                        },
                        { id: "ultracode", label: "Ultracode", type: "boolean" },
                      ],
                    },
                  },
                ],
              },
              providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
              {
                ...providerSnapshot({
                  instanceId: antigravityId,
                  driver: ProviderDriverKind.make("antigravity"),
                }),
                models: [
                  {
                    slug: "gemini-4-neon",
                    name: "Gemini 4 Neon",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "thought_level",
                          role: "reasoning",
                          label: "Thinking",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            ]),
            adapterRegistryLayer([codexInstanceId, peerId, antigravityId]),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(capabilities.inheritedOptions, inherited.options);
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget(testCase.target),
              ...("role" in testCase ? { role: testCase.role } : {}),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        }
      }),
  );

  it.effect("accepts the inherited options it reports back as a delegate target", () =>
    Effect.gen(function* () {
      // ec_thread_launch keeps a model selection as given, so a thread can hold an option its model lacks.
      const inherited = {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "fastMode", value: false },
        ],
      } as const;
      const commands: Array<{ readonly modelSelection?: unknown }> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: inherited.model,
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [], inherited)
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command as { readonly modelSelection?: unknown });
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
            models: [
              {
                slug: inherited.model,
                name: inherited.model,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Reasoning",
                      type: "select",
                      options: [{ id: "low", label: "Low" }],
                    },
                  ],
                },
              },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const { inheritedOptions } = yield* service.capabilities(scope);
        yield* service.delegateTask(scope, {
          task: "Review the change.",
          target: yield* decodeTarget({ options: inheritedOptions }),
          mode: "async",
        });
        assert.deepEqual(commands[0]?.modelSelection, {
          ...inherited,
          options: [inherited.options[0]],
        });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("validates options against the model a target names by alias", () =>
    Effect.gen(function* () {
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
          dispatch: () => Effect.die("an invalid target must not dispatch"),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
            models: [
              {
                slug: "gpt-5.4",
                name: "gpt-5.4",
                aliases: ["gpt"],
                isCustom: false,
                capabilities: {
                  optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }],
                },
              },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const error = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service
          .delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ model: "GPT", options: { bogus: "x" } }),
            mode: "async",
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      assert.equal(error.code, "invalid_request");
      assert.include(error.message, "Unknown option bogus");
    }),
  );

  it.effect(
    "reports the dispatch cause instead of the generic wrapper when interrupting fails",
    () =>
      Effect.gen(function* () {
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            interruptThread: (input) =>
              Effect.fail(
                new OrchestratorDispatchError({
                  commandId: input.commandId,
                  commandType: "thread.interrupt",
                  cause: new Error("refused by the orchestrator"),
                }) as never,
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .interruptThread(scope, {
              threadId: parentThreadId,
              clientRequestId: "interrupt-dispatch-cause",
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        assert.equal(error.code, "orchestration_error");
        assert.equal(
          error.message,
          `Unable to interrupt thread ${parentThreadId}: refused by the orchestrator`,
        );
      }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("refuses an explicit mode the target provider does not offer", () =>
      Effect.gen(function* () {
        const error = yield* resolveRuntimeMode("full-access", "auto-accept-edits", muse).pipe(
          Effect.flip,
        );
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "approval-required, full-access");
      }),
    );

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });

  it.effect(
    "routes routine and complex role tiers while honoring explicit target overrides and option sanitization",
    () =>
      Effect.gen(function* () {
        const decodeDelegateInput = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskInput);
        const decodedRoutine = yield* decodeDelegateInput({
          task: "Run targeted check.",
          role: "implementation",
          tier: "routine",
        });
        assert.equal(decodedRoutine.tier, "routine");

        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const inherited = { instanceId: codexInstanceId, model: "gpt-5.4-inherit" } as const;
        const commands: Array<{ readonly modelSelection: unknown }> = [];
        let latestSubagent: unknown = null;
        const rolesWithRoutine = DEFAULT_AGENT_ROLES.map((role) =>
          role.id === "coder"
            ? {
                ...role,
                routineModelSelection: {
                  instanceId: claudeInstanceId,
                  model: "claude-haiku-4-5",
                  options: [
                    { id: "effort", value: "low" },
                    { id: "unsupportedFlag", value: true },
                  ],
                },
              }
            : role,
        );
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(latestSubagent === null ? [] : [latestSubagent], inherited)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as unknown as { readonly modelSelection: unknown });
                const selection = (
                  command as unknown as {
                    readonly modelSelection: {
                      readonly instanceId: ProviderInstanceId;
                      readonly model: string;
                    };
                  }
                ).modelSelection;
                const nextTask = {
                  id: NodeId.make(`node:tier-${commands.length}`),
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId,
                  providerInstanceId: selection.instanceId,
                  model: selection.model,
                  status: "running",
                  result: null,
                };
                latestSubagent = nextTask;
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            agentRoles: rolesWithRoutine,
            agentRoleAssignments: {
              coder: {
                instanceId: codexInstanceId,
                model: "gpt-5.4-pro",
                options: [{ id: "effort", value: "high" }],
              },
              reviewer: {
                instanceId: codexInstanceId,
                model: "gpt-5.4-review",
              },
            },
          }),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: inherited.model,
              }),
              models: [
                {
                  slug: inherited.model,
                  name: inherited.model,
                  isCustom: false,
                  capabilities: null,
                },
                {
                  slug: "gpt-5.4-pro",
                  name: "gpt-5.4-pro",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
                {
                  slug: "gpt-5.4-review",
                  name: "gpt-5.4-review",
                  isCustom: false,
                  capabilities: null,
                },
                {
                  slug: "gpt-5.4-explicit",
                  name: "gpt-5.4-explicit",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
            {
              ...providerSnapshot({
                instanceId: claudeInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-haiku-4-5",
              }),
              models: [
                {
                  slug: "claude-haiku-4-5",
                  name: "claude-haiku-4-5",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // 1. tier: "routine" uses routineModelSelection with sanitized options.
          yield* service.delegateTask(scope, {
            task: "Format fixture.",
            role: "implementation",
            tier: "routine",
            mode: "async",
            clientRequestId: "tier-routine",
          });
          // 2. tier: "complex" uses primary agentRoleAssignments[role].
          yield* service.delegateTask(scope, {
            task: "Architect subsystem.",
            role: "implementation",
            tier: "complex",
            mode: "async",
            clientRequestId: "tier-complex",
          });
          // 3. tier: "routine" falls back to agentRoleAssignments[role] when routineModelSelection is unset.
          yield* service.delegateTask(scope, {
            task: "Quick diff check.",
            role: "review",
            tier: "routine",
            mode: "async",
            clientRequestId: "tier-routine-fallback-assigned",
          });
          // 4. tier: "routine" falls back to inherit when neither routine nor assignment is set.
          yield* service.delegateTask(scope, {
            task: "Lookup docs.",
            role: "research",
            tier: "routine",
            mode: "async",
            clientRequestId: "tier-routine-fallback-inherit",
          });
          // 5. Explicit target wins over tier: "routine".
          yield* service.delegateTask(scope, {
            task: "Explicit override.",
            role: "implementation",
            tier: "routine",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4-explicit" },
            mode: "async",
            clientRequestId: "tier-routine-explicit-override",
          });

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              {
                instanceId: claudeInstanceId,
                model: "claude-haiku-4-5",
                options: [{ id: "effort", value: "low" }],
              },
              {
                instanceId: codexInstanceId,
                model: "gpt-5.4-pro",
                options: [{ id: "effort", value: "high" }],
              },
              {
                instanceId: codexInstanceId,
                model: "gpt-5.4-review",
              },
              {
                instanceId: codexInstanceId,
                model: inherited.model,
              },
              {
                instanceId: codexInstanceId,
                model: "gpt-5.4-explicit",
              },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "inherits configured role preset options across primary, routine, and fallback targets, preserves ACP/empty-descriptor options, merges partial overrides, and prevents cross-target bleed",
    () =>
      Effect.gen(function* () {
        const devinInstanceId = ProviderInstanceId.make("devin");
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const acpFallbackInstanceId = ProviderInstanceId.make("acp-fallback");
        const unconfiguredInstanceId = ProviderInstanceId.make("codex-other");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "medium" }],
        } as const;
        const rolesWithPresets = DEFAULT_AGENT_ROLES.map((role) =>
          role.id === "coder"
            ? {
                ...role,
                routineModelSelection: {
                  instanceId: claudeInstanceId,
                  model: "claude-haiku-4-5",
                  options: [
                    { id: "effort", value: "low" },
                    { id: "fastMode", value: true },
                  ],
                },
                fallbackModelSelection: {
                  instanceId: acpFallbackInstanceId,
                  model: "acp-fallback-model",
                  options: [
                    { id: "mode", value: "deep" },
                    { id: "thinking", value: "max" },
                  ],
                },
              }
            : role,
        );
        const commands: Array<{
          readonly modelSelection: {
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
            readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
          };
        }> = [];
        let latestSubagent: unknown = null;
        let latestChildSelection: unknown = inherited;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(latestSubagent === null ? [] : [latestSubagent], inherited)
                  : ({
                      ...childProjection,
                      thread: {
                        ...childProjection.thread,
                        modelSelection: latestChildSelection,
                      },
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                const selection = (
                  command as {
                    readonly modelSelection: {
                      readonly instanceId: ProviderInstanceId;
                      readonly model: string;
                      readonly options?: ReadonlyArray<{
                        readonly id: string;
                        readonly value: unknown;
                      }>;
                    };
                  }
                ).modelSelection;
                commands.push({ modelSelection: selection });
                latestChildSelection = selection;
                const nextTask = {
                  id: NodeId.make(`node:role-opt-${commands.length}`),
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId,
                  providerInstanceId: selection.instanceId,
                  model: selection.model,
                  modelSelection: selection,
                  status: "running",
                  result: null,
                };
                latestSubagent = nextTask;
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            agentRoles: rolesWithPresets,
            agentRoleAssignments: {
              coder: {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "effort", value: "high" },
                ],
              },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: inherited.model,
            }),
            {
              ...providerSnapshot({
                instanceId: devinInstanceId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "devin-default",
              }),
              models: [
                {
                  slug: "devin-default",
                  name: "Devin Default",
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
                {
                  slug: "devin-other",
                  name: "Devin Other",
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
              ],
            },
            {
              ...providerSnapshot({
                instanceId: claudeInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-haiku-4-5",
              }),
              models: [
                {
                  slug: "claude-haiku-4-5",
                  name: "Claude Haiku",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
            {
              ...providerSnapshot({
                instanceId: acpFallbackInstanceId,
                driver: ProviderDriverKind.make("acp"),
                model: "acp-fallback-model",
              }),
              models: [
                {
                  slug: "acp-fallback-model",
                  name: "ACP Fallback",
                  aliases: ["acp-fb"],
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
              ],
            },
            providerSnapshot({
              instanceId: unconfiguredInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4-unconfigured",
            }),
          ]),
          adapterRegistryLayer([
            codexInstanceId,
            devinInstanceId,
            claudeInstanceId,
            acpFallbackInstanceId,
            unconfiguredInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // 1. Omitted target inherits primary ACP/Devin preset options even with empty optionDescriptors.
          const primaryOmitted = yield* service.delegateTask(scope, {
            task: "Primary omitted target.",
            role: "implementation",
            mode: "async",
            clientRequestId: "opt-primary-omitted",
          });
          assert.deepEqual(primaryOmitted.options, [
            { id: "mode", value: "smart" },
            { id: "effort", value: "high" },
          ]);

          // 2. Target with providerInstanceId only (model omitted) inherits model + options.
          yield* service.delegateTask(scope, {
            task: "Primary provider only.",
            role: "implementation",
            target: { providerInstanceId: devinInstanceId },
            mode: "async",
            clientRequestId: "opt-primary-provider-only",
          });

          // 3. Partial target.options overrides specified keys while preserving omitted preset keys.
          yield* service.delegateTask(scope, {
            task: "Primary partial override.",
            role: "implementation",
            target: yield* decodeTarget({
              providerInstanceId: devinInstanceId,
              model: "devin-default",
              options: [{ id: "effort", value: "low" }],
            }),
            mode: "async",
            clientRequestId: "opt-primary-partial",
          });

          // 4. Explicit empty target.options clears preset options.
          yield* service.delegateTask(scope, {
            task: "Primary explicit clear.",
            role: "implementation",
            target: yield* decodeTarget({
              providerInstanceId: devinInstanceId,
              model: "devin-default",
              options: [],
            }),
            mode: "async",
            clientRequestId: "opt-primary-clear",
          });

          // 5. Explicit target matching routineModelSelection inherits routine options even without tier: "routine".
          yield* service.delegateTask(scope, {
            task: "Routine explicit target.",
            role: "implementation",
            target: { providerInstanceId: claudeInstanceId, model: "claude-haiku-4-5" },
            mode: "async",
            clientRequestId: "opt-routine-explicit",
          });

          // 6. Explicit target matching fallbackModelSelection by alias inherits fallback options for non-inspector roles and merges overrides.
          yield* service.delegateTask(scope, {
            task: "Fallback alias target.",
            role: "implementation",
            target: yield* decodeTarget({
              providerInstanceId: acpFallbackInstanceId,
              model: "ACP-FB",
              options: [{ id: "thinking", value: "low" }],
            }),
            mode: "async",
            clientRequestId: "opt-fallback-alias-partial",
          });

          // 7. Unconfigured providerInstanceId never inherits incompatible role preset options.
          yield* service.delegateTask(scope, {
            task: "Unconfigured provider.",
            role: "implementation",
            target: { providerInstanceId: unconfiguredInstanceId, model: "gpt-5.4-unconfigured" },
            mode: "async",
            clientRequestId: "opt-unconfigured-provider",
          });

          // 8. Different model on same provider never inherits incompatible role preset options.
          yield* service.delegateTask(scope, {
            task: "Different model on same provider.",
            role: "implementation",
            target: { providerInstanceId: devinInstanceId, model: "devin-other" },
            mode: "async",
            clientRequestId: "opt-different-model",
          });

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "effort", value: "high" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "effort", value: "high" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "effort", value: "low" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [],
              },
              {
                instanceId: claudeInstanceId,
                model: "claude-haiku-4-5",
                options: [
                  { id: "effort", value: "low" },
                  { id: "fastMode", value: true },
                ],
              },
              {
                instanceId: acpFallbackInstanceId,
                model: "acp-fallback-model",
                options: [
                  { id: "mode", value: "deep" },
                  { id: "thinking", value: "low" },
                ],
              },
              {
                instanceId: unconfiguredInstanceId,
                model: "gpt-5.4-unconfigured",
              },
              {
                instanceId: devinInstanceId,
                model: "devin-other",
              },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "accepts explicit ACP native-default sentinels without overwriting them with stale role preset models",
    () =>
      Effect.gen(function* () {
        const devinInstanceId = ProviderInstanceId.make("acpRegistry_devin");
        const devinAdvertisedInstanceId = ProviderInstanceId.make("acpRegistry_devin_advertised");
        const inherited = { instanceId: codexInstanceId, model: "gpt-5.4" } as const;
        const commands: Array<{
          readonly modelSelection: {
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
            readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
          };
        }> = [];
        let latestSubagent: unknown = null;
        let latestChildSelection: unknown = inherited;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(latestSubagent === null ? [] : [latestSubagent], inherited)
                  : ({
                      ...childProjection,
                      thread: {
                        ...childProjection.thread,
                        modelSelection: latestChildSelection,
                      },
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                const selection = (
                  command as {
                    readonly modelSelection: {
                      readonly instanceId: ProviderInstanceId;
                      readonly model: string;
                      readonly options?: ReadonlyArray<{
                        readonly id: string;
                        readonly value: unknown;
                      }>;
                    };
                  }
                ).modelSelection;
                commands.push({ modelSelection: selection });
                latestChildSelection = selection;
                const nextTask = {
                  id: NodeId.make(`node:acp-sentinel-${commands.length}`),
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId,
                  providerInstanceId: selection.instanceId,
                  model: selection.model,
                  modelSelection: selection,
                  status: "running",
                  result: null,
                };
                latestSubagent = nextTask;
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            agentRoleAssignments: {
              reviewer: {
                instanceId: devinInstanceId,
                model: "claude-fable-5-2-medium",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
              coder: {
                instanceId: devinAdvertisedInstanceId,
                model: "claude-fable-5-2-medium",
                options: [{ id: "mode", value: "smart" }],
              },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: inherited.model,
            }),
            {
              ...providerSnapshot({
                instanceId: devinInstanceId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "claude-opus-4-6",
              }),
              models: [
                {
                  slug: "claude-opus-4-6",
                  name: "Claude Opus 4.6",
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
              ],
            },
            {
              ...providerSnapshot({
                instanceId: devinAdvertisedInstanceId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "devin-default",
              }),
              models: [
                {
                  slug: "devin-default",
                  name: "Devin Default",
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
              ],
            },
          ]),
          adapterRegistryLayer([codexInstanceId, devinInstanceId, devinAdvertisedInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(scope, {
            task: "Review with explicit default sentinel.",
            role: "review",
            target: { providerInstanceId: devinInstanceId, model: "default" },
            mode: "async",
            clientRequestId: "acp-sentinel-default",
          });
          yield* service.delegateTask(scope, {
            task: "Review with explicit auto sentinel.",
            role: "review",
            target: { providerInstanceId: devinInstanceId, model: "auto" },
            mode: "async",
            clientRequestId: "acp-sentinel-auto",
          });
          yield* service.delegateTask(scope, {
            task: "Review with unadvertised devin-default sentinel.",
            role: "review",
            target: { providerInstanceId: devinInstanceId, model: "devin-default" },
            mode: "async",
            clientRequestId: "acp-sentinel-devin-default-unadvertised",
          });
          yield* service.delegateTask(scope, {
            task: "Implement with advertised devin-default sentinel.",
            role: "implementation",
            target: { providerInstanceId: devinAdvertisedInstanceId, model: "devin-default" },
            mode: "async",
            clientRequestId: "acp-sentinel-devin-default-advertised",
          });
          const rejected = yield* service
            .delegateTask(scope, {
              task: "Review with explicit unadvertised non-sentinel.",
              role: "review",
              target: { providerInstanceId: devinInstanceId, model: "claude-fable-5-2-medium" },
              mode: "async",
              clientRequestId: "acp-sentinel-non-sentinel-rejected",
            })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "model_unavailable");

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              {
                instanceId: devinInstanceId,
                model: "default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "auto",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
              {
                instanceId: devinAdvertisedInstanceId,
                model: "devin-default",
                options: [{ id: "mode", value: "smart" }],
              },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "falls back unadvertised or unprobed ACP preset models to default or auto on omitted target.model and usage-limit failover",
    () =>
      Effect.gen(function* () {
        const startNow = DateTime.makeUnsafe("2026-11-24T14:00:00.000Z");
        const resetAtIso = "2026-11-24T14:30:00.000Z";
        yield* TestClock.setTime(DateTime.toEpochMillis(startNow));

        const devinUnprobedInstanceId = ProviderInstanceId.make("acpRegistry_devin");
        const devinProbedInstanceId = ProviderInstanceId.make("acpRegistry_devin_probed");
        const acpProbedInstanceId = ProviderInstanceId.make("acp_custom");
        const inherited = { instanceId: codexInstanceId, model: "gpt-5.4" } as const;
        const commands: Array<{
          readonly modelSelection: {
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
            readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
          };
        }> = [];
        let latestSubagent: unknown = null;
        let latestChildSelection: unknown = inherited;

        const rolesWithAcpFallbacks = DEFAULT_AGENT_ROLES.map((role) => {
          if (role.id === "coder") {
            return {
              ...role,
              fallbackModelSelection: {
                instanceId: devinProbedInstanceId,
                model: "claude-fable-5-2-medium",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
            };
          }
          if (role.id === "planner") {
            return {
              ...role,
              fallbackModelSelection: {
                instanceId: devinUnprobedInstanceId,
                model: "auto",
                options: [{ id: "mode", value: "smart" }],
              },
            };
          }
          return role;
        });

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(latestSubagent === null ? [] : [latestSubagent], inherited)
                  : ({
                      ...childProjection,
                      thread: {
                        ...childProjection.thread,
                        modelSelection: latestChildSelection,
                      },
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                const selection = (
                  command as {
                    readonly modelSelection: {
                      readonly instanceId: ProviderInstanceId;
                      readonly model: string;
                      readonly options?: ReadonlyArray<{
                        readonly id: string;
                        readonly value: unknown;
                      }>;
                    };
                  }
                ).modelSelection;
                commands.push({ modelSelection: selection });
                latestChildSelection = selection;
                const nextTask = {
                  id: NodeId.make(`node:acp-fallback-${commands.length}`),
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId,
                  providerInstanceId: selection.instanceId,
                  model: selection.model,
                  modelSelection: selection,
                  status: "running",
                  result: null,
                };
                latestSubagent = nextTask;
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [devinUnprobedInstanceId]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
              },
              [devinProbedInstanceId]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
              },
              [acpProbedInstanceId]: {
                driver: ProviderDriverKind.make("acp"),
                enabled: true,
              },
            },
            agentRoles: rolesWithAcpFallbacks,
            agentRoleAssignments: {
              reviewer: {
                instanceId: devinUnprobedInstanceId,
                model: "claude-fable-5-2-medium",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
              designer: {
                instanceId: acpProbedInstanceId,
                model: "auto",
                options: [{ id: "mode", value: "deep" }],
              },
              coder: {
                instanceId: codexInstanceId,
                model: "gpt-5.4",
              },
              planner: {
                instanceId: codexInstanceId,
                model: "gpt-5.4",
              },
            },
          }),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: inherited.model,
              }),
              usageLimits: {
                checkedAt: DateTime.formatIso(startNow),
                windows: [
                  {
                    id: "primary",
                    label: "5h window",
                    kind: "session",
                    usedPercent: 100,
                    resetsAt: resetAtIso,
                  },
                ],
              },
            },
            providerSnapshot({
              instanceId: devinUnprobedInstanceId,
              driver: ProviderDriverKind.make("acpRegistry"),
            }),
            {
              ...providerSnapshot({
                instanceId: devinProbedInstanceId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "claude-opus-4-6",
              }),
              models: [
                {
                  slug: "claude-opus-4-6",
                  name: "Claude Opus 4.6",
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
              ],
            },
            {
              ...providerSnapshot({
                instanceId: acpProbedInstanceId,
                driver: ProviderDriverKind.make("acp"),
                model: "acp-live",
              }),
              models: [
                {
                  slug: "acp-live",
                  name: "ACP Live",
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
              ],
            },
          ]),
          adapterRegistryLayer([
            codexInstanceId,
            devinUnprobedInstanceId,
            devinProbedInstanceId,
            acpProbedInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // 1. Omitted target.model on unprobed acpRegistry preset falls back stale model to "default".
          yield* service.delegateTask(scope, {
            task: "Review with omitted model on unprobed acpRegistry.",
            role: "review",
            target: { providerInstanceId: devinUnprobedInstanceId },
            mode: "async",
            clientRequestId: "acp-omitted-unprobed",
          });
          // 2. Omitted target.model on probed acp preset configured as "auto" keeps "auto".
          yield* service.delegateTask(scope, {
            task: "Design with omitted model on probed acp auto preset.",
            role: "design",
            target: { providerInstanceId: acpProbedInstanceId },
            mode: "async",
            clientRequestId: "acp-omitted-probed-auto",
          });
          // 3. Usage-limit failover onto probed acpRegistry with unadvertised preset falls back to "default".
          yield* service.delegateTask(scope, {
            task: "Implement while codex is exhausted.",
            role: "implementation",
            mode: "async",
            clientRequestId: "acp-failover-probed-default",
          });
          // 4. Usage-limit failover onto unprobed acpRegistry configured as "auto" keeps "auto".
          yield* service.delegateTask(scope, {
            task: "Team Planner: plan while codex is exhausted.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            mode: "async",
            clientRequestId: "acp-failover-unprobed-auto",
          });

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              {
                instanceId: devinUnprobedInstanceId,
                model: "default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
              {
                instanceId: acpProbedInstanceId,
                model: "auto",
                options: [{ id: "mode", value: "deep" }],
              },
              {
                instanceId: devinProbedInstanceId,
                model: "default",
                options: [
                  { id: "mode", value: "smart" },
                  { id: "thought_level", value: "high" },
                ],
              },
              {
                instanceId: devinUnprobedInstanceId,
                model: "auto",
                options: [{ id: "mode", value: "smart" }],
              },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "normalizes legacy mode options and case-insensitive mode choices to _ec/session-mode before validation",
    () =>
      Effect.gen(function* () {
        const devinInstanceId = ProviderInstanceId.make("acpRegistry_devin");
        const inherited = { instanceId: codexInstanceId, model: "gpt-5.4" } as const;
        const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);
        const commands: Array<{
          readonly modelSelection: {
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
            readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
          };
        }> = [];
        let latestSubagent: unknown = null;
        let latestChildSelection: unknown = inherited;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(latestSubagent === null ? [] : [latestSubagent], inherited)
                  : ({
                      ...childProjection,
                      thread: {
                        ...childProjection.thread,
                        modelSelection: latestChildSelection,
                      },
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                const selection = (
                  command as {
                    readonly modelSelection: {
                      readonly instanceId: ProviderInstanceId;
                      readonly model: string;
                      readonly options?: ReadonlyArray<{
                        readonly id: string;
                        readonly value: unknown;
                      }>;
                    };
                  }
                ).modelSelection;
                commands.push({ modelSelection: selection });
                latestChildSelection = selection;
                const nextTask = {
                  id: NodeId.make(`node:session-mode-${commands.length}`),
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId,
                  providerInstanceId: selection.instanceId,
                  model: selection.model,
                  modelSelection: selection,
                  status: "running",
                  result: null,
                };
                latestSubagent = nextTask;
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            agentRoleAssignments: {
              coder: {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [{ id: "mode", value: "Smart" }],
              },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: inherited.model,
            }),
            {
              ...providerSnapshot({
                instanceId: devinInstanceId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "devin-default",
              }),
              models: [
                {
                  slug: "devin-default",
                  name: "Devin Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_ec/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "smart", label: "Smart" },
                          { id: "fast", label: "Fast" },
                        ],
                      },
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "high", label: "High" },
                          { id: "low", label: "Low" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([codexInstanceId, devinInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const exactLegacy = yield* service.delegateTask(scope, {
            task: "Legacy mode id lowercase.",
            target: yield* decodeTarget({
              providerInstanceId: devinInstanceId,
              model: "devin-default",
              options: [{ id: "mode", value: "smart" }],
            }),
            mode: "async",
            clientRequestId: "session-mode-legacy-exact",
          });
          assert.deepEqual(exactLegacy.options, [{ id: "_ec/session-mode", value: "smart" }]);

          yield* service.delegateTask(scope, {
            task: "Legacy mode id capitalized label.",
            target: yield* decodeTarget({
              providerInstanceId: devinInstanceId,
              model: "devin-default",
              options: [{ id: "mode", value: "Smart" }],
            }),
            mode: "async",
            clientRequestId: "session-mode-legacy-label",
          });

          yield* service.delegateTask(scope, {
            task: "Role preset with legacy mode id.",
            role: "implementation",
            mode: "async",
            clientRequestId: "session-mode-role-preset",
          });

          yield* service.delegateTask(scope, {
            task: "Both legacy mode and explicit _ec/session-mode.",
            target: yield* decodeTarget({
              providerInstanceId: devinInstanceId,
              model: "devin-default",
              options: [
                { id: "mode", value: "fast" },
                { id: "_ec/session-mode", value: "Smart" },
              ],
            }),
            mode: "async",
            clientRequestId: "session-mode-dedupe",
          });

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [{ id: "_ec/session-mode", value: "smart" }],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [{ id: "_ec/session-mode", value: "smart" }],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [{ id: "_ec/session-mode", value: "smart" }],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [{ id: "_ec/session-mode", value: "smart" }],
              },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "carries forward prior task options on resumeFromTaskId without cross-provider bleed",
    () =>
      Effect.gen(function* () {
        const devinInstanceId = ProviderInstanceId.make("acpRegistry_devin");
        const inherited = { instanceId: codexInstanceId, model: "gpt-5.4" } as const;
        const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);
        const priorOptions = [
          { id: "_ec/session-mode", value: "smart" },
          { id: "effort", value: "high" },
        ] as const;
        const priorTaskSelection = {
          instanceId: devinInstanceId,
          model: "devin-default",
          options: [...priorOptions],
        };
        const priorTasks = [1, 2, 3, 4, 5].map((index) => ({
          taskId: NodeId.make(`node:resume-opt-prior-${index}`),
          childThreadId: ThreadId.make(`thread-resume-opt-prior-${index}`),
          runId: RunId.make(`run-resume-opt-prior-${index}`),
        }));
        const commands: Array<{
          readonly modelSelection: {
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
            readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
          };
        }> = [];
        const createdSubagents: Array<Record<string, unknown>> = priorTasks.map((entry) => ({
          id: entry.taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId: entry.childThreadId,
          providerInstanceId: devinInstanceId,
          driver: "acpRegistry",
          model: "devin-default",
          modelSelection: priorTaskSelection,
          prompt: "Prior failed Devin task.",
          status: "failed",
          result: "Prior failure",
        }));
        const childThreadsById = new Map<string, OrchestrationV2ThreadProjection>(
          priorTasks.map((entry) => [
            entry.childThreadId,
            {
              ...childProjection,
              thread: {
                ...childProjection.thread,
                id: entry.childThreadId,
                providerInstanceId: devinInstanceId,
                modelSelection: priorTaskSelection,
              },
              runs: [
                {
                  id: entry.runId,
                  ordinal: 1,
                  status: "failed",
                  delegatedTaskId: entry.taskId,
                  modelSelection: priorTaskSelection,
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection,
          ]),
        );

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(createdSubagents, inherited)
                  : (childThreadsById.get(threadId) ??
                      ({
                        ...childProjection,
                        thread: {
                          ...childProjection.thread,
                          id: threadId,
                          modelSelection: inherited,
                        },
                      } as unknown as OrchestrationV2ThreadProjection)),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                const selection = (
                  command as {
                    readonly modelSelection: {
                      readonly instanceId: ProviderInstanceId;
                      readonly model: string;
                      readonly options?: ReadonlyArray<{
                        readonly id: string;
                        readonly value: unknown;
                      }>;
                    };
                  }
                ).modelSelection;
                const resumedFromTaskId = (
                  command as { readonly resumedFromTaskId?: NodeId | undefined }
                ).resumedFromTaskId;
                commands.push({ modelSelection: selection });
                const nextChildId = ThreadId.make(`thread-resumed-opt-${commands.length}`);
                const nextTask = {
                  id: NodeId.make(`node:resumed-opt-${commands.length}`),
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId: nextChildId,
                  providerInstanceId: selection.instanceId,
                  model: selection.model,
                  modelSelection: selection,
                  ...(resumedFromTaskId === undefined ? {} : { resumedFromTaskId }),
                  status: "running",
                  result: null,
                };
                createdSubagents.push(nextTask);
                childThreadsById.set(nextChildId, {
                  ...childProjection,
                  thread: {
                    ...childProjection.thread,
                    id: nextChildId,
                    providerInstanceId: selection.instanceId,
                    modelSelection: selection,
                  },
                } as unknown as OrchestrationV2ThreadProjection);
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            adaptiveExecution: {
              ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
              orchestrationPolicy: {
                ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
                maxParallelAgents: 6,
              },
            },
          }),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: inherited.model,
              }),
              models: [
                {
                  slug: inherited.model,
                  name: "GPT 5.4",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "high", label: "High" },
                          { id: "low", label: "Low" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
            {
              ...providerSnapshot({
                instanceId: devinInstanceId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "devin-default",
              }),
              models: [
                {
                  slug: "devin-default",
                  name: "Devin Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_ec/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "smart", label: "Smart" },
                          { id: "fast", label: "Fast" },
                        ],
                      },
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "high", label: "High" },
                          { id: "low", label: "Low" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([codexInstanceId, devinInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const omittedTarget = yield* service.delegateTask(scope, {
            task: "Resume with omitted target.",
            resumeFromTaskId: priorTasks[0]!.taskId,
            mode: "async",
            clientRequestId: "resume-opt-omitted-target",
          });
          assert.deepEqual(omittedTarget.options, [...priorOptions]);

          yield* service.delegateTask(scope, {
            task: "Resume with omitted options.",
            resumeFromTaskId: priorTasks[1]!.taskId,
            target: { providerInstanceId: devinInstanceId, model: "devin-default" },
            mode: "async",
            clientRequestId: "resume-opt-omitted-options",
          });

          yield* service.delegateTask(scope, {
            task: "Resume with partial override.",
            resumeFromTaskId: priorTasks[2]!.taskId,
            target: yield* decodeTarget({
              providerInstanceId: devinInstanceId,
              model: "devin-default",
              options: [{ id: "effort", value: "low" }],
            }),
            mode: "async",
            clientRequestId: "resume-opt-partial-override",
          });

          yield* service.delegateTask(scope, {
            task: "Resume with explicit empty options.",
            resumeFromTaskId: priorTasks[3]!.taskId,
            target: yield* decodeTarget({
              providerInstanceId: devinInstanceId,
              model: "devin-default",
              options: [],
            }),
            mode: "async",
            clientRequestId: "resume-opt-clear",
          });

          yield* service.delegateTask(scope, {
            task: "Resume on different provider.",
            resumeFromTaskId: priorTasks[4]!.taskId,
            target: { providerInstanceId: codexInstanceId, model: inherited.model },
            mode: "async",
            clientRequestId: "resume-opt-cross-provider",
          });

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [
                  { id: "_ec/session-mode", value: "smart" },
                  { id: "effort", value: "high" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [
                  { id: "_ec/session-mode", value: "smart" },
                  { id: "effort", value: "high" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [
                  { id: "_ec/session-mode", value: "smart" },
                  { id: "effort", value: "low" },
                ],
              },
              {
                instanceId: devinInstanceId,
                model: "devin-default",
                options: [],
              },
              {
                instanceId: codexInstanceId,
                model: inherited.model,
              },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "defaults delegated Reviewers to full-access/default, clamps to stricter parent ceilings and narrower provider modes, and still rejects explicit escalations",
    () =>
      Effect.gen(function* () {
        const narrowProviderId = ProviderInstanceId.make("narrow-reviewer");
        const runScenario = (input: {
          readonly parentRuntimeMode:
            | "approval-required"
            | "auto-accept-edits"
            | "auto"
            | "full-access";
          readonly parentInteractionMode: "default" | "plan";
          readonly role: "review" | "reviewer";
          readonly runtimeMode?:
            | "inherit"
            | "approval-required"
            | "auto-accept-edits"
            | "auto"
            | "full-access";
          readonly interactionMode?: "inherit" | "default" | "plan";
          readonly targetInstanceId?: ProviderInstanceId;
        }) =>
          Effect.gen(function* () {
            const commands: Array<{
              readonly runtimeMode: string;
              readonly interactionMode: string;
            }> = [];
            let latestSubagent: unknown = null;
            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? ({
                          ...parentProjection(latestSubagent === null ? [] : [latestSubagent]),
                          thread: {
                            ...parentProjection([]).thread,
                            runtimeMode: input.parentRuntimeMode,
                            interactionMode: input.parentInteractionMode,
                          },
                        } as unknown as OrchestrationV2ThreadProjection)
                      : childProjection,
                  ),
                dispatch: (command) =>
                  Effect.sync(() => {
                    const dispatched = command as {
                      readonly runtimeMode: string;
                      readonly interactionMode: string;
                      readonly modelSelection: {
                        readonly instanceId: ProviderInstanceId;
                        readonly model: string;
                      };
                    };
                    commands.push({
                      runtimeMode: dispatched.runtimeMode,
                      interactionMode: dispatched.interactionMode,
                    });
                    const nextTask = {
                      id: NodeId.make(`node:reviewer-mode-${commands.length}`),
                      threadId: parentThreadId,
                      origin: "app_owned",
                      childThreadId,
                      providerInstanceId: dispatched.modelSelection.instanceId,
                      model: dispatched.modelSelection.model,
                      status: "running",
                      result: null,
                    };
                    latestSubagent = nextTask;
                    return {
                      sequence: commands.length,
                      storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                    } as never;
                  }),
              }),
              ServerSettings.layerTest(),
              providerRegistryLayer([
                {
                  ...providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                  supportedRuntimeModes: ["approval-required", "auto", "full-access"],
                },
                {
                  ...providerSnapshot({
                    instanceId: narrowProviderId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                  supportedRuntimeModes: ["approval-required", "auto"],
                },
              ]),
              adapterRegistryLayer([codexInstanceId, narrowProviderId]),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            );
            return yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service
                .delegateTask(scope, {
                  task: "Audit the diff and verify.",
                  role: input.role as "review",
                  ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                  ...(input.targetInstanceId === undefined
                    ? {}
                    : { target: { providerInstanceId: input.targetInstanceId, model: "gpt-5.4" } }),
                  mode: "async",
                  clientRequestId: `reviewer-modes-${input.role}-${input.parentRuntimeMode}-${input.parentInteractionMode}-${input.runtimeMode ?? "omitted"}-${input.interactionMode ?? "omitted"}-${input.targetInstanceId ?? "default"}`,
                })
                .pipe(
                  Effect.map(() => ({ ok: true as const, command: commands[0]! })),
                  Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
                );
            }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
          });

        for (const role of ["review", "reviewer"] as const) {
          assert.deepEqual(
            yield* runScenario({
              role,
              parentRuntimeMode: "full-access",
              parentInteractionMode: "default",
            }),
            { ok: true, command: { runtimeMode: "full-access", interactionMode: "default" } },
          );
          assert.deepEqual(
            yield* runScenario({
              role,
              parentRuntimeMode: "full-access",
              parentInteractionMode: "default",
              runtimeMode: "inherit",
              interactionMode: "inherit",
            }),
            { ok: true, command: { runtimeMode: "full-access", interactionMode: "default" } },
          );
          assert.deepEqual(
            yield* runScenario({
              role,
              parentRuntimeMode: "auto",
              parentInteractionMode: "plan",
            }),
            { ok: true, command: { runtimeMode: "auto", interactionMode: "plan" } },
          );
          assert.deepEqual(
            yield* runScenario({
              role,
              parentRuntimeMode: "full-access",
              parentInteractionMode: "default",
              targetInstanceId: narrowProviderId,
            }),
            { ok: true, command: { runtimeMode: "auto", interactionMode: "default" } },
          );
          assert.deepEqual(
            yield* runScenario({
              role,
              parentRuntimeMode: "full-access",
              parentInteractionMode: "default",
              runtimeMode: "auto",
              interactionMode: "plan",
            }),
            { ok: true, command: { runtimeMode: "auto", interactionMode: "plan" } },
          );
        }

        const runtimeEscalation = yield* runScenario({
          role: "review",
          parentRuntimeMode: "auto",
          parentInteractionMode: "default",
          runtimeMode: "full-access",
        });
        assert.isFalse(runtimeEscalation.ok);
        if (!runtimeEscalation.ok) {
          assert.equal(runtimeEscalation.error.code, "runtime_mode_escalation_denied");
        }

        const unsupportedExplicit = yield* runScenario({
          role: "review",
          parentRuntimeMode: "full-access",
          parentInteractionMode: "default",
          runtimeMode: "full-access",
          targetInstanceId: narrowProviderId,
        });
        assert.isFalse(unsupportedExplicit.ok);
        if (!unsupportedExplicit.ok) {
          assert.equal(unsupportedExplicit.error.code, "invalid_request");
        }

        const interactionEscalation = yield* runScenario({
          role: "reviewer",
          parentRuntimeMode: "full-access",
          parentInteractionMode: "plan",
          interactionMode: "default",
        });
        assert.isFalse(interactionEscalation.ok);
        if (!interactionEscalation.ok) {
          assert.equal(interactionEscalation.error.code, "interaction_mode_escalation_denied");
        }
      }),
  );

  it.effect(
    "proactively substitutes role.fallbackModelSelection when the resolved quota window is exhausted until resetsAt expires",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const startNow = yield* DateTime.now;
        const resetAtIso = DateTime.formatIso(DateTime.add(startNow, { minutes: 30 }));
        let fallbackExhausted = false;
        const commands: Array<{ readonly modelSelection: unknown }> = [];
        let latestSubagent: unknown = null;
        const rolesWithFallback = DEFAULT_AGENT_ROLES.map((role) =>
          role.id === "coder"
            ? {
                ...role,
                fallbackModelSelection: {
                  instanceId: claudeInstanceId,
                  model: "claude-sonnet-4-6",
                },
              }
            : role,
        );
        const makeProviders = (): ReadonlyArray<ServerProvider> => [
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            usageLimits: {
              checkedAt: DateTime.formatIso(startNow),
              windows: [
                {
                  id: "primary",
                  label: "5h window",
                  kind: "session",
                  usedPercent: 100,
                  resetsAt: resetAtIso,
                },
              ],
            },
          },
          {
            ...providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            }),
            ...(fallbackExhausted
              ? {
                  usageLimits: {
                    checkedAt: DateTime.formatIso(startNow),
                    windows: [
                      {
                        id: "five_hour",
                        label: "5h window",
                        kind: "session" as const,
                        usedPercent: 100,
                        resetsAt: resetAtIso,
                      },
                    ],
                  },
                }
              : {}),
          },
        ];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(latestSubagent === null ? [] : [latestSubagent])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as unknown as { readonly modelSelection: unknown });
                const selection = (
                  command as unknown as {
                    readonly modelSelection: {
                      readonly instanceId: ProviderInstanceId;
                      readonly model: string;
                    };
                  }
                ).modelSelection;
                const nextTask = {
                  id: NodeId.make(`node:quota-${commands.length}`),
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId,
                  providerInstanceId: selection.instanceId,
                  model: selection.model,
                  status: "running",
                  result: null,
                };
                latestSubagent = nextTask;
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            agentRoles: rolesWithFallback,
            agentRoleAssignments: {
              coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(makeProviders),
            refreshInstance: () => Effect.sync(makeProviders),
          }),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // Exhausted primary window routes role delegation straight to fallback.
          yield* service.delegateTask(scope, {
            task: "Implement feature.",
            role: "implementation",
            mode: "async",
            clientRequestId: "quota-skip-1",
          });
          // Pre-resolved teammate prompt + target also substitutes role fallback when exhausted.
          yield* service.delegateTask(scope, {
            task: "Team Coder: implement follow-up.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            mode: "async",
            clientRequestId: "quota-skip-2",
          });
          // Ineligible (exhausted) fallback is not substituted.
          fallbackExhausted = true;
          yield* service.delegateTask(scope, {
            task: "Implement while fallback also exhausted.",
            role: "implementation",
            mode: "async",
            clientRequestId: "quota-skip-3",
          });
          // Once window resetsAt expires, primary model resumes.
          fallbackExhausted = false;
          yield* TestClock.adjust(Duration.minutes(31));
          yield* service.delegateTask(scope, {
            task: "Implement after quota window reset.",
            role: "implementation",
            mode: "async",
            clientRequestId: "quota-skip-4",
          });

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
              { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
              { instanceId: codexInstanceId, model: "gpt-5.4" },
              { instanceId: codexInstanceId, model: "gpt-5.4" },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it("classifies Devin ACP rate-limit errors as usage_limit with parsed UTC and relative resetAt", () => {
    const observedTwentyOne = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage:
        "Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 21 minutes (at 19:34 UTC).",
    });
    assert.deepEqual(
      acpRegistryPromptFailure(
        "devin",
        observedTwentyOne,
        DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-22T19:13:20.000Z")),
      ),
      {
        class: "usage_limit",
        message: observedTwentyOne.errorMessage,
        code: "-32603",
        retryable: null,
        resetAt: "2026-11-22T19:34:00.000Z",
      },
    );

    const observedTwo = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage:
        "Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 2 minutes (at 19:42 UTC).",
    });
    assert.equal(
      acpRegistryPromptFailure(
        "devin",
        observedTwo,
        DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-22T19:40:15.000Z")),
      ).resetAt,
      "2026-11-22T19:42:00.000Z",
    );

    const midnightRollover = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage:
        "Reached free model rate limit. Your limit will reset in 21 minutes (at 00:11 UTC).",
    });
    assert.equal(
      acpRegistryPromptFailure(
        "devin",
        midnightRollover,
        DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-22T23:50:10.000Z")),
      ).resetAt,
      "2026-11-23T00:11:00.000Z",
    );

    const nonLimit = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Devin internal session failure.",
    });
    assert.equal(acpRegistryPromptFailure("devin", nonLimit).class, "provider_error");
    assert.isUndefined(acpRegistryPromptFailure("devin", nonLimit).resetAt);
    assert.equal(
      acpRegistryPromptFailure("other-agent", observedTwentyOne).class,
      "provider_error",
    );
  });

  it.effect(
    "trips the in-memory usage_limit circuit breaker on subagent failure so subsequent delegations route to role fallback until resetAt",
    () =>
      Effect.gen(function* () {
        const startNow = yield* DateTime.now;
        const startNowMs = DateTime.toEpochMillis(startNow);
        const resetAtParts = DateTime.toPartsUtc(DateTime.add(startNow, { minutes: 21 }));
        const resetUtcHours = String(resetAtParts.hour).padStart(2, "0");
        const resetUtcMinutes = String(resetAtParts.minute).padStart(2, "0");
        const devinFailure = acpRegistryPromptFailure(
          "devin",
          new EffectAcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: `Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 21 minutes (at ${resetUtcHours}:${resetUtcMinutes} UTC).`,
          }),
          startNowMs,
        );
        assert.equal(devinFailure.class, "usage_limit");
        assert.isDefined(devinFailure.resetAt);

        const failedRunId = RunId.make("run:devin-failed-child");
        const failedChildThreadId = ThreadId.make("thread:devin-failed-child");
        const commands: Array<{ readonly modelSelection: unknown }> = [];
        const subagents: Array<{
          readonly id: NodeId;
          readonly threadId: ThreadId;
          readonly origin: "app_owned";
          readonly childThreadId: ThreadId;
          readonly providerInstanceId: ProviderInstanceId;
          readonly model: string;
          readonly status: "running" | "failed";
          readonly result: null;
        }> = [];
        let firstTaskFailed = false;

        const rolesWithFallback = DEFAULT_AGENT_ROLES.map((role) =>
          role.id === "coder"
            ? {
                ...role,
                fallbackModelSelection: {
                  instanceId: codexInstanceId,
                  model: "gpt-5.4",
                },
              }
            : role,
        );

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            delegatedTaskResultPending: () => Effect.succeed(false),
            getThreadRecords: (threadId, fields) =>
              Effect.sync(() => {
                if (threadId === parentThreadId) {
                  return parentProjection(subagents);
                }
                if (threadId === failedChildThreadId && firstTaskFailed) {
                  const failedRun = {
                    id: failedRunId,
                    threadId: failedChildThreadId,
                    ordinal: 1,
                    status: "failed" as const,
                    rootNodeId: NodeId.make("node:devin-failed-root"),
                    providerInstanceId: acpRegistryInstanceId,
                    modelSelection: {
                      instanceId: acpRegistryInstanceId,
                      model: "devin-default",
                    },
                    startedAt: startNow,
                    completedAt: startNow,
                  };
                  if ((fields as ReadonlyArray<string>).includes("turnItems")) {
                    return {
                      messages: [],
                      turnItems: [
                        {
                          id: TurnItemId.make("turn-item:devin-rate-limit"),
                          threadId: failedChildThreadId,
                          runId: failedRunId,
                          nodeId: NodeId.make("node:devin-failed-root"),
                          ordinal: 1,
                          type: "error",
                          status: "failed",
                          failure: devinFailure,
                          createdAt: startNow,
                          updatedAt: startNow,
                        },
                      ],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  return {
                    ...childProjection,
                    thread: {
                      id: failedChildThreadId,
                      title: "Devin Child",
                      modelSelection: {
                        instanceId: acpRegistryInstanceId,
                        model: "devin-default",
                      },
                    },
                    runs: [failedRun],
                  } as unknown as OrchestrationV2ThreadProjection;
                }
                return childProjection;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type !== "delegated_task.request") {
                  return { sequence: 1, storedEvents: [] } as never;
                }
                commands.push(command as unknown as { readonly modelSelection: unknown });
                const index = commands.length;
                const assignedChildId =
                  index === 1
                    ? failedChildThreadId
                    : ThreadId.make(`thread:breaker-child-${index}`);
                const nextTask = {
                  id: NodeId.make(`node:breaker-task-${index}`),
                  threadId: parentThreadId,
                  origin: "app_owned" as const,
                  childThreadId: assignedChildId,
                  providerInstanceId: command.modelSelection.instanceId,
                  model: command.modelSelection.model,
                  status: "running" as const,
                  result: null,
                };
                subagents.push(nextTask);
                return {
                  sequence: index,
                  storedEvents: [{ event: { type: "subagent.updated", payload: nextTask } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            agentRoles: rolesWithFallback,
            agentRoleAssignments: {
              coder: { instanceId: acpRegistryInstanceId, model: "devin-default" },
            },
          }),
          // Note: acpRegistry reports NO live usageLimits windows here.
          providerRegistryLayer([
            providerSnapshot({
              instanceId: acpRegistryInstanceId,
              driver: ProviderDriverKind.make("acpRegistry"),
              model: "devin-default",
            }),
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([acpRegistryInstanceId, codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // Subagent 1 dispatches onto primary Devin model (no windows reported).
          const first = yield* service.delegateTask(scope, {
            task: "Implement part 1.",
            role: "implementation",
            mode: "async",
            clientRequestId: "breaker-1",
          });
          // Subagent 1 fails with Devin rate-limit error; reading status observes usage_limit + resetAt.
          firstTaskFailed = true;
          const firstStatus = yield* service.taskStatus(scope, first.taskId);
          assert.equal(firstStatus.status, "failed");

          // Subagent 2 skips the breaker-tripped Devin model and routes straight to fallback.
          yield* service.delegateTask(scope, {
            task: "Implement part 2.",
            role: "implementation",
            mode: "async",
            clientRequestId: "breaker-2",
          });

          // After TTL expires past parsed resetAt, Subagent 3 routes back to primary Devin model.
          yield* TestClock.adjust(Duration.minutes(23));
          yield* service.delegateTask(scope, {
            task: "Implement part 3.",
            role: "implementation",
            mode: "async",
            clientRequestId: "breaker-3",
          });

          assert.deepEqual(
            commands.map((entry) => entry.modelSelection),
            [
              { instanceId: acpRegistryInstanceId, model: "devin-default" },
              { instanceId: codexInstanceId, model: "gpt-5.4" },
              { instanceId: acpRegistryInstanceId, model: "devin-default" },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );
});

describe("OrchestratorMcpService thread lookup", () => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const launched = liveThreadShell(ThreadId.make(`mcp:${bareId}`));
  const deletedLaunched = { ...launched, deletedAt: DateTime.makeUnsafe("2026-10-05T00:00:00Z") };
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
    linkedEnvironments: false,
  };
  const service = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    sent: Ref.Ref<number>,
    overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
  ) =>
    layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
            sendToThread: () => Ref.update(sent, (count) => count + 1).pipe(Effect.as({} as never)),
            ...overrides,
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );
  const failuresFor = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = yield* mcp.readThread(client, { threadId: bareId }).pipe(Effect.flip);
        const send = yield* mcp
          .sendToThread(client, { threadId: bareId, message: "hello" })
          .pipe(Effect.flip);
        const wait = yield* mcp.waitForThread(client, { threadId: bareId }).pipe(Effect.flip);
        return { read, send, wait, sends: yield* Ref.get(sent) };
      }).pipe(Effect.provide(service(shells, sent)));
    });

  it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
    Effect.gen(function* () {
      const { read, send, wait, sends } = yield* failuresFor([launched]);
      for (const error of [read, send, wait]) {
        assert.equal(error.code, "thread_not_found");
        assert.include(error.message, `mcp:${bareId}`);
      }
      assert.equal(sends, 0);
    }),
  );

  it.effect("keeps the plain message for an id that matches nothing", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([]);
      assert.equal(read.code, "thread_not_found");
      assert.equal(read.message, `Thread ${bareId} is no longer available.`);
      assert.equal(send.code, "thread_not_found");
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.code, "thread_not_found");
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("does not name an mcp: thread that was deleted", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([deletedLaunched]);
      assert.equal(read.message, `Thread ${bareId} is no longer available.`);
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("tells an agent steering a finished thread to start a new turn instead", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const mode of ["steer", "restart"] as const) {
          const error = yield* mcp
            .sendToThread(client, { threadId: launched.id, message: "hello", mode })
            .pipe(Effect.flip);
          assert.equal(error.code, "thread_not_sendable");
          assert.include(error.message, 'mode: "auto"');
          assert.include(error.message, '"queue"');
        }
      }).pipe(
        Effect.provide(
          service([launched], sent, {
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            sendToThread: (input) =>
              Effect.fail(
                new ThreadManagementService.ThreadManagementNoSteerableRunError({
                  threadId: input.threadId,
                  mode: input.mode === "restart" ? "restart" : "steer",
                }),
              ),
          }),
        ),
      );
    }),
  );

  it.effect("records the linked environment's thread that sent a message", () =>
    Effect.gen(function* () {
      const target = liveThreadShell(ThreadId.make("thread:target"));
      const sender = {
        environmentId: EnvironmentId.make("environment:a"),
        threadId: ThreadId.make("thread:orc"),
        title: "orc lead",
      };
      const linked = (senderThread?: typeof sender): McpInvocationScope => ({
        ...client,
        client: {
          sessionId: "link-a",
          label: "A",
          access: "full-access",
          linked: true,
          ...(senderThread === undefined ? {} : { senderThread }),
        },
      });
      const sendAs = (scope: McpInvocationScope) =>
        Effect.gen(function* () {
          const inputs: Array<ThreadManagementService.ThreadManagementSendInput> = [];
          const sent = yield* Ref.make(0);
          yield* Effect.gen(function* () {
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* mcp.sendToThread(scope, { threadId: target.id, message: "hello" });
          }).pipe(
            Effect.provide(
              service([target], sent, {
                getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
                sendToThread: (input) => {
                  inputs.push(input);
                  return Effect.succeed({
                    run: { id: RunId.make("run:sent"), status: "running" },
                    delivery: "started",
                  } as never);
                },
              }),
            ),
          );
          return inputs[0];
        });

      const fromLink = yield* sendAs(linked(sender));
      assert.deepStrictEqual(fromLink?.linkedSender, sender);
      assert.isUndefined(fromLink?.senderThreadId);
      assert.isUndefined((yield* sendAs(linked()))?.linkedSender);
    }),
  );

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* mcp
          .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unauthorized target access"),
          }),
        ),
      );
    }),
  );

  it.effect("waits on the caller's own thread without a separate shell lookup", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* mcp.waitForThread(
          {
            ...client,
            thread: {
              threadId: launched.id,
              providerSessionId: "provider-session:wait-self",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          },
          { threadId: launched.id },
        );
        assert.deepEqual(result, {
          threadId: launched.id,
          runId: null,
          status: "idle",
          timedOut: false,
        });
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unexpected shell lookup for the caller"),
            getThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            waitForThread: () =>
              Effect.succeed({ threadId: launched.id, run: null, timedOut: false }),
          }),
        ),
      );
    }),
  );
});

describe("OrchestratorMcpService thread list", () => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (
    id: string,
    projectId: string,
    snoozed: boolean,
    waiting = false,
    pinned = false,
  ) => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed" as const,
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    pinnedAt: pinned ? DateTime.makeUnsafe("2026-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent" as const,
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command" as const, awaited: true as const },
        ]
      : [],
  });
  const shells = [
    shell("thread:a-snoozed", "project:a", true),
    shell("thread:a-awake", "project:a", false),
    shell("thread:b-snoozed", "project:b", true, true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
  ];
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          listProjectThreads: (input) =>
            Effect.succeed(
              shells.filter(
                (thread) => input.projectId === undefined || thread.projectId === input.projectId,
              ),
            ),
          getShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
            shellRequests.push(threadIds);
            return Effect.succeed({
              threads: shells.filter((thread) => threadIds.includes(thread.id)),
            } as never);
          },
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            shells.some((thread) => thread.projectId === id)
              ? Effect.succeedSome({
                  id,
                  title: id,
                  workspaceRoot: `/projects/${id}`,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.threadId, thread.projectId]),
        [
          ["thread:a-snoozed", "project:a"],
          ["thread:b-snoozed", "project:b"],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.pinned),
        [false, true],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.blockedOnThreadWait, thread.pendingBackgroundTasks]),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("refuses a projectId that names no project", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp
        .listThreads(client, { projectId: ProjectId.make("project:missing") })
        .pipe(Effect.result);
      if (Result.isSuccess(listed)) {
        assert.fail(`listed threads for a missing project: ${JSON.stringify(listed.success)}`);
      }
      assert.equal(listed.failure.code, "invalid_request");
      assert.include(listed.failure.message, "not found");
    }).pipe(Effect.provide(service)),
  );

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-snoozed"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-snoozed")]]);
    }).pipe(Effect.provide(service)),
  );

  it.effect("points a caller outside any thread at allProjects when it omits projectId", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp.listThreads(client, {}).pipe(Effect.flip);
      assert.equal(error.code, "target_required");
      assert.include(error.message, "allProjects");
    }).pipe(Effect.provide(service)),
  );
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (cwd: string): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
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
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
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
            Queue.offer(events, {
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
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect.each([
    {
      name: "a running turn",
      queued: false,
      stop: { reason: undefined, message: "Stopped by an agent" },
    },
    {
      name: "a running turn with a queued message",
      queued: true,
      stop: { reason: "Make room", message: "Stopped by an agent: Make room" },
    },
  ])("ec_thread_interrupt stop reports the run it interrupted on $name", ({ queued, stop }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-stop");
      const layerAdapters = ProviderAdapterRegistry.layerSingle(liveAdapter(cwd));
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
        { name: "mcp-thread-stop" },
        layerAdapters,
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerThreads = ThreadManagementService.layer.pipe(
        Layer.provideMerge(layerOrchestrator),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );
      const layerTest = layerOrchestratorService.pipe(
        Layer.provideMerge(layerThreads),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerAdapters,
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (text: string, type: "start_immediately" | "queue_after_active") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${text}`),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type },
            createdBy: "user",
            creationSource: "web",
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-stop"),
          title: "Stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* send("work", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(running);
        if (queued) yield* send("later", "queue_after_active");
        const before = yield* orchestrator.getThreadProjection(threadId);
        const runningRun = before.runs.find((run) => run.status === "running")!;
        assert.equal(before.runs.filter((run) => run.status === "queued").length, queued ? 1 : 0);
        // A task the thread delegated, running when the thread is stopped.
        const childRunning = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId !== threadId &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId: threadId,
          parentRunId: runningRun.id,
          parentNodeId: runningRun.rootNodeId!,
          task: "child work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
          .childThreadId!;

        const stopped = yield* service.interruptThread(client, {
          threadId,
          stop: true,
          clientRequestId: "stop",
          ...(stop.reason === undefined ? {} : { reason: stop.reason }),
        });
        assert.deepEqual(stopped, {
          threadId,
          runId: runningRun.id,
          status: "interrupt_requested",
        });
        // An agent's Stop must not read as the user's, on its thread or a task it delegated.
        const interruptMessages = (id: ThreadId) =>
          orchestrator
            .getThreadProjection(id)
            .pipe(
              Effect.map(({ turnItems }) =>
                turnItems.flatMap((item) =>
                  item.type === "run_interrupt_request" ? [item.message] : [],
                ),
              ),
            );
        assert.deepEqual(yield* interruptMessages(threadId), [stop.message]);
        assert.deepEqual(yield* interruptMessages(childThreadId), [stop.message]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});

describe("OrchestratorMcpService reservations and completion receipts", () => {
  const parentThreadId = ThreadId.make("thread:mcp-receipts-parent");
  const childThreadId = ThreadId.make("thread:mcp-receipts-child");
  const siblingThreadId = ThreadId.make("thread:mcp-receipts-sibling");
  const parentRunId = RunId.make("run:mcp-receipts-parent");
  const childRunId = RunId.make("run:mcp-receipts-child");
  const parentNodeId = NodeId.make("node:mcp-receipts-root");
  const projectId = ProjectId.make("project:mcp-receipts");
  const codexInstanceId = ProviderInstanceId.make("codex");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-receipts"),
    requestNamespace: "provider-session:mcp-receipts",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-receipts",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const readyCodexProvider = (): ServerProvider => ({
    instanceId: codexInstanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-13T00:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const singleCodexAdapterLayer = () =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed([codexInstanceId]),
        get: (instanceId) =>
          instanceId === codexInstanceId
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const makeParentProjection = (
    subagents: ReadonlyArray<unknown>,
    worktreePath: string | null = null,
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        worktreePath,
        lineage: { rootThreadId: parentThreadId, parentThreadId: null, relationshipToParent: null },
        createdBy: "user",
        creationSource: "web",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        },
      ],
      contextTransfers: [],
      subagents: (
        subagents as ReadonlyArray<Partial<OrchestrationV2ThreadProjection["subagents"][number]>>
      ).map((task) => ({ prompt: "", ...task })),
    }) as unknown as OrchestrationV2ThreadProjection;

  it.effect.each([
    "completed",
    "failed",
    "cancelled",
    "opt-out",
    "removed",
    "manually completed",
    "record only",
  ] as const)("settles delegated summary and completion receipts (%s)", (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-receipt-shared-",
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "newFile.ts"),
          "export const one = 1;\nexport const two = 2;\n",
        );
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-receipt-state-" }),
          ),
        );

        const baseSha = "1111111111111111111111111111111111111111";
        const headSha = "2222222222222222222222222222222222222222";
        const settledRef = yield* Ref.make(false);
        const terminalStatus =
          outcome === "cancelled"
            ? "cancelled"
            : outcome === "completed" || outcome === "opt-out" || outcome === "record only"
              ? "completed"
              : "failed";
        const summary =
          terminalStatus === "completed"
            ? "Implemented the routing change.\n\nThe focused route regression passed, including the fallback case."
            : "Provider reported a terminal error.\nRetry after restoring the fixture.";
        const checklistItemId =
          outcome === "opt-out" || outcome === "record only" ? undefined : "item-feature";
        const parentWorktree = outcome === "record only" ? null : workspaceRoot;
        const recordedTaskRef = yield* Ref.make<{
          readonly id: NodeId;
          readonly prompt: string;
        } | null>(null);

        const parentShell = {
          ...liveThreadShell(parentThreadId),
          projectId,
          worktreePath: parentWorktree,
        };
        const makeChildShell = (id: ThreadId) => ({
          ...liveThreadShell(id),
          projectId,
          worktreePath: workspaceRoot,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        });
        const shells: Record<string, OrchestrationV2ThreadShell> = {
          [parentThreadId]: parentShell,
          [childThreadId]: makeChildShell(childThreadId),
          [siblingThreadId]: makeChildShell(siblingThreadId),
        };

        const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          cancelDelegatedTask: () => Ref.set(settledRef, true),
          getThreadEventSequence: () => Effect.succeed(0),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          getThreadShell: (id) => Effect.succeed(shells[id] ?? null),
          getThreadRecords: (threadId, _fields, filter) =>
            Effect.all([Ref.get(recordedTaskRef), Ref.get(settledRef)]).pipe(
              Effect.map(([recordedTask, isSettled]) => {
                if (threadId === parentThreadId) {
                  const subagents = [
                    ...(recordedTask === null
                      ? []
                      : [
                          {
                            id: recordedTask.id,
                            threadId: parentThreadId,
                            runId: parentRunId,
                            parentNodeId,
                            origin: "app_owned" as const,
                            childThreadId,
                            providerInstanceId: codexInstanceId,
                            driver: "codex",
                            model: "gpt-5.4",
                            prompt: recordedTask.prompt,
                            status: isSettled ? terminalStatus : ("running" as const),
                            result: isSettled && outcome !== "record only" ? summary : null,
                            completionDelivery: isSettled
                              ? { state: "acknowledged" as const }
                              : undefined,
                          },
                        ]),
                    {
                      id: NodeId.make("node:mcp-receipts-sibling"),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: siblingThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: taskPrompt({ role: "implementation", task: "Sibling work" }),
                      status: "running" as const,
                      result: null,
                    },
                  ];
                  return makeParentProjection(subagents, parentWorktree);
                }
                return {
                  thread: {
                    id: childThreadId,
                    projectId,
                    title: "Child",
                    worktreePath: workspaceRoot,
                    lineage: {
                      rootThreadId: parentThreadId,
                      parentThreadId,
                      relationshipToParent: "subagent",
                    },
                    modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                  runs: [
                    {
                      id: childRunId,
                      ordinal: 1,
                      delegatedTaskId: recordedTask?.id,
                      status: isSettled ? terminalStatus : "running",
                      providerInstanceId: codexInstanceId,
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      requestedAt: DateTime.makeUnsafe(100),
                      startedAt: DateTime.makeUnsafe(100),
                      completedAt: isSettled ? DateTime.makeUnsafe(250) : null,
                    },
                  ],
                  contextTransfers: [],
                  messages: [],
                  subagents: [],
                  providerThreads: [],
                  providerTurns: [],
                  nodes: [],
                  runtimeRequests: [],
                  turnItems: isSettled
                    ? [
                        {
                          id: "turn-item:test-cmd",
                          runId: childRunId,
                          ordinal: 1,
                          type: "command_execution",
                          status: "completed",
                          input: "vp test run src/feature.test.ts",
                          output: "Test Files  1 passed (1)\nTests  3 passed (3)\n",
                          exitCode: 0,
                          startedAt: DateTime.makeUnsafe(120),
                          completedAt: DateTime.makeUnsafe(220),
                        },
                        {
                          id: "turn-item:custom-verify",
                          runId: childRunId,
                          ordinal: 2,
                          type: "command_execution",
                          status: "completed",
                          input: "node scripts/custom-verify.mjs",
                          output: "OK\n",
                          exitCode: 0,
                          startedAt: DateTime.makeUnsafe(225),
                          completedAt: DateTime.makeUnsafe(245),
                        },
                        ...(outcome === "record only"
                          ? [summary, "Done."].map((body, index) => ({
                              id: TurnItemId.make(`turn-item:summary-${index}`),
                              messageId: MessageId.make(`message:summary-${index}`),
                              runId: childRunId,
                              ordinal: 3 + index,
                              type: "assistant_message",
                              text: body,
                            }))
                          : []),
                      ].filter(
                        (item) =>
                          outcome !== "record only" ||
                          (filter?.turnItemTypes?.some((type) => type === item.type) ?? true),
                      )
                    : [],
                  ...(isSettled &&
                  outcome === "record only" &&
                  filter?.turnItemOrdinalTypes?.includes("command_execution")
                    ? { lastTurnItemOrdinals: new Map([[childRunId, 2]]) }
                    : {}),
                } as unknown as OrchestrationV2ThreadProjection;
              }),
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "delegated_task.request") {
                const id = NodeId.make("node:mcp-receipts-task-1");
                yield* Ref.set(recordedTaskRef, { id, prompt: command.task });
                if (outcome === "record only") yield* Ref.set(settledRef, true);
                return {
                  sequence: 1,
                  storedEvents: [
                    {
                      event: {
                        type: "subagent.updated",
                        payload: {
                          id,
                          threadId: parentThreadId,
                          origin: "app_owned",
                          childThreadId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: command.task,
                          status: "running",
                          result: null,
                        },
                      },
                    },
                  ],
                } as never;
              }
              return { sequence: 2, storedEvents: [] } as never;
            }),
        });

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          configLayer,
          threadManagementLayer,
          ServerSettings.layerTest({
            agentRoleAssignments: {
              coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([readyCodexProvider()]),
            refreshInstance: () => Effect.succeed([readyCodexProvider()]),
          }),
          singleCodexAdapterLayer(),
          Layer.mock(ProjectService.ProjectService)({
            getById: (requestedId) =>
              Effect.succeed(
                requestedId === projectId && outcome !== "record only"
                  ? Option.some({
                      id: projectId,
                      title: "Receipt Project",
                      workspaceRoot,
                    } as Project)
                  : Option.none(),
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolveCommit: () =>
              Ref.get(settledRef).pipe(
                Effect.map((isSettled) => ({ commitSha: isSettled ? headSha : baseSha })),
              ),
            execute: (input) =>
              Effect.succeed({
                exitCode: 0,
                stdout: input.args.includes("--numstat")
                  ? "14\t3\tsrc/feature.ts\n"
                  : input.args.includes("ls-files")
                    ? "src/newFile.ts\n"
                    : "",
                stderr: "",
              } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);

          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [
              {
                id: "item-feature",
                text: "Implement feature",
                status: "pending",
                verifyCmd: "node scripts/custom-verify.mjs",
              },
            ],
          });

          yield* reserveTeamFiles(scratchpadScope, {
            ownerThreadId: childThreadId,
            ownerLabel: "Coder",
            checklistItemId: "item-feature",
            root: workspaceRoot,
            files: ["src/feature.ts"],
            mode: "block",
          });
          yield* reserveTeamFiles(scratchpadScope, {
            ownerThreadId: siblingThreadId,
            ownerLabel: "Sibling",
            root: workspaceRoot,
            files: ["src/sibling.ts"],
            mode: "warn",
          });

          const invalid = yield* service
            .delegateTask(scope, {
              task: "Do not spawn an orphan.",
              checklistItemId: "missing",
            })
            .pipe(Effect.flip);
          assert.equal(invalid.code, "invalid_request");
          assert.isNull(yield* Ref.get(recordedTaskRef));

          const delegated = yield* service.delegateTask(scope, {
            role: outcome === "opt-out" ? "planner" : "implementation",
            checklistItemId,
            ...(outcome === "opt-out"
              ? {}
              : {
                  recordToScratchpad: { heading: "Route report", author: "Coder" },
                }),
            task: "Implement src/feature.ts and verify.",
            mode: outcome === "record only" ? "wait" : "async",
            clientRequestId: "delegate-shared-receipt",
          });
          if (outcome === "record only") {
            assert.equal(delegated.status, "completed");
            assert.isNull(delegated.baseSha ?? null);
            assert.equal(delegated.summary, summary);
            yield* Effect.all(
              [
                service.taskStatus(scope, delegated.taskId),
                service.taskStatus(scope, delegated.taskId),
              ],
              { concurrency: 2 },
            );
            const entries = (yield* readTeamScratchpad(parentThreadId)).entries;
            const recorded = entries.filter((entry) => entry.heading === "Route report");
            assert.lengthOf(recorded, 1);
            assert.equal(recorded[0]?.author, "Coder");
            assert.isTrue(recorded[0]?.text.endsWith(`\n${delegated.summary}`));
            return;
          }
          assert.equal(delegated.status, "running");
          assert.equal(delegated.baseSha ?? null, baseSha);
          assert.isUndefined(delegated.receipt);
          assert.equal((yield* listTeamReservations(scratchpadScope)).length, 2);

          assert.equal(
            (yield* readTeamChecklist(scratchpadScope)).items[0]?.status,
            checklistItemId === undefined ? "pending" : "in_progress",
          );
          if (outcome === "removed") {
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "remove_item",
              id: "item-feature",
            });
          }
          if (outcome === "manually completed") {
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update_item",
              id: "item-feature",
              status: "completed",
            });
          }
          if (terminalStatus === "cancelled") {
            yield* service.cancelTask(scope, { taskId: delegated.taskId });
            const cancelledItem = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(cancelledItem?.status, "failed");
            assert.isDefined(cancelledItem?.failureReason);
            assert.include((yield* readTeamScratchpadNotes(scratchpadScope)).notes, summary);
          } else {
            yield* Ref.set(settledRef, true);
          }
          const [settled] = yield* Effect.all(
            [
              service.taskStatus(scope, delegated.taskId),
              service.taskStatus(scope, delegated.taskId),
            ],
            { concurrency: 2 },
          );
          assert.equal(settled.status, terminalStatus);
          const settledItem = (yield* readTeamChecklist(scratchpadScope)).items[0];
          assert.equal(
            settledItem?.status,
            outcome === "removed"
              ? undefined
              : outcome === "manually completed"
                ? "completed"
                : outcome === "completed"
                  ? "in_progress"
                  : outcome === "failed" || outcome === "cancelled"
                    ? "failed"
                    : "pending",
          );
          if (outcome === "completed") {
            assert.isUndefined(settledItem?.claim);
            assert.isTrue(
              settledItem?.verificationEvidence?.some(
                (entry) => entry.kind === "completion_receipt" && entry.passed === true,
              ) ?? false,
            );
          }
          if (outcome === "failed" || outcome === "cancelled") {
            assert.isDefined(settledItem?.failureReason);
          }
          yield* service.taskStatus(scope, delegated.taskId);
          const notes = (yield* readTeamScratchpadNotes(scratchpadScope)).notes;
          if (outcome === "opt-out") {
            assert.equal(notes, "");
            return;
          }
          assert.include(notes, summary);
          assert.equal(notes.split(summary).length, 2);
          if (terminalStatus !== "completed") {
            assert.include(notes, `status: ${terminalStatus}`);
            assert.include(notes, "checklistItemId: item-feature");
            assert.include(notes, `taskId: ${delegated.taskId}`);
            return;
          }
          assert.include(notes, "[Coder] Route report");
          assert.equal(settled.baseSha, baseSha);
          assert.isDefined(settled.receipt);
          assert.equal(settled.receipt?.taskId, delegated.taskId);
          assert.equal(settled.receipt?.childThreadId, childThreadId);
          assert.equal(settled.receipt?.checklistItemId, "item-feature");
          assert.equal(settled.receipt?.ownerRole, "coder");
          assert.equal(settled.receipt?.baseSha, baseSha);
          assert.equal(settled.receipt?.headSha, headSha);
          assert.deepEqual(settled.receipt?.files, ["src/feature.ts", "src/newFile.ts"]);
          assert.equal(settled.receipt?.additions, 16);
          assert.equal(settled.receipt?.deletions, 3);
          assert.equal(settled.receipt?.status, "passed");
          assert.deepEqual(
            settled.receipt?.checks.map((check) => ({
              source: check.source,
              exitCode: check.exitCode,
              errorCount: check.errorCount,
            })),
            [
              { source: "test", exitCode: 0, errorCount: 0 },
              { source: "verify_cmd", exitCode: 0, errorCount: 0 },
            ],
          );

          const remainingReservations = yield* listTeamReservations(scratchpadScope);
          assert.equal(remainingReservations.length, 1);
          assert.equal(remainingReservations[0]?.ownerThreadId, siblingThreadId);

          const teamPage = yield* readTeamScratchpad(parentThreadId);
          assert.equal(teamPage.receipts?.length, 1);
          assert.equal(teamPage.receipts?.[0]?.id, settled.receipt?.id);
        }).pipe(
          Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "captures baseSha for worktree isolation and degrades to null when shared root is not a git repository",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-receipt-git-" });
          const nonGitRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-receipt-nongit-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-receipt-worktree-state-" }),
            ),
          );

          const worktreeBaseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
          const currentRootRef = yield* Ref.make(gitRoot);
          const nonGitSettledRef = yield* Ref.make(false);
          const tasksRef = yield* Ref.make<
            ReadonlyArray<{
              readonly id: NodeId;
              readonly childThreadId: ThreadId;
              readonly prompt: string;
            }>
          >([]);

          const worktreeChildId = ThreadId.make("thread:mcp-receipts-wt-child");
          const nonGitChildId = ThreadId.make("thread:mcp-receipts-nongit-child");

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadShell: (id) =>
                Ref.get(currentRootRef).pipe(
                  Effect.map((root) =>
                    id === parentThreadId
                      ? { ...liveThreadShell(parentThreadId), projectId, worktreePath: null }
                      : {
                          ...liveThreadShell(id),
                          projectId,
                          worktreePath: root,
                          lineage: {
                            rootThreadId: parentThreadId,
                            parentThreadId,
                            relationshipToParent: "subagent" as const,
                          },
                        },
                  ),
                ),
              getThreadRecords: (threadId) =>
                Effect.all([
                  Ref.get(tasksRef),
                  Ref.get(currentRootRef),
                  Ref.get(nonGitSettledRef),
                ]).pipe(
                  Effect.map(([tasks, root, nonGitSettled]) => {
                    if (threadId === parentThreadId) {
                      return makeParentProjection(
                        tasks.map((entry) => ({
                          id: entry.id,
                          threadId: parentThreadId,
                          runId: parentRunId,
                          parentNodeId,
                          origin: "app_owned" as const,
                          childThreadId: entry.childThreadId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: entry.prompt,
                          status:
                            entry.childThreadId === nonGitChildId && nonGitSettled
                              ? ("completed" as const)
                              : ("running" as const),
                          result:
                            entry.childThreadId === nonGitChildId && nonGitSettled ? "done" : null,
                          completionDelivery:
                            entry.childThreadId === nonGitChildId && nonGitSettled
                              ? { state: "acknowledged" as const }
                              : undefined,
                        })),
                        null,
                      );
                    }
                    const isSettledNonGit = threadId === nonGitChildId && nonGitSettled;
                    return {
                      thread: {
                        id: threadId,
                        projectId,
                        title: "Child",
                        worktreePath: root,
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent",
                        },
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      },
                      runs: [
                        {
                          id: RunId.make(`run:${threadId}`),
                          ordinal: 1,
                          status: isSettledNonGit ? "completed" : "running",
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          requestedAt: DateTime.makeUnsafe(10),
                          startedAt: DateTime.makeUnsafe(10),
                          completedAt: isSettledNonGit ? DateTime.makeUnsafe(20) : null,
                        },
                      ],
                      contextTransfers: [],
                      messages: [],
                      subagents: [],
                      providerThreads: [],
                      providerTurns: [],
                      nodes: [],
                      runtimeRequests: [],
                      turnItems: isSettledNonGit
                        ? [
                            {
                              id: "turn-item:nongit-edit",
                              type: "file_change",
                              status: "completed",
                              fileName: "docs/notes.md",
                              additions: 5,
                              deletions: 1,
                            },
                          ]
                        : [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    const existing = yield* Ref.get(tasksRef);
                    const index = existing.length + 1;
                    const id = NodeId.make(`node:mcp-wt-${index}`);
                    const targetChildId = index === 1 ? worktreeChildId : nonGitChildId;
                    yield* Ref.set(tasksRef, [
                      ...existing,
                      { id, childThreadId: targetChildId, prompt: command.task },
                    ]);
                    return {
                      sequence: index,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id,
                              threadId: parentThreadId,
                              origin: "app_owned",
                              childThreadId: targetChildId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Ref.get(currentRootRef).pipe(
                  Effect.map((root) =>
                    requestedId === projectId
                      ? Option.some({
                          id: projectId,
                          title: "Isolation Project",
                          workspaceRoot: root,
                        } as Project)
                      : Option.none(),
                  ),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: ({ cwd }) =>
                cwd === gitRoot
                  ? Effect.succeed({ commitSha: worktreeBaseSha })
                  : Effect.fail(
                      new GitCommandError({
                        operation: "resolveCommit",
                        command: "git rev-parse HEAD",
                        cwd,
                        detail: "fatal: not a git repository",
                      }),
                    ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            const worktreeDelegated = yield* service.delegateTask(scope, {
              isolation: "worktree",
              task: "Implement isolated change.",
              mode: "async",
              clientRequestId: "delegate-worktree-base",
            });
            assert.equal(worktreeDelegated.baseSha, worktreeBaseSha);

            yield* Ref.set(currentRootRef, nonGitRoot);
            const nonGitDelegated = yield* service.delegateTask(scope, {
              isolation: "shared",
              task: "Edit docs/notes.md in non-git checkout.",
              mode: "async",
              clientRequestId: "delegate-nongit-base",
            });
            assert.isNull(nonGitDelegated.baseSha);

            yield* Ref.set(nonGitSettledRef, true);
            const nonGitSettled = yield* service.taskStatus(scope, nonGitDelegated.taskId);
            assert.equal(nonGitSettled.status, "completed");
            assert.isNull(nonGitSettled.baseSha);
            assert.isDefined(nonGitSettled.receipt);
            assert.isNull(nonGitSettled.receipt?.baseSha);
            assert.isNull(nonGitSettled.receipt?.headSha);
            assert.deepEqual(nonGitSettled.receipt?.files, ["docs/notes.md"]);
            assert.equal(nonGitSettled.receipt?.additions, 5);
            assert.equal(nonGitSettled.receipt?.deletions, 1);
            assert.equal(nonGitSettled.receipt?.status, "partial");
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-releases child file reservations when task_cancel stops a delegated task", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-cancel-release-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-cancel-release-state-" }),
          ),
        );
        const taskId = NodeId.make("node:mcp-cancel-release-task");

        const parentShell = {
          ...liveThreadShell(parentThreadId),
          projectId,
          worktreePath: workspaceRoot,
        };
        const makeChildShell = (id: ThreadId) => ({
          ...liveThreadShell(id),
          projectId,
          worktreePath: workspaceRoot,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        });
        const shells: Record<string, OrchestrationV2ThreadShell> = {
          [parentThreadId]: parentShell,
          [childThreadId]: makeChildShell(childThreadId),
          [siblingThreadId]: makeChildShell(siblingThreadId),
        };

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          configLayer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(shells[id] ?? null),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            delegatedTaskResultPending: () => Effect.succeed(false),
            cancelDelegatedTask: () => Effect.void,
            stopDelegatedTasks: () => Effect.void,
            dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? makeParentProjection(
                      [
                        {
                          id: taskId,
                          threadId: parentThreadId,
                          runId: parentRunId,
                          parentNodeId,
                          origin: "app_owned" as const,
                          childThreadId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: taskPrompt({ role: "implementation", task: "Work" }),
                          status: "running" as const,
                          result: null,
                        },
                        {
                          id: NodeId.make("node:mcp-cancel-sibling"),
                          threadId: parentThreadId,
                          origin: "app_owned" as const,
                          childThreadId: siblingThreadId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: taskPrompt({ role: "implementation", task: "Sibling" }),
                          status: "running" as const,
                          result: null,
                        },
                      ],
                      workspaceRoot,
                    )
                  : ({
                      thread: {
                        id: childThreadId,
                        projectId,
                        title: "Child",
                        worktreePath: workspaceRoot,
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent",
                        },
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      },
                      runs: [
                        {
                          id: childRunId,
                          ordinal: 1,
                          delegatedTaskId: taskId,
                          status: "running",
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          requestedAt: DateTime.makeUnsafe(10),
                          startedAt: DateTime.makeUnsafe(10),
                          completedAt: null,
                        },
                      ],
                      contextTransfers: [],
                      messages: [],
                      subagents: [],
                      providerThreads: [],
                      providerTurns: [],
                      nodes: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          singleCodexAdapterLayer(),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);

          yield* reserveTeamFiles(scratchpadScope, {
            ownerThreadId: childThreadId,
            ownerLabel: "Coder",
            root: workspaceRoot,
            files: ["src/cancelled.ts"],
            mode: "block",
          });
          yield* reserveTeamFiles(scratchpadScope, {
            ownerThreadId: siblingThreadId,
            ownerLabel: "Sibling",
            root: workspaceRoot,
            files: ["src/sibling.ts"],
            mode: "warn",
          });
          assert.equal((yield* listTeamReservations(scratchpadScope)).length, 2);

          const cancelled = yield* service.cancelTask(scope, {
            taskId,
            reason: "Superseded",
            clientRequestId: "cancel-release-1",
          });
          assert.equal(cancelled.status, "cancel_requested");

          const remaining = yield* listTeamReservations(scratchpadScope);
          assert.equal(remaining.length, 1);
          assert.equal(remaining[0]?.ownerThreadId, siblingThreadId);
        }).pipe(
          Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects team lifecycle fields without a team store, rolls back uncommitted dispatch failures, and repairs partial writes on retry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-round1-f1-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-round1-f1-state-" }),
            ),
          );

          const receiptsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
          const failDispatchRef = yield* Ref.make(false);
          const settledRef = yield* Ref.make(false);
          const dispatchCountRef = yield* Ref.make(0);
          const tasksByCommandRef = yield* Ref.make<
            ReadonlyMap<
              string,
              {
                readonly id: NodeId;
                readonly childThreadId: ThreadId;
                readonly prompt: string;
              }
            >
          >(new Map());

          const shells: Record<string, OrchestrationV2ThreadShell> = {
            [parentThreadId]: {
              ...liveThreadShell(parentThreadId),
              projectId,
              worktreePath: workspaceRoot,
            },
          };

          const makeThreadManagementLayer = () =>
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: (commandId) =>
                Ref.get(receiptsRef).pipe(Effect.map((set) => set.has(commandId))),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              cancelDelegatedTask: () => Effect.void,
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (id) =>
                Effect.succeed(
                  shells[id] ?? {
                    ...liveThreadShell(id),
                    projectId,
                    worktreePath: workspaceRoot,
                    lineage: {
                      rootThreadId: parentThreadId,
                      parentThreadId,
                      relationshipToParent: "subagent" as const,
                    },
                  },
                ),
              getThreadRecords: (threadId) =>
                Effect.all([Ref.get(tasksByCommandRef), Ref.get(settledRef)]).pipe(
                  Effect.map(([tasksByCommand, isSettled]) => {
                    if (threadId === parentThreadId) {
                      const subagents = [...tasksByCommand.values()].map((entry) => ({
                        id: entry.id,
                        threadId: parentThreadId,
                        runId: parentRunId,
                        parentNodeId,
                        origin: "app_owned" as const,
                        childThreadId: entry.childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: entry.prompt,
                        status: isSettled ? ("completed" as const) : ("running" as const),
                        result: isSettled ? "Completed cleanly." : null,
                        completionDelivery: isSettled
                          ? { state: "acknowledged" as const }
                          : undefined,
                      }));
                      return makeParentProjection(subagents, workspaceRoot);
                    }
                    const matching = [...tasksByCommand.values()].find(
                      (entry) => entry.childThreadId === threadId,
                    );
                    return {
                      thread: {
                        id: threadId,
                        projectId,
                        title: "Child",
                        worktreePath: workspaceRoot,
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent",
                        },
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      },
                      runs:
                        matching === undefined
                          ? []
                          : [
                              {
                                id: childRunId,
                                ordinal: 1,
                                delegatedTaskId: matching.id,
                                status: isSettled ? "completed" : "running",
                                providerInstanceId: codexInstanceId,
                                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                                requestedAt: DateTime.makeUnsafe(100),
                                startedAt: DateTime.makeUnsafe(100),
                                completedAt: isSettled ? DateTime.makeUnsafe(200) : null,
                              },
                            ],
                      contextTransfers: [],
                      messages: [],
                      subagents: [],
                      providerThreads: [],
                      providerTurns: [],
                      nodes: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type !== "delegated_task.request") {
                    return { sequence: 2, storedEvents: [] } as never;
                  }
                  const existing = (yield* Ref.get(tasksByCommandRef)).get(command.commandId);
                  if (existing !== undefined) {
                    return {
                      sequence: 1,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id: existing.id,
                              threadId: parentThreadId,
                              origin: "app_owned",
                              childThreadId: existing.childThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: existing.prompt,
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  yield* Ref.update(dispatchCountRef, (n) => n + 1);
                  if (yield* Ref.get(failDispatchRef)) {
                    return yield* new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("Simulated uncommitted dispatch failure"),
                    });
                  }
                  const id = IdAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
                  const derivedChildId = IdAllocator.derive.delegatedTaskThread({
                    commandId: command.commandId,
                  });
                  yield* Ref.update(tasksByCommandRef, (map) => {
                    const next = new Map(map);
                    next.set(command.commandId, {
                      id,
                      childThreadId: derivedChildId,
                      prompt: command.task,
                    });
                    return next;
                  });
                  yield* Ref.update(receiptsRef, (set) => new Set([...set, command.commandId]));
                  return {
                    sequence: 1,
                    storedEvents: [
                      {
                        event: {
                          type: "subagent.updated",
                          payload: {
                            id,
                            threadId: parentThreadId,
                            origin: "app_owned",
                            childThreadId: derivedChildId,
                            providerInstanceId: codexInstanceId,
                            driver: "codex",
                            model: "gpt-5.4",
                            prompt: command.task,
                            status: "running",
                            result: null,
                          },
                        },
                      },
                    ],
                  } as never;
                }),
            });

          const sharedBaseDeps = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            makeThreadManagementLayer(),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Round1 F1",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          // Part A: Without ServerConfig, team lifecycle parameters fail closed with invalid_request.
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const rejectedChecklist = yield* service
              .delegateTask(scope, {
                task: "No store checklist",
                checklistItemId: "item-no-store",
              })
              .pipe(Effect.flip);
            assert.equal(rejectedChecklist.code, "invalid_request");

            const rejectedScratchpad = yield* service
              .delegateTask(scope, {
                task: "No store scratchpad",
                recordToScratchpad: { heading: "Summary" },
              })
              .pipe(Effect.flip);
            assert.equal(rejectedScratchpad.code, "invalid_request");
            assert.equal(yield* Ref.get(dispatchCountRef), 0);
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(sharedBaseDeps))),
          );

          // Part B: Fault-injected pre-dispatch, uncommitted dispatch, and post-dispatch retry recovery.
          const failWritePredicateRef = yield* Ref.make<
            ((targetPath: string, content: string) => boolean) | null
          >(null);
          const faultFs: FileSystem.FileSystem = {
            ...baseFs,
            writeFileString: (targetPath, content, options) =>
              Effect.gen(function* () {
                const predicate = yield* Ref.get(failWritePredicateRef);
                if (predicate !== null && predicate(targetPath, content)) {
                  yield* Ref.set(failWritePredicateRef, null);
                  return yield* baseFs
                    .readFileString(path.join(workspaceRoot, "__simulated_write_fault__"))
                    .pipe(Effect.asVoid);
                }
                return yield* baseFs.writeFileString(targetPath, content, options);
              }),
          };

          const fullDeps = Layer.mergeAll(sharedBaseDeps, configLayer);
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-crash", text: "Crash recovery task", status: "pending" }],
            });

            // (1) Fail checklist.md claim write before dispatch.
            yield* Ref.set(failWritePredicateRef, (targetPath) =>
              targetPath.includes(".checklist.md."),
            );
            const claimWriteErr = yield* service
              .delegateTask(scope, {
                role: "implementation",
                checklistItemId: "item-crash",
                recordToScratchpad: { heading: "Crash report", author: "Coder" },
                task: "Attempt 1",
                mode: "async",
                clientRequestId: "req-f1-claim-fail",
              })
              .pipe(Effect.provideService(FileSystem.FileSystem, faultFs), Effect.flip);
            assert.isDefined(claimWriteErr.code);
            assert.equal(yield* Ref.get(dispatchCountRef), 0);
            assert.equal((yield* readTeamChecklist(scratchpadScope)).items[0]?.status, "pending");

            // (2) Fail delegated-tasks.json intent write -> checklist claim rolled back.
            yield* Ref.set(
              failWritePredicateRef,
              (targetPath, content) =>
                targetPath.includes(".delegated-tasks.json.") && content.includes('"intent"'),
            );
            const intentWriteErr = yield* service
              .delegateTask(scope, {
                role: "implementation",
                checklistItemId: "item-crash",
                recordToScratchpad: { heading: "Crash report", author: "Coder" },
                task: "Attempt 2",
                mode: "async",
                clientRequestId: "req-f1-intent-fail",
              })
              .pipe(Effect.provideService(FileSystem.FileSystem, faultFs), Effect.flip);
            assert.isDefined(intentWriteErr.code);
            assert.equal(yield* Ref.get(dispatchCountRef), 0);
            const afterIntentFail = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(afterIntentFail?.status, "pending");
            assert.isUndefined(afterIntentFail?.claim);

            // (3) Uncommitted dispatch failure (hasReceipt === false) -> rolls back claim + intent.
            yield* Ref.set(failDispatchRef, true);
            const uncommittedErr = yield* service
              .delegateTask(scope, {
                role: "implementation",
                checklistItemId: "item-crash",
                recordToScratchpad: { heading: "Crash report", author: "Coder" },
                task: "Attempt 3",
                mode: "async",
                clientRequestId: "req-f1-dispatch-fail",
              })
              .pipe(Effect.flip);
            assert.equal(uncommittedErr.code, "orchestration_error");
            assert.equal(yield* Ref.get(dispatchCountRef), 1);
            yield* Ref.set(failDispatchRef, false);
            const afterDispatchFail = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(afterDispatchFail?.status, "pending");
            assert.isUndefined(afterDispatchFail?.claim);

            // (4) Fail post-dispatch "bound" write -> receipt committed, intent persisted, retry repairs to "bound".
            yield* Ref.set(
              failWritePredicateRef,
              (targetPath, content) =>
                targetPath.includes(".delegated-tasks.json.") && content.includes('"bound"'),
            );
            const boundWriteErr = yield* service
              .delegateTask(scope, {
                role: "implementation",
                checklistItemId: "item-crash",
                recordToScratchpad: { heading: "Crash report", author: "Coder" },
                task: "Attempt 4",
                mode: "async",
                clientRequestId: "req-f1-bound-retry",
              })
              .pipe(Effect.provideService(FileSystem.FileSystem, faultFs), Effect.flip);
            assert.isDefined(boundWriteErr.code);
            assert.equal(yield* Ref.get(dispatchCountRef), 2);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items[0]?.status,
              "in_progress",
            );

            const retried = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-crash",
              recordToScratchpad: { heading: "Crash report", author: "Coder" },
              task: "Attempt 4",
              mode: "async",
              clientRequestId: "req-f1-bound-retry",
            });
            assert.equal(retried.status, "running");
            assert.equal(yield* Ref.get(dispatchCountRef), 2);
            const repairedCtx = yield* readTeamDelegatedTaskContext(
              scratchpadScope,
              retried.taskId,
            );
            assert.equal(repairedCtx?.registrationState, "bound");

            // (5) Coder settles with no review yet -> stays in_progress (claim cleared); manually completed item stays completed on replay.
            yield* Ref.set(settledRef, true);
            const settled = yield* service.taskStatus(scope, retried.taskId);
            assert.equal(settled.status, "completed");
            const settledCrashItem = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(settledCrashItem?.status, "in_progress");
            assert.isUndefined(settledCrashItem?.claim);

            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update_item",
              id: "item-crash",
              status: "completed",
            });
            const retriedAfterSettle = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-crash",
              recordToScratchpad: { heading: "Crash report", author: "Coder" },
              task: "Attempt 4",
              mode: "async",
              clientRequestId: "req-f1-bound-retry",
            });
            assert.equal(retriedAfterSettle.status, "completed");
            assert.equal((yield* readTeamChecklist(scratchpadScope)).items[0]?.status, "completed");
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(fullDeps))));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "deduplicates crash-retried scratchpad settlement, preserves outer whitespace with truncation notice, and retains unsettled registrations past 200 entries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-round1-f2-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-round1-f2-state-" }),
            ),
          );

          interface MockSubagentEntry {
            readonly id: NodeId;
            readonly childThreadId: ThreadId;
            readonly prompt: string;
            readonly settled: boolean;
            readonly summary: string;
          }
          const tasksRef = yield* Ref.make<ReadonlyMap<NodeId, MockSubagentEntry>>(new Map());
          const failWritePredicateRef = yield* Ref.make<
            ((targetPath: string, content: string) => boolean) | null
          >(null);
          const faultFs: FileSystem.FileSystem = {
            ...baseFs,
            writeFileString: (targetPath, content, options) =>
              Effect.gen(function* () {
                const predicate = yield* Ref.get(failWritePredicateRef);
                if (predicate !== null && predicate(targetPath, content)) {
                  yield* Ref.set(failWritePredicateRef, null);
                  return yield* baseFs
                    .readFileString(path.join(workspaceRoot, "__simulated_f2_write_fault__"))
                    .pipe(Effect.asVoid);
                }
                return yield* baseFs.writeFileString(targetPath, content, options);
              }),
          };

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              cancelDelegatedTask: () => Effect.void,
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id),
                  projectId,
                  worktreePath: workspaceRoot,
                  ...(id === parentThreadId
                    ? {}
                    : {
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent" as const,
                        },
                      }),
                }),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((tasks) => {
                    if (threadId === parentThreadId) {
                      const subagents = [...tasks.values()].map((entry) => ({
                        id: entry.id,
                        threadId: parentThreadId,
                        runId: parentRunId,
                        parentNodeId,
                        origin: "app_owned" as const,
                        childThreadId: entry.childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: entry.prompt,
                        status: entry.settled ? ("completed" as const) : ("running" as const),
                        result: entry.settled ? entry.summary : null,
                        completionDelivery: entry.settled
                          ? { state: "acknowledged" as const }
                          : undefined,
                      }));
                      return makeParentProjection(subagents, workspaceRoot);
                    }
                    const matching = [...tasks.values()].find(
                      (entry) => entry.childThreadId === threadId,
                    );
                    return {
                      thread: {
                        id: threadId,
                        projectId,
                        title: "Child",
                        worktreePath: workspaceRoot,
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent",
                        },
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      },
                      runs:
                        matching === undefined
                          ? []
                          : [
                              {
                                id: RunId.make(`run:${matching.id}`),
                                ordinal: 1,
                                delegatedTaskId: matching.id,
                                status: matching.settled ? "completed" : "running",
                                providerInstanceId: codexInstanceId,
                                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                                requestedAt: DateTime.makeUnsafe(100),
                                startedAt: DateTime.makeUnsafe(100),
                                completedAt: matching.settled ? DateTime.makeUnsafe(200) : null,
                              },
                            ],
                      contextTransfers: [],
                      messages: [],
                      subagents: [],
                      providerThreads: [],
                      providerTurns: [],
                      nodes: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type !== "delegated_task.request") {
                    return { sequence: 2, storedEvents: [] } as never;
                  }
                  const id = IdAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
                  const derivedChildId = IdAllocator.derive.delegatedTaskThread({
                    commandId: command.commandId,
                  });
                  yield* Ref.update(tasksRef, (map) => {
                    const next = new Map(map);
                    next.set(id, {
                      id,
                      childThreadId: derivedChildId,
                      prompt: command.task,
                      settled: false,
                      summary: "",
                    });
                    return next;
                  });
                  return {
                    sequence: 1,
                    storedEvents: [
                      {
                        event: {
                          type: "subagent.updated",
                          payload: {
                            id,
                            threadId: parentThreadId,
                            origin: "app_owned",
                            childThreadId: derivedChildId,
                            providerInstanceId: codexInstanceId,
                            driver: "codex",
                            model: "gpt-5.4",
                            prompt: command.task,
                            status: "running",
                            result: null,
                          },
                        },
                      },
                    ],
                  } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Round1 F2",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          const markSettled = (taskId: NodeId, summary: string) =>
            Ref.update(tasksRef, (map) => {
              const current = map.get(taskId);
              if (current === undefined) return map;
              const next = new Map(map);
              next.set(taskId, { ...current, settled: true, summary });
              return next;
            });

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                { id: "item-crash-pad", text: "Scratchpad dedup", status: "pending" },
                { id: "item-slow", text: "Slow unsettled worker", status: "pending" },
              ],
            });

            // Part A + C: Start slow worker first, then crash-retried scratchpad worker.
            const slowTask = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-slow",
              recordToScratchpad: { heading: "Slow worker report", author: "Coder" },
              task: "Long-running work",
              mode: "async",
              clientRequestId: "req-f2-slow",
            });

            const padTask = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-crash-pad",
              recordToScratchpad: { heading: "Pad report", author: "Coder" },
              task: "Whitespace + crash dedup work",
              mode: "async",
              clientRequestId: "req-f2-pad",
            });
            const verbatimSummary = "  indented leading line\nmiddle body\ntrailing spaces   ";
            yield* markSettled(padTask.taskId, verbatimSummary);

            // Fail delegated-tasks.json write right after scratchpad.md append succeeds.
            yield* Ref.set(
              failWritePredicateRef,
              (targetPath, content) =>
                targetPath.includes(".delegated-tasks.json.") &&
                content.includes('"scratchpadRecordedKey"'),
            );
            const firstSettleErr = yield* service
              .taskStatus(scope, padTask.taskId)
              .pipe(Effect.provideService(FileSystem.FileSystem, faultFs), Effect.flip);
            assert.isDefined(firstSettleErr.code);

            // Retry taskStatus twice -> idempotencyKey prevents duplicate scratchpad notes and preserves outer whitespace.
            const replayed = yield* service.taskStatus(scope, padTask.taskId);
            assert.equal(replayed.status, "completed");
            yield* service.taskStatus(scope, padTask.taskId);

            const pageAfterPad = yield* readTeamScratchpad(parentThreadId);
            const padEntries = pageAfterPad.entries.filter(
              (entry) => entry.heading === "Pad report",
            );
            assert.equal(padEntries.length, 1);
            assert.isTrue(padEntries[0]?.text.endsWith(`\n${verbatimSummary}`));

            // Part B: >64 KiB scratchpad summary records explicit truncation notice.
            const hugeTask = yield* service.delegateTask(scope, {
              role: "implementation",
              recordToScratchpad: { heading: "Huge report", author: "Coder" },
              task: "Large output work",
              mode: "async",
              clientRequestId: "req-f2-huge",
            });
            yield* markSettled(hugeTask.taskId, "z".repeat(66_000));
            yield* service.taskStatus(scope, hugeTask.taskId);
            const hugeNotes = (yield* readTeamScratchpadNotes(scratchpadScope)).notes;
            assert.include(hugeNotes, "[... truncated from 66000 to 65536 UTF-8 bytes ...]");

            // Part C: Record 205 settled entries in delegated-tasks.json (> MAX_TEAM_DELEGATED_TASKS = 200)
            // while slowTask is still unsettled, then verify slowTask still settles cleanly.
            for (let i = 0; i < 205; i += 1) {
              const fillerId = NodeId.make(`node:filler-${i}`);
              yield* recordTeamDelegatedTaskContext(scratchpadScope, {
                taskId: fillerId,
                childThreadId: null,
                registrationState: "bound",
                checklistItemId: `done-${i}`,
                baseSha: null,
                checklistSettledKey: `${fillerId}:settled`,
                scratchpadRecordedKey: `${fillerId}:settled`,
              });
            }
            assert.isDefined(yield* readTeamDelegatedTaskContext(scratchpadScope, slowTask.taskId));
            yield* markSettled(slowTask.taskId, "Slow task finished after 205 settled siblings.");
            const slowSettled = yield* service.taskStatus(scope, slowTask.taskId);
            assert.equal(slowSettled.status, "completed");
            const checklistAfterSlow = yield* readTeamChecklist(scratchpadScope);
            const slowItemAfter = checklistAfterSlow.items.find((item) => item.id === "item-slow");
            assert.equal(slowItemAfter?.status, "in_progress");
            assert.isUndefined(slowItemAfter?.claim);
            assert.include(
              (yield* readTeamScratchpadNotes(scratchpadScope)).notes,
              "Slow task finished after 205 settled siblings.",
            );
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces checklist claim ownership across status validation, redundant child updates, recreation, and replacement delegates",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-round1-f3-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-round1-f3-state-" }),
            ),
          );

          interface MockClaimTask {
            readonly id: NodeId;
            readonly childThreadId: ThreadId;
            readonly prompt: string;
            readonly status: "running" | "completed" | "failed";
            readonly summary: string | null;
          }
          const tasksRef = yield* Ref.make<ReadonlyMap<NodeId, MockClaimTask>>(new Map());

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              cancelDelegatedTask: () => Effect.void,
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id),
                  projectId,
                  worktreePath: workspaceRoot,
                  ...(id === parentThreadId
                    ? {}
                    : {
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent" as const,
                        },
                      }),
                }),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((tasks) => {
                    if (threadId === parentThreadId) {
                      const subagents = [...tasks.values()].map((entry) => ({
                        id: entry.id,
                        threadId: parentThreadId,
                        runId: parentRunId,
                        parentNodeId,
                        origin: "app_owned" as const,
                        childThreadId: entry.childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: entry.prompt,
                        status: entry.status,
                        result: entry.summary,
                        completionDelivery:
                          entry.status === "running"
                            ? undefined
                            : { state: "acknowledged" as const },
                      }));
                      return makeParentProjection(subagents, workspaceRoot);
                    }
                    const matching = [...tasks.values()].find(
                      (entry) => entry.childThreadId === threadId,
                    );
                    return {
                      thread: {
                        id: threadId,
                        projectId,
                        title: "Child",
                        worktreePath: workspaceRoot,
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent",
                        },
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      },
                      runs:
                        matching === undefined
                          ? []
                          : [
                              {
                                id: RunId.make(`run:${matching.id}`),
                                ordinal: 1,
                                delegatedTaskId: matching.id,
                                status: matching.status,
                                providerInstanceId: codexInstanceId,
                                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                                requestedAt: DateTime.makeUnsafe(100),
                                startedAt: DateTime.makeUnsafe(100),
                                completedAt:
                                  matching.status === "running" ? null : DateTime.makeUnsafe(200),
                              },
                            ],
                      contextTransfers: [],
                      messages: [],
                      subagents: [],
                      providerThreads: [],
                      providerTurns: [],
                      nodes: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type !== "delegated_task.request") {
                    return { sequence: 2, storedEvents: [] } as never;
                  }
                  const id = IdAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
                  const derivedChildId = IdAllocator.derive.delegatedTaskThread({
                    commandId: command.commandId,
                  });
                  yield* Ref.update(tasksRef, (map) => {
                    const next = new Map(map);
                    next.set(id, {
                      id,
                      childThreadId: derivedChildId,
                      prompt: command.task,
                      status: "running",
                      summary: null,
                    });
                    return next;
                  });
                  return {
                    sequence: 1,
                    storedEvents: [
                      {
                        event: {
                          type: "subagent.updated",
                          payload: {
                            id,
                            threadId: parentThreadId,
                            origin: "app_owned",
                            childThreadId: derivedChildId,
                            providerInstanceId: codexInstanceId,
                            driver: "codex",
                            model: "gpt-5.4",
                            prompt: command.task,
                            status: "running",
                            result: null,
                          },
                        },
                      },
                    ],
                  } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Round1 F3",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          const finishTask = (taskId: NodeId, status: "completed" | "failed", summary: string) =>
            Ref.update(tasksRef, (map) => {
              const current = map.get(taskId);
              if (current === undefined) return map;
              const next = new Map(map);
              next.set(taskId, { ...current, status, summary });
              return next;
            });

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                { id: "item-done", text: "Already done", status: "completed" },
                { id: "item-busy", text: "Already busy", status: "in_progress" },
                { id: "item-child-touch", text: "Child touches in_progress", status: "pending" },
                { id: "item-recreate", text: "Deleted and recreated", status: "pending" },
                { id: "item-replace", text: "Overlapping replacement", status: "pending" },
              ],
            });

            // Reject already-completed and already-in_progress checklist items.
            const errDone = yield* service
              .delegateTask(scope, { task: "Done", checklistItemId: "item-done" })
              .pipe(Effect.flip);
            assert.equal(errDone.code, "invalid_request");
            assert.include(errDone.message, "already completed");

            const errBusy = yield* service
              .delegateTask(scope, { task: "Busy", checklistItemId: "item-busy" })
              .pipe(Effect.flip);
            assert.equal(errBusy.code, "invalid_request");
            assert.include(errBusy.message, "already in progress");

            // Redundant child update_item(status: "in_progress") preserves claim so settlement completes.
            const childTouchTask = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-child-touch",
              task: "Child touch test",
              mode: "async",
              clientRequestId: "req-f3-child-touch",
            });
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update_item",
              id: "item-child-touch",
              status: "in_progress",
            });
            yield* finishTask(childTouchTask.taskId, "completed", "Done after redundant touch.");
            yield* service.taskStatus(scope, childTouchTask.taskId);
            const touchedItem = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-child-touch",
            );
            assert.equal(touchedItem?.status, "in_progress");
            assert.isUndefined(touchedItem?.claim);

            // Same-ID remove_item + add recreation is NOT overwritten by stale delegate settlement.
            const recreateTask = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-recreate",
              task: "Stale recreate delegate",
              mode: "async",
              clientRequestId: "req-f3-recreate",
            });
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "remove_item",
              id: "item-recreate",
            });
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "add",
              items: [{ id: "item-recreate", text: "Recreated fresh", status: "in_progress" }],
            });
            yield* finishTask(recreateTask.taskId, "completed", "Stale recreate finished.");
            yield* service.taskStatus(scope, recreateTask.taskId);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (item) => item.id === "item-recreate",
              )?.status,
              "in_progress",
            );

            // Manual reset to pending + replacement Delegate B is NOT overwritten when stale Delegate A finishes.
            const delegateA = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-replace",
              task: "Delegate A",
              mode: "async",
              clientRequestId: "req-f3-replace-a",
            });
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update_item",
              id: "item-replace",
              status: "pending",
            });
            const delegateB = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-replace",
              task: "Delegate B",
              mode: "async",
              clientRequestId: "req-f3-replace-b",
            });

            // Stale Delegate A fails -> must NOT reset Delegate B's in_progress claim to pending!
            yield* finishTask(delegateA.taskId, "failed", "Delegate A timed out.");
            yield* service.taskStatus(scope, delegateA.taskId);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (item) => item.id === "item-replace",
              )?.status,
              "in_progress",
            );

            // Replacement Delegate B completes -> settles item-replace to in_progress (claim released, review pending)!
            yield* finishTask(delegateB.taskId, "completed", "Delegate B succeeded.");
            yield* service.taskStatus(scope, delegateB.taskId);
            const replacedItemAfterB = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-replace",
            );
            assert.equal(replacedItemAfterB?.status, "in_progress");
            assert.isUndefined(replacedItemAfterB?.claim);
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "injects configured role briefs across delegated roles and truncates single-line sibling handoffs with an explicit notice",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-round1-f46-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-round1-f46-state-" }),
            ),
          );

          const customReviewerBrief =
            "Custom Reviewer Brief: verify edge cases, crash safety, and test assertions.";
          const customRoles = DEFAULT_AGENT_ROLES.map((role) =>
            role.id === "reviewer" ? { ...role, prompt: customReviewerBrief } : role,
          );
          const singleLineSiblingId = NodeId.make("node:single-line-handoff");
          const singleLineSiblingResult = "x".repeat(16_385);
          const dispatchedPromptsRef = yield* Ref.make<ReadonlyArray<string>>([]);
          const dispatchedSubagentsRef = yield* Ref.make<ReadonlyArray<unknown>>([]);

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              cancelDelegatedTask: () => Effect.void,
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id),
                  projectId,
                  worktreePath: workspaceRoot,
                }),
              getThreadRecords: (threadId) =>
                Ref.get(dispatchedSubagentsRef).pipe(
                  Effect.map((dispatchedSubagents) =>
                    threadId === parentThreadId
                      ? makeParentProjection(
                          [
                            {
                              id: singleLineSiblingId,
                              threadId: parentThreadId,
                              origin: "app_owned" as const,
                              childThreadId: siblingThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: taskPrompt({ role: "implementation", task: "Produce blob" }),
                              status: "completed" as const,
                              result: singleLineSiblingResult,
                              completionDelivery: { state: "acknowledged" as const },
                            },
                            ...dispatchedSubagents,
                          ],
                          workspaceRoot,
                        )
                      : ({
                          thread: {
                            id: threadId,
                            projectId,
                            title: "Sibling Blob",
                            worktreePath: workspaceRoot,
                            lineage: {
                              rootThreadId: parentThreadId,
                              parentThreadId,
                              relationshipToParent: "subagent",
                            },
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                            runtimeMode: "full-access",
                            interactionMode: "default",
                          },
                          runs:
                            threadId === siblingThreadId
                              ? [
                                  {
                                    id: childRunId,
                                    ordinal: 1,
                                    delegatedTaskId: singleLineSiblingId,
                                    status: "completed",
                                    providerInstanceId: codexInstanceId,
                                    modelSelection: {
                                      instanceId: codexInstanceId,
                                      model: "gpt-5.4",
                                    },
                                    requestedAt: DateTime.makeUnsafe(10),
                                    startedAt: DateTime.makeUnsafe(10),
                                    completedAt: DateTime.makeUnsafe(20),
                                  },
                                ]
                              : [],
                          contextTransfers: [],
                          messages: [],
                          subagents: [],
                          providerThreads: [],
                          providerTurns: [],
                          nodes: [],
                          runtimeRequests: [],
                          turnItems: [],
                        } as unknown as OrchestrationV2ThreadProjection),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type !== "delegated_task.request") {
                    return { sequence: 2, storedEvents: [] } as never;
                  }
                  yield* Ref.update(dispatchedPromptsRef, (list) => [...list, command.task]);
                  const id = IdAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
                  const derivedChildId = IdAllocator.derive.delegatedTaskThread({
                    commandId: command.commandId,
                  });
                  const createdSubagent = {
                    id,
                    threadId: parentThreadId,
                    runId: parentRunId,
                    parentNodeId,
                    origin: "app_owned" as const,
                    childThreadId: derivedChildId,
                    providerInstanceId: codexInstanceId,
                    driver: "codex",
                    model: "gpt-5.4",
                    prompt: command.task,
                    status: "running" as const,
                    result: null,
                  };
                  yield* Ref.update(dispatchedSubagentsRef, (list) => [...list, createdSubagent]);
                  return {
                    sequence: 1,
                    storedEvents: [
                      {
                        event: {
                          type: "subagent.updated",
                          payload: createdSubagent,
                        },
                      },
                    ],
                  } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoles: customRoles,
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
                reviewer: { instanceId: codexInstanceId, model: "gpt-5.4" },
                designer: { instanceId: codexInstanceId, model: "gpt-5.4" },
                planner: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Round1 F46",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              role: "review",
              handoffTaskIds: [singleLineSiblingId],
              task: "Review the sibling diff.",
              mode: "async",
              clientRequestId: "req-f46-review",
            });
            yield* service.delegateTask(scope, {
              role: "implementation",
              handoffTaskIds: [singleLineSiblingId],
              task: "Implement the fix.",
              mode: "async",
              clientRequestId: "req-f46-coder",
            });
            yield* service.delegateTask(scope, {
              role: "design",
              task: "Design the layout.",
              mode: "async",
              clientRequestId: "req-f46-designer",
            });
            yield* service.delegateTask(scope, {
              role: "planner",
              task: "Plan the rollout.",
              mode: "async",
              clientRequestId: "req-f46-planner",
            });

            const prompts = yield* Ref.get(dispatchedPromptsRef);
            assert.equal(prompts.length, 4);
            assert.include(prompts[0]!, customReviewerBrief);
            assert.notInclude(prompts[0]!, "xxxxxxxxxx");
            assert.notInclude(prompts[0]!, "ec_thread_read");
            assert.include(
              prompts[1]!,
              DEFAULT_AGENT_ROLES.find((role) => role.id === "coder")!.prompt!,
            );
            assert.include(prompts[1]!, "xxxxxxxxxx");
            assert.include(
              prompts[1]!,
              "[... handoff truncated from 16385 to 16384 UTF-8 bytes; call ec_thread_read for full output ...]",
            );
            assert.include(
              prompts[2]!,
              DEFAULT_AGENT_ROLES.find((role) => role.id === "designer")!.prompt!,
            );
            assert.include(
              prompts[3]!,
              DEFAULT_AGENT_ROLES.find((role) => role.id === "planner")!.prompt!,
            );
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  type DelegatedTaskRequestCommand = Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "delegated_task.request" }
  >;

  const makeResumeScope = (threadId: ThreadId, tag: string): McpInvocationScope => ({
    environmentId: EnvironmentId.make(`environment:mcp-resume-${tag}`),
    requestNamespace: `provider-session:mcp-resume-${tag}`,
    thread: {
      threadId,
      providerSessionId: `provider-session:mcp-resume-${tag}`,
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });

  it.effect.each(["failed", "interrupted", "cancelled"] as const)(
    "resumes %s app-owned task with bounded recovery_context, original baseSha, and inherited handoffs",
    (priorStatus) =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: `ec-resume-${priorStatus}-ws-`,
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), {
                prefix: `ec-resume-${priorStatus}-state-`,
              }),
            ),
          );
          const testProjectId = ProjectId.make(`project:resume-${priorStatus}`);
          const testParentThreadId = ThreadId.make(`thread:resume-parent-${priorStatus}`);
          const testParentRunId = RunId.make(`run:resume-parent-${priorStatus}`);
          const testParentNodeId = NodeId.make(`node:resume-parent-${priorStatus}`);
          const surveyTaskId = NodeId.make(`node:resume-survey-${priorStatus}`);
          const priorTaskId = NodeId.make(`node:resume-prior-${priorStatus}`);
          const priorChildThreadId = ThreadId.make(`thread:resume-prior-child-${priorStatus}`);
          const priorChildRunId = RunId.make(`run:resume-prior-child-${priorStatus}`);
          const resumedTaskId = NodeId.make(`node:resume-next-${priorStatus}`);
          const resumedChildThreadId = ThreadId.make(`thread:resume-next-child-${priorStatus}`);
          const resumedChildRunId = RunId.make(`run:resume-next-child-${priorStatus}`);
          const originalBaseSha = "1111111111111111111111111111111111111111";
          const midSha = "2222222222222222222222222222222222222222";
          const finalHeadSha = "3333333333333333333333333333333333333333";
          const resumeScope = makeResumeScope(testParentThreadId, priorStatus);

          yield* baseFs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
          yield* baseFs.writeFileString(
            path.join(workspaceRoot, "src", "parser.ts"),
            "export const parsed = true;\n",
          );

          const stageRef = yield* Ref.make<
            "prior_running" | "prior_terminal" | "resumed_running" | "resumed_completed"
          >("prior_running");
          const dispatchedCommandsRef = yield* Ref.make<Array<DelegatedTaskRequestCommand>>([]);
          const gitCallsRef = yield* Ref.make<
            Array<{ readonly cwd: string; readonly args: ReadonlyArray<string> }>
          >([]);
          const hugeGitLines = Array.from({ length: 120 }, (_, i) => `M  src/file-${i}.ts`).join(
            "\n",
          );
          const hugeDiffLines = Array.from(
            { length: 120 },
            (_, i) => `12\t4\tsrc/file-${i}.ts`,
          ).join("\n");
          const partialSummary =
            priorStatus === "failed"
              ? `Partial parser work before error: ${"x".repeat(5_000)} END_OF_FAILED_REPORT`
              : "Partially implemented parser; stopped before tests.";
          const surveySummary = "Survey evidence: parser lives in src/parser.ts.";

          const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell => ({
            ...liveThreadShell(threadId),
            projectId: testProjectId,
            worktreePath: workspaceRoot,
            ...(threadId === priorChildThreadId || threadId === resumedChildThreadId
              ? {
                  lineage: {
                    rootThreadId: testParentThreadId,
                    parentThreadId: testParentThreadId,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });

          const subagentsForStage = (
            stage: "prior_running" | "prior_terminal" | "resumed_running" | "resumed_completed",
            commands: ReadonlyArray<DelegatedTaskRequestCommand>,
          ) => {
            const items: Array<Record<string, unknown>> = [
              {
                id: surveyTaskId,
                threadId: testParentThreadId,
                origin: "app_owned",
                childThreadId: ThreadId.make(`thread:resume-survey-child-${priorStatus}`),
                providerInstanceId: codexInstanceId,
                driver: "codex",
                model: "gpt-5.4",
                prompt: "Survey workspace",
                status: "completed",
                result: surveySummary,
              },
            ];
            if (commands.length >= 1) {
              items.push({
                id: priorTaskId,
                threadId: testParentThreadId,
                origin: "app_owned",
                childThreadId: priorChildThreadId,
                providerInstanceId: codexInstanceId,
                driver: "codex",
                model: "gpt-5.4",
                prompt: commands[0]!.task,
                status: stage === "prior_running" ? "running" : priorStatus,
                result: stage === "prior_running" ? null : partialSummary,
                ...(stage === "prior_running" ? {} : { completedAt: DateTime.makeUnsafe(200) }),
              });
            }
            if (commands.length >= 2) {
              items.push({
                id: resumedTaskId,
                threadId: testParentThreadId,
                origin: "app_owned",
                childThreadId: resumedChildThreadId,
                providerInstanceId: codexInstanceId,
                driver: "codex",
                model: "gpt-5.4",
                prompt: commands[1]!.task,
                resumedFromTaskId: commands[1]!.resumedFromTaskId,
                status: stage === "resumed_completed" ? "completed" : "running",
                result:
                  stage === "resumed_completed"
                    ? "Finished parser implementation and verified tests."
                    : null,
                ...(stage === "resumed_completed" ? { completedAt: DateTime.makeUnsafe(400) } : {}),
              });
            }
            return items;
          };

          const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)(
            {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  const stage = yield* Ref.get(stageRef);
                  const commands = yield* Ref.get(dispatchedCommandsRef);
                  if (threadId === testParentThreadId) {
                    return {
                      ...idleThreadProjection(makeShell(testParentThreadId)),
                      runs: [
                        {
                          id: testParentRunId,
                          ordinal: 1,
                          status: "running",
                          rootNodeId: testParentNodeId,
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      subagents: subagentsForStage(stage, commands),
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  if (threadId === priorChildThreadId) {
                    const isTerminal = stage !== "prior_running";
                    return {
                      ...idleThreadProjection(makeShell(priorChildThreadId)),
                      runs: [
                        {
                          id: priorChildRunId,
                          ordinal: 1,
                          status: isTerminal ? priorStatus : "running",
                          delegatedTaskId: priorTaskId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      messages: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  const isResumedDone = stage === "resumed_completed";
                  return {
                    ...idleThreadProjection(makeShell(resumedChildThreadId)),
                    runs: [
                      {
                        id: resumedChildRunId,
                        ordinal: 1,
                        status: isResumedDone ? "completed" : "running",
                        delegatedTaskId: resumedTaskId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                    messages: [],
                    turnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    const existing = yield* Ref.get(dispatchedCommandsRef);
                    const isFirst = existing.length === 0;
                    yield* Ref.update(dispatchedCommandsRef, (list) => [...list, command]);
                    const id = isFirst ? priorTaskId : resumedTaskId;
                    const resolvedChildThreadId = isFirst
                      ? priorChildThreadId
                      : resumedChildThreadId;
                    return {
                      sequence: existing.length + 1,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id,
                              threadId: testParentThreadId,
                              origin: "app_owned",
                              childThreadId: resolvedChildThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              ...(command.resumedFromTaskId === undefined
                                ? {}
                                : { resumedFromTaskId: command.resumedFromTaskId }),
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            },
          );

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            threadManagementLayer,
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: testProjectId,
                  title: "Resume Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Ref.get(stageRef).pipe(
                  Effect.map((stage) => ({
                    commitSha:
                      stage === "prior_running"
                        ? originalBaseSha
                        : stage === "resumed_completed"
                          ? finalHeadSha
                          : midSha,
                  })),
                ),
              execute: (input) =>
                Ref.update(gitCallsRef, (calls) => [
                  ...calls,
                  { cwd: input.cwd, args: input.args },
                ]).pipe(
                  Effect.as({
                    exitCode: 0,
                    stdout: input.args.includes("status")
                      ? priorStatus === "failed"
                        ? hugeGitLines
                        : "M  src/parser.ts\n"
                      : input.args.includes("--numstat")
                        ? priorStatus === "failed"
                          ? hugeDiffLines
                          : "14\t2\tsrc/parser.ts\n"
                        : "",
                    stderr: "",
                  } as never),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(testParentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-recover", text: "Build parser", status: "pending" }],
            });
            yield* mutateTeamScratchpad(scratchpadScope, {
              action: "append",
              author: "Coder",
              heading: "Parser progress",
              note:
                priorStatus === "failed"
                  ? `Scratchpad note: ${"z".repeat(6_000)}`
                  : "Tokenizer done; AST tests pending.",
            });

            const first = yield* service.delegateTask(resumeScope, {
              role: "implementation",
              checklistItemId: "item-recover",
              handoffTaskIds: [surveyTaskId],
              recordToScratchpad: { heading: "Recovery report", author: "Coder" },
              task: "Implement src/parser.ts.",
              mode: "async",
              clientRequestId: `req-prior-${priorStatus}`,
            });
            assert.equal(first.taskId, priorTaskId);
            assert.equal(first.baseSha, originalBaseSha);

            yield* Ref.set(stageRef, "prior_terminal");
            const priorTerminal = yield* service.taskStatus(resumeScope, priorTaskId);
            assert.equal(priorTerminal.status, priorStatus);
            const failedItem = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(failedItem?.status, "failed");
            assert.isDefined(failedItem?.failureReason);

            const resumed = yield* service.delegateTask(resumeScope, {
              role: "implementation",
              resumeFromTaskId: priorTaskId,
              task: "Finish parser and run tests.",
              mode: "async",
              clientRequestId: `req-resume-${priorStatus}`,
            });
            assert.equal(resumed.taskId, resumedTaskId);
            assert.equal(resumed.resumedFromTaskId, priorTaskId);
            assert.equal(resumed.baseSha, originalBaseSha);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items[0]?.status,
              "in_progress",
            );

            const commands = yield* Ref.get(dispatchedCommandsRef);
            assert.equal(commands.length, 2);
            const resumedCommand = commands[1]!;
            assert.equal(resumedCommand.resumedFromTaskId, priorTaskId);
            assert.include(resumedCommand.task, "<recovery_context");
            assert.include(resumedCommand.task, `sourceTaskId: ${priorTaskId}`);
            assert.include(resumedCommand.task, `sourceStatus: ${priorStatus}`);
            assert.include(resumedCommand.task, "checklistItemId: item-recover");
            assert.include(resumedCommand.task, `originalBaseSha: ${originalBaseSha}`);
            assert.include(resumedCommand.task, `handoffTaskIds: ${surveyTaskId}`);
            assert.include(resumedCommand.task, surveySummary);
            assert.include(resumedCommand.task, "### Latest ec_scratchpad tail");
            assert.include(
              resumedCommand.task,
              priorStatus === "failed" ? "END_OF_FAILED_REPORT" : "Parser progress",
            );
            assert.include(resumedCommand.task, "### Git status");
            assert.include(resumedCommand.task, `### Git diff --numstat (vs ${originalBaseSha})`);
            assert.include(resumedCommand.task, "### Prior partial summary / error");

            const recoveryMatch = resumedCommand.task.match(
              /<recovery_context chars="\d+">[\s\S]*?<\/recovery_context>/,
            );
            assert.isNotNull(recoveryMatch);
            assert.isAtMost(Buffer.byteLength(recoveryMatch![0], "utf8"), 16_384);

            const gitCalls = yield* Ref.get(gitCallsRef);
            const numstatCall = gitCalls.find(
              (call) => call.args.includes("--numstat") && call.args.includes(originalBaseSha),
            );
            assert.isDefined(numstatCall);
            assert.isUndefined(
              gitCalls.find(
                (call) => call.args.includes("--numstat") && call.args.includes(midSha),
              ),
            );

            yield* Ref.set(stageRef, "resumed_completed");
            const completed = yield* service.taskStatus(resumeScope, resumedTaskId);
            assert.equal(completed.status, "completed");
            assert.equal(completed.resumedFromTaskId, priorTaskId);
            assert.equal(completed.baseSha, originalBaseSha);
            assert.equal(completed.receipt?.baseSha, originalBaseSha);
            assert.equal(completed.receipt?.headSha, finalHeadSha);
            assert.equal(completed.receipt?.checklistItemId, "item-recover");
            const recoveredItem = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(recoveredItem?.status, "in_progress");
            assert.isUndefined(recoveredItem?.claim);
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses isolated worktree path and preserves original baseSha across chained resumes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-resume-worktree-ws-",
          });
          const isolatedWorktreePath = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-resume-worktree-iso-",
          });
          const path = yield* Path.Path;
          yield* baseFs.writeFileString(path.join(workspaceRoot, "AGENTS.md"), "# Parent Rules");
          yield* baseFs.writeFileString(
            path.join(isolatedWorktreePath, "AGENTS.md"),
            "# Isolated Worktree Rules\nStay inside the resumed checkout.\n",
          );
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-resume-worktree-state-" }),
            ),
          );
          const testProjectId = ProjectId.make("project:resume-worktree");
          const testParentThreadId = ThreadId.make("thread:resume-worktree-parent");
          const testParentRunId = RunId.make("run:resume-worktree-parent");
          const testParentNodeId = NodeId.make("node:resume-worktree-parent");
          const task1Id = NodeId.make("node:resume-wt-1");
          const task2Id = NodeId.make("node:resume-wt-2");
          const task3Id = NodeId.make("node:resume-wt-3");
          const child1Id = ThreadId.make("thread:resume-wt-child-1");
          const child2Id = ThreadId.make("thread:resume-wt-child-2");
          const child3Id = ThreadId.make("thread:resume-wt-child-3");
          const originalBaseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
          const midSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
          const isolatedBranch = "ec/isolated-worker";
          const resumeScope = makeResumeScope(testParentThreadId, "worktree");

          const commandsRef = yield* Ref.make<Array<DelegatedTaskRequestCommand>>([]);
          const gitCwdsRef = yield* Ref.make<Array<string>>([]);
          const task2FailedRef = yield* Ref.make(false);

          const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell => ({
            ...liveThreadShell(threadId),
            projectId: testProjectId,
            worktreePath: threadId === testParentThreadId ? workspaceRoot : literalSeedRoot,
            branch: threadId === testParentThreadId ? "main" : isolatedBranch,
            ...(threadId !== testParentThreadId
              ? {
                  lineage: {
                    rootThreadId: testParentThreadId,
                    parentThreadId: testParentThreadId,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });

          const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)(
            {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  const commands = yield* Ref.get(commandsRef);
                  const task2Failed = yield* Ref.get(task2FailedRef);
                  if (threadId === testParentThreadId) {
                    const subagents: Array<Record<string, unknown>> = [
                      {
                        id: task1Id,
                        threadId: testParentThreadId,
                        origin: "app_owned",
                        childThreadId: child1Id,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: "Initial isolated work",
                        status: "failed",
                        result: "Crashed in isolated worktree",
                        completedAt: DateTime.makeUnsafe(100),
                      },
                    ];
                    if (commands.length >= 1) {
                      subagents.push({
                        id: task2Id,
                        threadId: testParentThreadId,
                        origin: "app_owned",
                        childThreadId: child2Id,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: commands[0]!.task,
                        resumedFromTaskId: commands[0]!.resumedFromTaskId,
                        status: task2Failed ? "interrupted" : "running",
                        result: task2Failed ? "Interrupted on second attempt" : null,
                        ...(task2Failed ? { completedAt: DateTime.makeUnsafe(200) } : {}),
                      });
                    }
                    if (commands.length >= 2) {
                      subagents.push({
                        id: task3Id,
                        threadId: testParentThreadId,
                        origin: "app_owned",
                        childThreadId: child3Id,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: commands[1]!.task,
                        resumedFromTaskId: commands[1]!.resumedFromTaskId,
                        status: "running",
                        result: null,
                      });
                    }
                    return {
                      ...idleThreadProjection(makeShell(testParentThreadId)),
                      runs: [
                        {
                          id: testParentRunId,
                          ordinal: 1,
                          status: "running",
                          rootNodeId: testParentNodeId,
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      subagents,
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  const isChild1 = threadId === child1Id;
                  const isChild2 = threadId === child2Id;
                  return {
                    ...idleThreadProjection(makeShell(threadId)),
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        ordinal: 1,
                        status: isChild1
                          ? "failed"
                          : isChild2 && task2Failed
                            ? "interrupted"
                            : "running",
                        delegatedTaskId: isChild1 ? task1Id : isChild2 ? task2Id : task3Id,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    const existing = yield* Ref.get(commandsRef);
                    yield* Ref.update(commandsRef, (list) => [...list, command]);
                    const isFirstResume = existing.length === 0;
                    const id = isFirstResume ? task2Id : task3Id;
                    const resolvedChildThreadId = isFirstResume ? child2Id : child3Id;
                    return {
                      sequence: existing.length + 1,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id,
                              threadId: testParentThreadId,
                              origin: "app_owned",
                              childThreadId: resolvedChildThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              ...(command.resumedFromTaskId === undefined
                                ? {}
                                : { resumedFromTaskId: command.resumedFromTaskId }),
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            },
          );

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            threadManagementLayer,
            ServerSettings.layerTest({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: testProjectId,
                  title: "Worktree Resume Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () => Effect.succeed({ commitSha: midSha }),
              execute: (input) =>
                Ref.update(gitCwdsRef, (cwds) => [...cwds, input.cwd]).pipe(
                  Effect.as({
                    exitCode: 0,
                    stdout: input.args.includes("--numstat")
                      ? "5\t1\tsrc/wt.ts\n"
                      : "M  src/wt.ts\n",
                    stderr: "",
                  } as never),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(testParentThreadId);
            yield* recordTeamDelegatedTaskContext(scratchpadScope, {
              taskId: task1Id,
              childThreadId: child1Id,
              registrationState: "bound",
              baseSha: originalBaseSha,
              root: literalSeedRoot.trim(),
            });

            const resume1 = yield* service.delegateTask(resumeScope, {
              resumeFromTaskId: task1Id,
              isolation: "worktree",
              task: "Continue isolated worktree attempt 2.",
              mode: "async",
              clientRequestId: "wt-resume-1",
            });
            assert.equal(resume1.taskId, task2Id);
            assert.equal(resume1.baseSha, originalBaseSha);
            assert.equal(resume1.resumedFromTaskId, task1Id);

            yield* Ref.set(task2FailedRef, true);
            const resume2 = yield* service.delegateTask(resumeScope, {
              resumeFromTaskId: task2Id,
              task: `Continue isolated worktree attempt 3 (do not switch to ${workspaceRoot}).`,
              mode: "async",
              clientRequestId: "wt-resume-2",
            });
            assert.equal(resume2.taskId, task3Id);
            assert.equal(resume2.baseSha, originalBaseSha);
            assert.equal(resume2.resumedFromTaskId, task2Id);

            const commands = yield* Ref.get(commandsRef);
            assert.equal(commands.length, 2);
            for (const cmd of commands) {
              assert.deepEqual(cmd.workspaceStrategy, {
                type: "existing_worktree",
                worktreePath: literalSeedRoot.trim(),
                branch: isolatedBranch,
              });
              assert.include(cmd.task, `<preinjected_workspace_context root="${literalSeedRoot}">`);
              assert.include(cmd.task, "# Isolated Worktree Rules");
              assert.notInclude(cmd.task, "# Parent Rules");
              assert.include(cmd.task, "- worktreeReused: true");
              assert.include(cmd.task, `- originalBaseSha: ${originalBaseSha}`);
            }
            const cwds = yield* Ref.get(gitCwdsRef);
            assert.isTrue(cwds.length >= 2);
            assert.isTrue(cwds.every((cwd) => cwd === literalSeedRoot.trim()));
          }).pipe(
            Effect.provide(
              Layer.merge(
                OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies)),
                seedFilesystem(baseFs, isolatedWorktreePath, workspaceRoot),
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects invalid, active, completed, remote, conflicting-checklist, and concurrent duplicate resumes while allowing idempotent retries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-resume-reject-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-resume-reject-state-" }),
            ),
          );
          const testProjectId = ProjectId.make("project:resume-reject");
          const testParentThreadId = ThreadId.make("thread:resume-reject-parent");
          const testParentRunId = RunId.make("run:resume-reject-parent");
          const testParentNodeId = NodeId.make("node:resume-reject-parent");
          const activeTaskId = NodeId.make("node:resume-active");
          const completedTaskId = NodeId.make("node:resume-completed");
          const remoteTaskId = NodeId.make("node:resume-remote");
          const failedTaskId = NodeId.make("node:resume-failed");
          const activeChildId = ThreadId.make("thread:resume-active-child");
          const completedChildId = ThreadId.make("thread:resume-completed-child");
          const failedChildId = ThreadId.make("thread:resume-failed-child");
          const resumeScope = makeResumeScope(testParentThreadId, "reject");

          const dispatchEntered = yield* Deferred.make<void>();
          const allowDispatchFinish = yield* Deferred.make<void>();
          const receiptsRef = yield* Ref.make(
            new Map<string, { taskId: NodeId; childThreadId: ThreadId }>(),
          );
          const dispatchCountRef = yield* Ref.make(0);

          const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell => ({
            ...liveThreadShell(threadId),
            projectId: testProjectId,
            worktreePath: workspaceRoot,
            ...(threadId !== testParentThreadId
              ? {
                  lineage: {
                    rootThreadId: testParentThreadId,
                    parentThreadId: testParentThreadId,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });

          const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)(
            {
              hasReceipt: (commandId) =>
                Ref.get(receiptsRef).pipe(Effect.map((map) => map.has(commandId))),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  const receipts = yield* Ref.get(receiptsRef);
                  if (threadId === testParentThreadId) {
                    const resumedSubagents = [...receipts.values()].map(
                      ({ taskId, childThreadId: resumedChildId }) => ({
                        id: taskId,
                        threadId: testParentThreadId,
                        origin: "app_owned",
                        childThreadId: resumedChildId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: "Resumed task",
                        resumedFromTaskId: failedTaskId,
                        status: "running",
                        result: null,
                      }),
                    );
                    return {
                      ...idleThreadProjection(makeShell(testParentThreadId)),
                      runs: [
                        {
                          id: testParentRunId,
                          ordinal: 1,
                          status: "running",
                          rootNodeId: testParentNodeId,
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      subagents: [
                        {
                          id: activeTaskId,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId: activeChildId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: "Active",
                          status: "running",
                          result: null,
                        },
                        {
                          id: completedTaskId,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId: completedChildId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: "Done",
                          status: "completed",
                          result: "All done.",
                          completedAt: DateTime.makeUnsafe(100),
                        },
                        {
                          id: remoteTaskId,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId: null,
                          remoteChild: {
                            environmentId: EnvironmentId.make("env:remote-1"),
                            threadId: ThreadId.make("thread:remote-child"),
                            label: "Remote",
                          },
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: "Remote",
                          status: "failed",
                          result: "Remote failure",
                        },
                        {
                          id: failedTaskId,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId: failedChildId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: "Failed",
                          status: "failed",
                          result: "Boom",
                          completedAt: DateTime.makeUnsafe(150),
                        },
                        ...resumedSubagents,
                      ],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  const runStatus =
                    threadId === activeChildId
                      ? "running"
                      : threadId === completedChildId
                        ? "completed"
                        : threadId === failedChildId
                          ? "failed"
                          : "running";
                  const delegatedTaskId =
                    threadId === activeChildId
                      ? activeTaskId
                      : threadId === completedChildId
                        ? completedTaskId
                        : threadId === failedChildId
                          ? failedTaskId
                          : [...receipts.values()].find((r) => r.childThreadId === threadId)
                              ?.taskId;
                  return {
                    ...idleThreadProjection(makeShell(threadId)),
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        ordinal: 1,
                        status: runStatus,
                        delegatedTaskId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    const existing = (yield* Ref.get(receiptsRef)).get(command.commandId);
                    if (existing !== undefined) {
                      return {
                        sequence: 1,
                        storedEvents: [
                          {
                            event: {
                              type: "subagent.updated",
                              payload: {
                                id: existing.taskId,
                                threadId: testParentThreadId,
                                origin: "app_owned",
                                childThreadId: existing.childThreadId,
                                providerInstanceId: codexInstanceId,
                                driver: "codex",
                                model: "gpt-5.4",
                                prompt: command.task,
                                resumedFromTaskId: command.resumedFromTaskId,
                                status: "running",
                                result: null,
                              },
                            },
                          },
                        ],
                      } as never;
                    }
                    yield* Ref.update(dispatchCountRef, (n) => n + 1);
                    yield* Deferred.succeed(dispatchEntered, undefined);
                    yield* Deferred.await(allowDispatchFinish);
                    const taskId = IdAllocator.derive.delegatedTaskNode({
                      commandId: command.commandId,
                    });
                    const resolvedChildThreadId = IdAllocator.derive.delegatedTaskThread({
                      commandId: command.commandId,
                    });
                    yield* Ref.update(receiptsRef, (map) => {
                      const next = new Map(map);
                      next.set(command.commandId, { taskId, childThreadId: resolvedChildThreadId });
                      return next;
                    });
                    return {
                      sequence: 1,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id: taskId,
                              threadId: testParentThreadId,
                              origin: "app_owned",
                              childThreadId: resolvedChildThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              resumedFromTaskId: command.resumedFromTaskId,
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 2, storedEvents: [] } as never;
                }),
            },
          );

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            threadManagementLayer,
            ServerSettings.layerTest({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: testProjectId,
                  title: "Reject Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(testParentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                { id: "item-orig", text: "Original", status: "pending" },
                { id: "item-other", text: "Other", status: "pending" },
              ],
            });
            yield* recordTeamDelegatedTaskContext(scratchpadScope, {
              taskId: failedTaskId,
              childThreadId: failedChildId,
              registrationState: "bound",
              checklistItemId: "item-orig",
              baseSha: "1111111111111111111111111111111111111111",
              root: workspaceRoot,
            });

            const missing = yield* service
              .delegateTask(resumeScope, {
                resumeFromTaskId: NodeId.make("node:does-not-exist"),
                task: "Resume missing",
              })
              .pipe(Effect.flip);
            assert.equal(missing.code, "task_not_found");

            const active = yield* service
              .delegateTask(resumeScope, { resumeFromTaskId: activeTaskId, task: "Resume active" })
              .pipe(Effect.flip);
            assert.equal(active.code, "invalid_request");
            assert.include(active.message, "still active");

            const completed = yield* service
              .delegateTask(resumeScope, { resumeFromTaskId: completedTaskId, task: "Resume done" })
              .pipe(Effect.flip);
            assert.equal(completed.code, "invalid_request");
            assert.include(completed.message, "already completed");

            const remote = yield* service
              .delegateTask(resumeScope, { resumeFromTaskId: remoteTaskId, task: "Resume remote" })
              .pipe(Effect.flip);
            assert.equal(remote.code, "invalid_request");
            assert.include(remote.message, "remote");

            const conflictingChecklist = yield* service
              .delegateTask(resumeScope, {
                resumeFromTaskId: failedTaskId,
                checklistItemId: "item-other",
                task: "Resume with mismatched checklist",
              })
              .pipe(Effect.flip);
            assert.equal(conflictingChecklist.code, "invalid_request");
            assert.include(conflictingChecklist.message, "checklistItemId");

            const fiberA = yield* Effect.forkChild(
              service
                .delegateTask(resumeScope, {
                  resumeFromTaskId: failedTaskId,
                  task: "Resume A",
                  clientRequestId: "dup-a",
                })
                .pipe(Effect.result),
            );
            yield* Deferred.await(dispatchEntered);
            const fiberB = yield* Effect.forkChild(
              service
                .delegateTask(resumeScope, {
                  resumeFromTaskId: failedTaskId,
                  task: "Resume B",
                  clientRequestId: "dup-b",
                })
                .pipe(Effect.result),
            );
            yield* Deferred.succeed(allowDispatchFinish, undefined);
            const [resA, resB] = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)]);
            assert.isTrue(Result.isSuccess(resA));
            assert.isTrue(Result.isFailure(resB));
            if (Result.isFailure(resB)) {
              assert.equal(resB.failure.code, "invalid_request");
              assert.include(resB.failure.message, "already been resumed");
            }
            assert.equal(yield* Ref.get(dispatchCountRef), 1);

            const dupSeq = yield* service
              .delegateTask(resumeScope, {
                resumeFromTaskId: failedTaskId,
                task: "Resume C",
                clientRequestId: "dup-c",
              })
              .pipe(Effect.flip);
            assert.equal(dupSeq.code, "invalid_request");
            assert.include(dupSeq.message, "already been resumed");

            const retry = yield* service.delegateTask(resumeScope, {
              resumeFromTaskId: failedTaskId,
              task: "Resume A",
              clientRequestId: "dup-a",
            });
            if (Result.isSuccess(resA)) {
              assert.equal(retry.taskId, resA.success.taskId);
            }
            assert.equal(yield* Ref.get(dispatchCountRef), 1);
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "transfers checklist claim and stale prior-child reservations atomically on resume and cleans up on rollback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-resume-handoff-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-resume-handoff-state-" }),
            ),
          );
          const testProjectId = ProjectId.make("project:resume-handoff");
          const testParentThreadId = ThreadId.make("thread:resume-handoff-parent");
          const testParentRunId = RunId.make("run:resume-handoff-parent");
          const testParentNodeId = NodeId.make("node:resume-handoff-parent");
          const priorTask1Id = NodeId.make("node:resume-handoff-prior-1");
          const priorChild1Id = ThreadId.make("thread:resume-handoff-child-1");
          const resumedTask1Id = NodeId.make("node:resume-handoff-next-1");
          const resumedChild1Id = ThreadId.make("thread:resume-handoff-next-child-1");
          const priorTask2Id = NodeId.make("node:resume-handoff-prior-2");
          const priorChild2Id = ThreadId.make("thread:resume-handoff-child-2");
          const resumedTask2Id = NodeId.make("node:resume-handoff-next-2");
          const resumedChild2Id = ThreadId.make("thread:resume-handoff-next-child-2");
          const testSiblingThreadId = ThreadId.make("thread:resume-handoff-sibling");
          const resumeScope = makeResumeScope(testParentThreadId, "handoff");

          type SubagentProjection = OrchestrationV2ThreadProjection["subagents"][number];
          const resumed1CompletedRef = yield* Ref.make(false);
          const failNextDispatchRef = yield* Ref.make(false);
          const dispatchedTasksRef = yield* Ref.make<Array<SubagentProjection>>([]);

          const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell => ({
            ...liveThreadShell(threadId),
            projectId: testProjectId,
            worktreePath: workspaceRoot,
            ...(threadId !== testParentThreadId
              ? {
                  lineage: {
                    rootThreadId: testParentThreadId,
                    parentThreadId: testParentThreadId,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });

          const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)(
            {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  const resumed1Done = yield* Ref.get(resumed1CompletedRef);
                  const dispatched = yield* Ref.get(dispatchedTasksRef);
                  if (threadId === testParentThreadId) {
                    return {
                      ...idleThreadProjection(makeShell(testParentThreadId)),
                      runs: [
                        {
                          id: testParentRunId,
                          ordinal: 1,
                          status: "running",
                          rootNodeId: testParentNodeId,
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      subagents: [
                        {
                          id: priorTask1Id,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId: priorChild1Id,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: "Prior unsettled task 1",
                          status: "failed",
                          result: "Failed before settlement",
                          completedAt: DateTime.makeUnsafe(100),
                        },
                        {
                          id: priorTask2Id,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId: priorChild2Id,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: "Prior unsettled task 2",
                          status: "interrupted",
                          result: "Interrupted before settlement",
                          completedAt: DateTime.makeUnsafe(120),
                        },
                        ...dispatched.map((task) =>
                          task.id === resumedTask1Id && resumed1Done
                            ? {
                                ...task,
                                status: "completed",
                                result: "Completed after handoff",
                                completedAt: DateTime.makeUnsafe(300),
                              }
                            : task,
                        ),
                      ],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  const runStatus =
                    threadId === priorChild1Id
                      ? "failed"
                      : threadId === priorChild2Id
                        ? "interrupted"
                        : threadId === resumedChild1Id && resumed1Done
                          ? "completed"
                          : "running";
                  const delegatedTaskId =
                    threadId === priorChild1Id
                      ? priorTask1Id
                      : threadId === priorChild2Id
                        ? priorTask2Id
                        : threadId === resumedChild1Id
                          ? resumedTask1Id
                          : resumedTask2Id;
                  return {
                    ...idleThreadProjection(makeShell(threadId)),
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        ordinal: 1,
                        status: runStatus,
                        delegatedTaskId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    const shouldFail = yield* Ref.get(failNextDispatchRef);
                    if (shouldFail) {
                      yield* Ref.set(failNextDispatchRef, false);
                      return yield* new OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: "Simulated transient dispatch failure",
                      });
                    }
                    const isTask1 = command.resumedFromTaskId === priorTask1Id;
                    const id = isTask1 ? resumedTask1Id : resumedTask2Id;
                    const resolvedChildThreadId = isTask1 ? resumedChild1Id : resumedChild2Id;
                    const payload = {
                      id,
                      threadId: testParentThreadId,
                      origin: "app_owned",
                      childThreadId: resolvedChildThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      resumedFromTaskId: command.resumedFromTaskId,
                      status: "running",
                      result: null,
                    } as unknown as SubagentProjection;
                    yield* Ref.update(dispatchedTasksRef, (list) => [...list, payload]);
                    return {
                      sequence: 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload } }],
                    } as never;
                  }
                  return { sequence: 2, storedEvents: [] } as never;
                }),
            },
          );

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            threadManagementLayer,
            ServerSettings.layerTest({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: testProjectId,
                  title: "Handoff Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(testParentThreadId);
            const priorClaim1 = "command:prior-claim-1";
            const priorClaim2 = "command:prior-claim-2";

            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                { id: "item-transfer", text: "Transfer me", status: "pending" },
                { id: "item-rollback", text: "Rollback me", status: "pending" },
              ],
            });
            yield* claimChecklistItemForDelegation(scratchpadScope, {
              id: "item-transfer",
              claimToken: priorClaim1,
            });
            yield* claimChecklistItemForDelegation(scratchpadScope, {
              id: "item-rollback",
              claimToken: priorClaim2,
            });
            yield* recordTeamDelegatedTaskContext(scratchpadScope, {
              taskId: priorTask1Id,
              childThreadId: priorChild1Id,
              commandId: priorClaim1,
              claimToken: priorClaim1,
              registrationState: "bound",
              checklistItemId: "item-transfer",
              baseSha: "1111111111111111111111111111111111111111",
              root: workspaceRoot,
            });
            yield* recordTeamDelegatedTaskContext(scratchpadScope, {
              taskId: priorTask2Id,
              childThreadId: priorChild2Id,
              commandId: priorClaim2,
              claimToken: priorClaim2,
              registrationState: "bound",
              checklistItemId: "item-rollback",
              baseSha: "1111111111111111111111111111111111111111",
              root: workspaceRoot,
            });
            yield* reserveTeamFiles(scratchpadScope, {
              ownerThreadId: priorChild1Id,
              ownerLabel: "Coder",
              checklistItemId: "item-transfer",
              root: workspaceRoot,
              files: ["src/transfer.ts"],
              mode: "block",
            });
            yield* reserveTeamFiles(scratchpadScope, {
              ownerThreadId: priorChild2Id,
              ownerLabel: "Coder",
              checklistItemId: "item-rollback",
              root: workspaceRoot,
              files: ["src/rollback.ts"],
              mode: "block",
            });
            yield* reserveTeamFiles(scratchpadScope, {
              ownerThreadId: testSiblingThreadId,
              ownerLabel: "Sibling",
              root: workspaceRoot,
              files: ["src/sibling.ts"],
              mode: "warn",
            });

            const resumed1 = yield* service.delegateTask(resumeScope, {
              resumeFromTaskId: priorTask1Id,
              task: "Take over transfer item.",
              mode: "async",
              clientRequestId: "handoff-ok-1",
            });
            assert.equal(resumed1.taskId, resumedTask1Id);
            const itemAfterTransfer = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-transfer",
            );
            assert.equal(itemAfterTransfer?.status, "in_progress");
            assert.notEqual(itemAfterTransfer?.claim, priorClaim1);
            assert.isDefined(itemAfterTransfer?.claim);

            const reservationsAfterTransfer = yield* listTeamReservations(scratchpadScope);
            assert.isUndefined(
              reservationsAfterTransfer.find((r) => r.ownerThreadId === priorChild1Id),
            );
            const transferredRes = reservationsAfterTransfer.find(
              (r) => r.ownerThreadId === resumedChild1Id,
            );
            assert.isDefined(transferredRes);
            assert.deepEqual(transferredRes?.files, ["src/transfer.ts"]);

            yield* settleProjectedTeamDelegatedTask(
              scratchpadScope,
              {
                id: priorTask1Id,
                threadId: testParentThreadId,
                origin: "app_owned",
                childThreadId: priorChild1Id,
                status: "failed",
                result: "Late failure notice",
              } as SubagentProjection,
              undefined,
            );
            const itemAfterLateSettle = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-transfer",
            );
            assert.equal(itemAfterLateSettle?.status, "in_progress");
            assert.equal(itemAfterLateSettle?.claim, itemAfterTransfer?.claim);
            assert.isDefined(
              (yield* listTeamReservations(scratchpadScope)).find(
                (r) => r.ownerThreadId === resumedChild1Id,
              ),
            );

            yield* Ref.set(resumed1CompletedRef, true);
            const settled1 = yield* service.taskStatus(resumeScope, resumedTask1Id);
            assert.equal(settled1.status, "completed");
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (item) => item.id === "item-transfer",
              )?.status,
              "completed",
            );
            assert.isUndefined(
              (yield* listTeamReservations(scratchpadScope)).find(
                (r) => r.ownerThreadId === resumedChild1Id,
              ),
            );

            yield* Ref.set(failNextDispatchRef, true);
            const failedResume = yield* service
              .delegateTask(resumeScope, {
                resumeFromTaskId: priorTask2Id,
                task: "First attempt fails dispatch.",
                mode: "async",
                clientRequestId: "handoff-fail-2",
              })
              .pipe(Effect.flip);
            assert.equal(failedResume.code, "orchestration_error");

            const rollbackItem = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-rollback",
            );
            assert.equal(rollbackItem?.status, "pending");
            assert.isUndefined(rollbackItem?.claim);

            const reservationsAfterRollback = yield* listTeamReservations(scratchpadScope);
            assert.equal(reservationsAfterRollback.length, 1);
            assert.equal(reservationsAfterRollback[0]?.ownerThreadId, testSiblingThreadId);

            const retriedResume2 = yield* service.delegateTask(resumeScope, {
              resumeFromTaskId: priorTask2Id,
              task: "Retry after rollback.",
              mode: "async",
              clientRequestId: "handoff-retry-2",
            });
            assert.equal(retriedResume2.taskId, resumedTask2Id);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (item) => item.id === "item-rollback",
              )?.status,
              "in_progress",
            );
            const persistedContext2 = yield* readTeamDelegatedTaskContext(
              scratchpadScope,
              resumedTask2Id,
            );
            assert.equal(persistedContext2?.resumedFromTaskId, priorTask2Id);
            assert.equal(persistedContext2?.registrationState, "bound");
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves per-role ServerSettings subagentTokenBudgets, per-delegation token budget overrides, resume inheritance, and surfaces tokenBudgetState via task_status",
    () =>
      Effect.gen(function* () {
        const testProjectId = ProjectId.make("project:token-budget-mcp");
        const testParentThreadId = ThreadId.make("thread:token-budget-parent");
        const testParentRunId = RunId.make("run:token-budget-parent");
        const testParentNodeId = NodeId.make("node:token-budget-parent");
        const budgetScope = makeResumeScope(testParentThreadId, "token-budget");

        const dispatchedRef = yield* Ref.make<
          Array<Extract<OrchestrationV2ServerCommand, { readonly type: "delegated_task.request" }>>
        >([]);
        const subagentStateByIdRef = yield* Ref.make(
          new Map<
            NodeId,
            {
              readonly id: NodeId;
              readonly childThreadId: ThreadId;
              readonly status: "running" | "failed";
              readonly tokenBudget?: {
                readonly soft?: number | undefined;
                readonly hard?: number | undefined;
              };
              readonly tokenBudgetState?: {
                readonly usedTokens: number;
                readonly softWarningIssued: boolean;
                readonly hardLimitTriggered: boolean;
              };
            }
          >(),
        );

        const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell =>
          ({
            id: threadId,
            projectId: testProjectId,
            title: `Thread ${threadId}`,
            providerInstanceId: codexInstanceId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            lineage:
              threadId === testParentThreadId
                ? { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }
                : {
                    parentThreadId: testParentThreadId,
                    relationshipToParent: "subagent",
                    rootThreadId: testParentThreadId,
                  },
            forkedFrom: null,
            deletedAt: null,
            archivedAt: null,
          }) as unknown as OrchestrationV2ThreadShell;

        const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
          getThreadRecords: (threadId) =>
            Effect.gen(function* () {
              const states = yield* Ref.get(subagentStateByIdRef);
              if (threadId === testParentThreadId) {
                return {
                  ...idleThreadProjection(makeShell(testParentThreadId)),
                  runs: [
                    {
                      id: testParentRunId,
                      ordinal: 1,
                      status: "running",
                      rootNodeId: testParentNodeId,
                      providerInstanceId: codexInstanceId,
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                    },
                  ],
                  subagents: [...states.values()].map((item) => ({
                    id: item.id,
                    threadId: testParentThreadId,
                    origin: "app_owned",
                    childThreadId: item.childThreadId,
                    providerInstanceId: codexInstanceId,
                    driver: "codex",
                    model: "gpt-5.4",
                    prompt: "Budgeted task",
                    status: item.status,
                    result: item.status === "failed" ? "Partial failure" : null,
                    ...(item.tokenBudget === undefined ? {} : { tokenBudget: item.tokenBudget }),
                    ...(item.tokenBudgetState === undefined
                      ? {}
                      : { tokenBudgetState: item.tokenBudgetState }),
                  })),
                } as unknown as OrchestrationV2ThreadProjection;
              }
              const owner = [...states.values()].find((item) => item.childThreadId === threadId);
              return {
                ...idleThreadProjection(makeShell(threadId)),
                runs: [
                  {
                    id: RunId.make(`run:${threadId}`),
                    ordinal: 1,
                    status: owner?.status ?? "running",
                    ...(owner === undefined ? {} : { delegatedTaskId: owner.id }),
                    modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                  },
                ],
                messages: [],
                turnItems: [],
              } as unknown as OrchestrationV2ThreadProjection;
            }),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "delegated_task.request") {
                const count = (yield* Ref.get(dispatchedRef)).length + 1;
                yield* Ref.update(dispatchedRef, (items) => [...items, command]);
                const id = NodeId.make(`node:budget-task-${count}`);
                const childThreadId = ThreadId.make(`thread:budget-child-${count}`);
                const initialBudgetState =
                  command.tokenBudget === undefined
                    ? undefined
                    : {
                        usedTokens: 0,
                        softWarningIssued: false,
                        hardLimitTriggered: false,
                      };
                yield* Ref.update(subagentStateByIdRef, (map) => {
                  const next = new Map(map);
                  next.set(id, {
                    id,
                    childThreadId,
                    status: "running",
                    ...(command.tokenBudget === undefined
                      ? {}
                      : { tokenBudget: command.tokenBudget }),
                    ...(initialBudgetState === undefined
                      ? {}
                      : { tokenBudgetState: initialBudgetState }),
                  });
                  return next;
                });
                return {
                  sequence: count,
                  storedEvents: [
                    {
                      event: {
                        type: "subagent.updated",
                        payload: {
                          id,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: command.task,
                          ...(command.tokenBudget === undefined
                            ? {}
                            : { tokenBudget: command.tokenBudget }),
                          ...(initialBudgetState === undefined
                            ? {}
                            : { tokenBudgetState: initialBudgetState }),
                          status: "running",
                          result: null,
                        },
                      },
                    },
                  ],
                } as never;
              }
              return { sequence: 99, storedEvents: [] } as never;
            }),
        });

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-token-budget-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          threadManagementLayer,
          ServerSettings.layerTest({
            agentRoleAssignments: {
              coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              inspector: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
            subagentTokenBudgets: {
              coder: { soft: 20_000, hard: 40_000 },
              inspector: { soft: 5_000, hard: 10_000 },
              default: { soft: 15_000, hard: 30_000 },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([readyCodexProvider()]),
            refreshInstance: () => Effect.succeed([readyCodexProvider()]),
          }),
          singleCodexAdapterLayer(),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({
                id: testProjectId,
                title: "Budget Project",
                workspaceRoot: process.cwd(),
              } as Project),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          // 1. Role "implementation" maps to "coder" budget in ServerSettings.
          const coderTask = yield* service.delegateTask(budgetScope, {
            role: "implementation",
            task: "Implement feature",
            mode: "async",
            clientRequestId: "budget-coder-1",
          });
          assert.deepEqual(coderTask.tokenBudget, { soft: 20_000, hard: 40_000 });
          assert.deepEqual(coderTask.tokenBudgetState, {
            usedTokens: 0,
            softWarningIssued: false,
            hardLimitTriggered: false,
          });

          // 2. Role "general" falls back to "default" budget in ServerSettings.
          const generalTask = yield* service.delegateTask(budgetScope, {
            role: "general",
            task: "General task",
            mode: "async",
            clientRequestId: "budget-general-2",
          });
          assert.deepEqual(generalTask.tokenBudget, { soft: 15_000, hard: 30_000 });

          // 3. Per-delegation override wins over per-role setting.
          const overrideTask = yield* service.delegateTask(budgetScope, {
            role: "implementation",
            task: "Tight budget task",
            tokenBudget: { soft: 2_000, hard: 6_000 },
            mode: "async",
            clientRequestId: "budget-override-3",
          });
          assert.deepEqual(overrideTask.tokenBudget, { soft: 2_000, hard: 6_000 });

          // 4. Empty override {} clears role default (unlimited).
          const unlimitedTask = yield* service.delegateTask(budgetScope, {
            role: "implementation",
            task: "Unlimited override task",
            tokenBudget: {},
            mode: "async",
            clientRequestId: "budget-unlimited-4",
          });
          assert.isUndefined(unlimitedTask.tokenBudget);
          assert.isUndefined(unlimitedTask.tokenBudgetState);

          // 5. task_status surfaces updated tokenBudgetState (soft warning & hard trigger).
          yield* Ref.update(subagentStateByIdRef, (map) => {
            const next = new Map(map);
            const existing = next.get(overrideTask.taskId)!;
            next.set(overrideTask.taskId, {
              ...existing,
              status: "failed",
              tokenBudgetState: {
                usedTokens: 4_200,
                softWarningIssued: true,
                hardLimitTriggered: false,
              },
            });
            return next;
          });
          const statusWithBudget = yield* service.taskStatus(budgetScope, overrideTask.taskId);
          assert.deepEqual(statusWithBudget.tokenBudget, { soft: 2_000, hard: 6_000 });
          assert.deepEqual(statusWithBudget.tokenBudgetState, {
            usedTokens: 4_200,
            softWarningIssued: true,
            hardLimitTriggered: false,
          });

          // 6. Resumed task keeps the source's original ceiling; the orchestrator
          // carries the source's cumulative usedTokens (4_200) into the new task.
          const resumedInherited = yield* service.delegateTask(budgetScope, {
            resumeFromTaskId: overrideTask.taskId,
            task: "Resume with inherited budget",
            mode: "async",
            clientRequestId: "budget-resume-5",
          });
          assert.deepEqual(resumedInherited.tokenBudget, { soft: 2_000, hard: 6_000 });

          // 7. An explicit tokenBudget on a resume overrides the lineage
          // ceiling; a different ceiling starts the spend fresh.
          yield* Ref.update(subagentStateByIdRef, (map) => {
            const next = new Map(map);
            const existing = next.get(generalTask.taskId)!;
            next.set(generalTask.taskId, {
              ...existing,
              status: "failed",
              tokenBudgetState: {
                usedTokens: 5_000,
                softWarningIssued: false,
                hardLimitTriggered: false,
              },
            });
            return next;
          });
          const resumedOverride = yield* service.delegateTask(budgetScope, {
            resumeFromTaskId: generalTask.taskId,
            task: "Resume with explicit budget",
            tokenBudget: { soft: 500, hard: 900 },
            mode: "async",
            clientRequestId: "budget-resume-6",
          });
          assert.deepEqual(resumedOverride.tokenBudget, { soft: 500, hard: 900 });

          const commands = yield* Ref.get(dispatchedRef);
          assert.deepEqual(commands[0]?.tokenBudget, { soft: 20_000, hard: 40_000 });
          assert.deepEqual(commands[1]?.tokenBudget, { soft: 15_000, hard: 30_000 });
          assert.deepEqual(commands[2]?.tokenBudget, { soft: 2_000, hard: 6_000 });
          assert.isUndefined(commands[3]?.tokenBudget);
          assert.deepEqual(commands[4]?.tokenBudget, { soft: 2_000, hard: 6_000 });
          assert.equal(commands[4]?.resumedFromTaskId, overrideTask.taskId);
          assert.deepEqual(commands[5]?.tokenBudget, { soft: 500, hard: 900 });
        }).pipe(
          Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
        );
      }),
  );

  it.effect(
    "applies role/tier default token budgets and full budget priority chain for local and remote delegation",
    () =>
      Effect.gen(function* () {
        const runScenario = <E>(
          name: string,
          settings: Parameters<typeof ServerSettings.layerTest>[0],
          run: (ctx: {
            readonly service: OrchestratorMcpService.OrchestratorMcpService["Service"];
            readonly scope: ReturnType<typeof makeResumeScope>;
            readonly remoteForwardedRef: Ref.Ref<
              Array<Parameters<RemoteDelegation.RemoteDelegation["Service"]["delegate"]>[1]>
            >;
            readonly markFailed: (taskId: NodeId) => Effect.Effect<void>;
          }) => Effect.Effect<void, E>,
        ) =>
          Effect.gen(function* () {
            const pid = ProjectId.make(`project:def-budget-${name}`);
            const parentId = ThreadId.make(`thread:def-budget-${name}`);
            const parentRunId = RunId.make(`run:def-budget-${name}`);
            const parentNodeId = NodeId.make(`node:def-budget-${name}`);
            const sScope = makeResumeScope(parentId, `def-budget-${name}`);
            const remoteForwardedRef = yield* Ref.make<
              Array<Parameters<RemoteDelegation.RemoteDelegation["Service"]["delegate"]>[1]>
            >([]);
            const subagentsRef = yield* Ref.make(
              new Map<
                NodeId,
                {
                  readonly id: NodeId;
                  readonly childThreadId: ThreadId;
                  readonly status: "running" | "completed" | "failed";
                  readonly tokenBudget?: {
                    readonly soft?: number | undefined;
                    readonly hard?: number | undefined;
                  };
                }
              >(),
            );
            let seq = 0;

            const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell =>
              ({
                id: threadId,
                projectId: pid,
                title: `Thread ${threadId}`,
                providerInstanceId: codexInstanceId,
                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                lineage:
                  threadId === parentId
                    ? { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }
                    : {
                        parentThreadId: parentId,
                        relationshipToParent: "subagent",
                        rootThreadId: parentId,
                      },
                forkedFrom: null,
                deletedAt: null,
                archivedAt: null,
              }) as unknown as OrchestrationV2ThreadShell;

            const tmLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  const states = yield* Ref.get(subagentsRef);
                  if (threadId === parentId) {
                    return {
                      ...idleThreadProjection(makeShell(parentId)),
                      runs: [
                        {
                          id: parentRunId,
                          ordinal: 1,
                          status: "running",
                          rootNodeId: parentNodeId,
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      subagents: [...states.values()].map((item) => ({
                        id: item.id,
                        threadId: parentId,
                        origin: "app_owned",
                        childThreadId: item.childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: "Budgeted task",
                        status: item.status,
                        result: item.status === "failed" ? "Partial failure" : null,
                        ...(item.tokenBudget === undefined
                          ? {}
                          : { tokenBudget: item.tokenBudget }),
                      })),
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  const owner = [...states.values()].find(
                    (item) => item.childThreadId === threadId,
                  );
                  return {
                    ...idleThreadProjection(makeShell(threadId)),
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        ordinal: 1,
                        status: owner?.status ?? "running",
                        ...(owner === undefined ? {} : { delegatedTaskId: owner.id }),
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                    messages: [],
                    turnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    seq += 1;
                    const id = NodeId.make(`node:def-budget-${name}-${seq}`);
                    const childThreadId = ThreadId.make(`thread:def-budget-${name}-${seq}`);
                    yield* Ref.update(subagentsRef, (map) => {
                      const next = new Map(map);
                      for (const [existingId, existing] of next) {
                        if (existing.status === "running") {
                          next.set(existingId, { ...existing, status: "completed" });
                        }
                      }
                      next.set(id, {
                        id,
                        childThreadId,
                        status: "running",
                        ...(command.tokenBudget === undefined
                          ? {}
                          : { tokenBudget: command.tokenBudget }),
                      });
                      return next;
                    });
                    return {
                      sequence: seq,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id,
                              threadId: parentId,
                              origin: "app_owned",
                              childThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              ...(command.tokenBudget === undefined
                                ? {}
                                : { tokenBudget: command.tokenBudget }),
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            });

            const remoteLayer = Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (_scope, forwardedInput) =>
                Effect.gen(function* () {
                  const count = (yield* Ref.get(remoteForwardedRef)).length + 1;
                  yield* Ref.update(remoteForwardedRef, (items) => [...items, forwardedInput]);
                  const taskId = NodeId.make(`node:remote-budget-${name}-${count}`);
                  const childThreadId = ThreadId.make(`thread:remote-budget-${name}-${count}`);
                  yield* Ref.update(subagentsRef, (map) => {
                    const next = new Map(map);
                    for (const [existingId, existing] of next) {
                      if (existing.status === "running") {
                        next.set(existingId, { ...existing, status: "completed" });
                      }
                    }
                    next.set(taskId, {
                      id: taskId,
                      childThreadId,
                      status: "running",
                      ...(forwardedInput.tokenBudget === undefined
                        ? {}
                        : { tokenBudget: forwardedInput.tokenBudget }),
                    });
                    return next;
                  });
                  return {
                    taskId,
                    remoteChild: {
                      environmentId: EnvironmentId.make("environment-remote-box"),
                      threadId: childThreadId,
                      label: "Remote Box",
                      title: forwardedInput.title ?? "Remote task",
                    },
                  };
                }),
            });

            const deps = Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              tmLayer,
              ServerSettings.layerTest({
                ...settings,
                agentRoleAssignments: {
                  inspector: { instanceId: codexInstanceId, model: "gpt-5.4" },
                },
                adaptiveExecution: {
                  ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
                  orchestrationPolicy: {
                    ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
                    maxReviewRounds: 10,
                  },
                },
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([readyCodexProvider()]),
                refreshInstance: () => Effect.succeed([readyCodexProvider()]),
              }),
              singleCodexAdapterLayer(),
              Layer.mock(ProjectService.ProjectService)({
                getById: () =>
                  Effect.succeedSome({
                    id: pid,
                    title: "Budget Project",
                    workspaceRoot: process.cwd(),
                  } as Project),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              remoteLayer,
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            );

            yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              yield* run({
                service,
                scope: sScope,
                remoteForwardedRef,
                markFailed: (taskId) =>
                  Ref.update(subagentsRef, (map) => {
                    const next = new Map(map);
                    next.set(taskId, { ...next.get(taskId)!, status: "failed" });
                    return next;
                  }),
              });
            }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));
          });

        const remoteTarget = {
          environmentId: EnvironmentId.make("environment-remote-box"),
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
        };

        yield* runScenario("defaults", undefined, ({ service, scope, remoteForwardedRef }) =>
          Effect.gen(function* () {
            const localCases = [
              ["implementation", "complex", { soft: 180_000, hard: 280_000 }],
              ["implementation", undefined, { soft: 180_000, hard: 280_000 }],
              ["implementation", "routine", { soft: 100_000, hard: 160_000 }],
              ["review", "complex", { soft: 120_000, hard: 200_000 }],
              ["review", undefined, { soft: 120_000, hard: 200_000 }],
              ["review", "routine", { soft: 64_000, hard: 120_000 }],
              ["inspector", "complex", { soft: 64_000, hard: 120_000 }],
              ["inspector", "routine", { soft: 64_000, hard: 120_000 }],
              ["planner", "complex", { soft: 64_000, hard: 120_000 }],
              ["planner", "routine", { soft: 64_000, hard: 120_000 }],
              ["general", "routine", undefined],
              ["research", "complex", undefined],
              ["test", "routine", undefined],
              ["design", "complex", undefined],
              [undefined, "routine", undefined],
            ] as const;
            for (const [index, [role, tier, expected]] of localCases.entries()) {
              const delegated = yield* service.delegateTask(scope, {
                ...(role === undefined ? {} : { role }),
                ...(tier === undefined ? {} : { tier }),
                task: `Default local ${index}`,
                mode: "async",
                clientRequestId: `def-local-${index}`,
              });
              assert.deepEqual(
                delegated.tokenBudget,
                expected,
                `role=${String(role)} tier=${String(tier)}`,
              );
            }

            const remoteCases = [
              ["implementation", "complex", { soft: 180_000, hard: 280_000 }],
              ["implementation", "routine", { soft: 100_000, hard: 160_000 }],
              ["review", "complex", { soft: 120_000, hard: 200_000 }],
              ["review", "routine", { soft: 64_000, hard: 120_000 }],
              ["planner", "routine", { soft: 64_000, hard: 120_000 }],
              ["general", "routine", undefined],
            ] as const;
            for (const [index, [role, tier]] of remoteCases.entries()) {
              yield* service.delegateTask(scope, {
                role,
                tier,
                target: remoteTarget,
                task: `Default remote ${index}`,
                mode: "async",
                clientRequestId: `def-remote-${index}`,
              });
            }
            const forwarded = yield* Ref.get(remoteForwardedRef);
            assert.equal(forwarded.length, remoteCases.length);
            for (const [index, [, tier, expected]] of remoteCases.entries()) {
              assert.equal(forwarded[index]?.tier, tier);
              assert.deepEqual(forwarded[index]?.tokenBudget, expected);
            }
          }),
        );

        yield* runScenario(
          "priority",
          {
            subagentTokenBudgets: { coder: { soft: 20_000, hard: 40_000 } },
            usageSaver: { mode: "efficiency-first", preserveVerificationQuality: false },
          },
          ({ service, scope, remoteForwardedRef, markFailed }) =>
            Effect.gen(function* () {
              const fromSettings = yield* service.delegateTask(scope, {
                role: "implementation",
                tier: "routine",
                task: "Settings wins",
                mode: "async",
                clientRequestId: "prio-settings",
              });
              assert.deepEqual(fromSettings.tokenBudget, { soft: 20_000, hard: 40_000 });

              const fromUsageSaver = yield* service.delegateTask(scope, {
                role: "review",
                tier: "complex",
                task: "Usage Saver wins",
                mode: "async",
                clientRequestId: "prio-usage-saver",
              });
              assert.deepEqual(fromUsageSaver.tokenBudget, { soft: 24_000, hard: 40_000 });

              const explicitCustom = yield* service.delegateTask(scope, {
                role: "implementation",
                tier: "routine",
                tokenBudget: { soft: 3_000, hard: 7_000 },
                task: "Explicit custom",
                mode: "async",
                clientRequestId: "prio-explicit",
              });
              assert.deepEqual(explicitCustom.tokenBudget, { soft: 3_000, hard: 7_000 });

              yield* markFailed(explicitCustom.taskId);
              const fromResume = yield* service.delegateTask(scope, {
                role: "implementation",
                tier: "routine",
                resumeFromTaskId: explicitCustom.taskId,
                task: "Resume wins",
                mode: "async",
                clientRequestId: "prio-resume",
              });
              assert.deepEqual(fromResume.tokenBudget, { soft: 3_000, hard: 7_000 });

              yield* markFailed(fromResume.taskId);
              const explicitUnlimited = yield* service.delegateTask(scope, {
                role: "implementation",
                tier: "routine",
                resumeFromTaskId: fromResume.taskId,
                tokenBudget: {},
                task: "Unlimited wins",
                mode: "async",
                clientRequestId: "prio-unlimited",
              });
              assert.isUndefined(explicitUnlimited.tokenBudget);

              for (const [id, extra] of [
                [
                  "prio-r-unlim",
                  { role: "implementation" as const, tier: "routine" as const, tokenBudget: {} },
                ],
                ["prio-r-set", { role: "implementation" as const, tier: "routine" as const }],
                ["prio-r-us", { role: "review" as const, tier: "complex" as const }],
              ] as const) {
                yield* service.delegateTask(scope, {
                  ...extra,
                  target: remoteTarget,
                  task: id,
                  mode: "async",
                  clientRequestId: id,
                });
              }
              const forwarded = yield* Ref.get(remoteForwardedRef);
              assert.deepEqual(forwarded[0]?.tokenBudget, {});
              assert.deepEqual(forwarded[1]?.tokenBudget, { soft: 20_000, hard: 40_000 });
              assert.deepEqual(forwarded[2]?.tokenBudget, { soft: 24_000, hard: 40_000 });
            }),
        );
      }),
  );

  it.effect(
    "defaults routine implementation and review delegations to default mode under a plan-mode parent while keeping explicit plan, complex, inspector, and planner in plan mode",
    () =>
      Effect.gen(function* () {
        const testProjectId = ProjectId.make("project:plan-parent-matrix");
        const testParentThreadId = ThreadId.make("thread:plan-parent-matrix");
        const testParentRunId = RunId.make("run:plan-parent-matrix");
        const testParentNodeId = NodeId.make("node:plan-parent-matrix");
        const planScope = makeResumeScope(testParentThreadId, "plan-parent-matrix");
        const dispatchedRef = yield* Ref.make<
          Array<Extract<OrchestrationV2ServerCommand, { readonly type: "delegated_task.request" }>>
        >([]);
        const parentInteractionModeRef = yield* Ref.make<"plan" | "default">("plan");
        const subagentsRef = yield* Ref.make<
          Array<{
            readonly id: NodeId;
            readonly childThreadId: ThreadId;
            readonly prompt: string;
            readonly status: "running" | "completed" | "failed";
          }>
        >([]);
        const markFailed = (taskId: NodeId) =>
          Ref.update(subagentsRef, (items) =>
            items.map((item) =>
              item.id === taskId ? { ...item, status: "failed" as const } : item,
            ),
          );

        const makePlanShell = (
          threadId: ThreadId,
          parentInteractionMode: "plan" | "default",
        ): OrchestrationV2ThreadShell =>
          ({
            id: threadId,
            projectId: testProjectId,
            title: `Thread ${threadId}`,
            providerInstanceId: codexInstanceId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: threadId === testParentThreadId ? parentInteractionMode : "plan",
            branch: null,
            worktreePath: null,
            lineage:
              threadId === testParentThreadId
                ? { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }
                : {
                    parentThreadId: testParentThreadId,
                    relationshipToParent: "subagent",
                    rootThreadId: testParentThreadId,
                  },
            forkedFrom: null,
            deletedAt: null,
            archivedAt: null,
          }) as unknown as OrchestrationV2ThreadShell;

        const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          getThreadShell: (threadId) =>
            Ref.get(parentInteractionModeRef).pipe(
              Effect.map((parentMode) => makePlanShell(threadId, parentMode)),
            ),
          getThreadRecords: (threadId) =>
            Effect.gen(function* () {
              const parentMode = yield* Ref.get(parentInteractionModeRef);
              const subagents = yield* Ref.get(subagentsRef);
              const owner = subagents.find((item) => item.childThreadId === threadId);
              return {
                ...idleThreadProjection(makePlanShell(threadId, parentMode)),
                runs:
                  threadId === testParentThreadId
                    ? [
                        {
                          id: testParentRunId,
                          ordinal: 1,
                          status: "running",
                          rootNodeId: testParentNodeId,
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ]
                    : owner === undefined
                      ? []
                      : [
                          {
                            id: RunId.make(`run:${threadId}`),
                            ordinal: 1,
                            status: owner.status,
                            delegatedTaskId: owner.id,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                subagents:
                  threadId === testParentThreadId
                    ? subagents.map((item) => ({
                        id: item.id,
                        threadId: testParentThreadId,
                        origin: "app_owned",
                        childThreadId: item.childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: item.prompt,
                        status: item.status,
                        result:
                          item.status === "completed"
                            ? "Done."
                            : item.status === "failed"
                              ? "Failed."
                              : null,
                      }))
                    : [],
              } as unknown as OrchestrationV2ThreadProjection;
            }),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "delegated_task.request") {
                const count = (yield* Ref.get(dispatchedRef)).length + 1;
                yield* Ref.update(dispatchedRef, (items) => [...items, command]);
                const id = NodeId.make(`node:plan-matrix-${count}`);
                const childThreadId = ThreadId.make(`thread:plan-matrix-${count}`);
                yield* Ref.update(subagentsRef, (items) => [
                  ...items.map((item) =>
                    item.status === "running" ? { ...item, status: "completed" as const } : item,
                  ),
                  { id, childThreadId, prompt: command.task, status: "running" as const },
                ]);
                return {
                  sequence: count,
                  storedEvents: [
                    {
                      event: {
                        type: "subagent.updated",
                        payload: {
                          id,
                          threadId: testParentThreadId,
                          origin: "app_owned",
                          childThreadId,
                          providerInstanceId: codexInstanceId,
                          driver: "codex",
                          model: "gpt-5.4",
                          prompt: command.task,
                          status: "running",
                          result: null,
                        },
                      },
                    },
                  ],
                } as never;
              }
              return {
                sequence: 1,
                storedEvents: [],
              } as never;
            }),
        });

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          threadManagementLayer,
          ServerSettings.layerTest({
            agentRoleAssignments: {
              inspector: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
            adaptiveExecution: {
              ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
              orchestrationPolicy: {
                ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
                maxReviewRounds: 10,
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([readyCodexProvider()]),
            refreshInstance: () => Effect.succeed([readyCodexProvider()]),
          }),
          singleCodexAdapterLayer(),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({
                id: testProjectId,
                title: "Plan Parent Project",
                workspaceRoot: process.cwd(),
              } as Project),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const matrix = [
            {
              label: "routine implementation (omitted mode)",
              input: { role: "implementation" as const, tier: "routine" as const },
              expected: "default" as const,
            },
            {
              label: "routine implementation (inherit mode)",
              input: {
                role: "implementation" as const,
                tier: "routine" as const,
                interactionMode: "inherit" as const,
              },
              expected: "default" as const,
            },
            {
              label: "routine review (omitted mode)",
              input: { role: "review" as const, tier: "routine" as const },
              expected: "default" as const,
            },
            {
              label: "routine review (inherit mode)",
              input: {
                role: "review" as const,
                tier: "routine" as const,
                interactionMode: "inherit" as const,
              },
              expected: "default" as const,
            },
            {
              label: "routine specialist reviewer (omitted mode)",
              input: {
                role: "general" as const,
                tier: "routine" as const,
                task: "[reviewer] Check diff",
              },
              expected: "default" as const,
            },
            {
              label: "routine implementation (explicit plan)",
              input: {
                role: "implementation" as const,
                tier: "routine" as const,
                interactionMode: "plan" as const,
              },
              expected: "plan" as const,
            },
            {
              label: "routine review (explicit plan)",
              input: {
                role: "review" as const,
                tier: "routine" as const,
                interactionMode: "plan" as const,
              },
              expected: "plan" as const,
            },
            {
              label: "complex implementation",
              input: { role: "implementation" as const, tier: "complex" as const },
              expected: "plan" as const,
            },
            {
              label: "omitted-tier implementation",
              input: { role: "implementation" as const },
              expected: "plan" as const,
            },
            {
              label: "complex review",
              input: { role: "review" as const, tier: "complex" as const },
              expected: "plan" as const,
            },
            {
              label: "routine inspector",
              input: { role: "inspector" as const, tier: "routine" as const },
              expected: "plan" as const,
            },
            {
              label: "routine inspector with implementer title header",
              input: {
                role: "inspector" as const,
                tier: "routine" as const,
                title: "Implementer: inspect auth",
              },
              expected: "plan" as const,
            },
            {
              label: "routine inspector with reviewer task header",
              input: {
                role: "inspector" as const,
                tier: "routine" as const,
                task: "[reviewer] Inspect diff",
              },
              expected: "plan" as const,
            },
            {
              label: "routine planner",
              input: { role: "planner" as const, tier: "routine" as const },
              expected: "plan" as const,
            },
            {
              label: "routine planner with implementer title and reviewer task header",
              input: {
                role: "planner" as const,
                tier: "routine" as const,
                title: "Implementer: slice plan",
                task: "[reviewer] Plan slices",
              },
              expected: "plan" as const,
            },
            {
              label: "routine research with reviewer title header",
              input: {
                role: "research" as const,
                tier: "routine" as const,
                title: "Reviewer: research API",
              },
              expected: "plan" as const,
            },
            {
              label: "routine design with implementer title header",
              input: {
                role: "design" as const,
                tier: "routine" as const,
                title: "Implementer: design UI",
              },
              expected: "plan" as const,
            },
            {
              label: "routine test with reviewer title header",
              input: {
                role: "test" as const,
                tier: "routine" as const,
                title: "Reviewer: check suite",
              },
              expected: "plan" as const,
            },
            {
              label: "routine general architect header",
              input: {
                role: "general" as const,
                tier: "routine" as const,
                task: "[architect] Design boundaries",
              },
              expected: "plan" as const,
            },
          ];

          for (const [index, entry] of matrix.entries()) {
            yield* service.delegateTask(planScope, {
              task: `Plan parent case ${index}: ${entry.label}`,
              ...entry.input,
              mode: "async",
              clientRequestId: `plan-matrix-${index}`,
            });
          }

          const matrixCommands = yield* Ref.get(dispatchedRef);
          assert.equal(matrixCommands.length, matrix.length);
          for (const [index, entry] of matrix.entries()) {
            assert.equal(matrixCommands[index]?.interactionMode, entry.expected, entry.label);
          }

          const failedInspector = yield* service.delegateTask(planScope, {
            role: "inspector",
            task: "Inspect auth boundaries",
            mode: "async",
            clientRequestId: "plan-resume-inspector-source",
          });
          yield* markFailed(failedInspector.taskId);
          yield* service.delegateTask(planScope, {
            resumeFromTaskId: failedInspector.taskId,
            tier: "routine",
            task: "Implementer: re-check",
            mode: "async",
            clientRequestId: "plan-resume-inspector-routine",
          });

          const failedPlanner = yield* service.delegateTask(planScope, {
            role: "planner",
            task: "Draft initial slices",
            mode: "async",
            clientRequestId: "plan-resume-planner-source",
          });
          yield* markFailed(failedPlanner.taskId);
          yield* service.delegateTask(planScope, {
            resumeFromTaskId: failedPlanner.taskId,
            tier: "routine",
            task: "Implementer: refine plan",
            mode: "async",
            clientRequestId: "plan-resume-planner-routine",
          });

          const failedImplementation = yield* service.delegateTask(planScope, {
            role: "implementation",
            tier: "complex",
            task: "Implement initial fix",
            mode: "async",
            clientRequestId: "plan-resume-implementation-source",
          });
          yield* markFailed(failedImplementation.taskId);
          yield* service.delegateTask(planScope, {
            resumeFromTaskId: failedImplementation.taskId,
            tier: "routine",
            task: "Finish fix",
            mode: "async",
            clientRequestId: "plan-resume-implementation-routine",
          });

          yield* Ref.set(parentInteractionModeRef, "default");
          yield* service.delegateTask(planScope, {
            role: "planner",
            tier: "routine",
            title: "Implementer: slice plan",
            task: "Plan slices under default parent",
            mode: "async",
            clientRequestId: "default-parent-routine-planner-header",
          });

          const allCommands = yield* Ref.get(dispatchedRef);
          const resumedCommands = allCommands.slice(matrix.length);
          assert.equal(resumedCommands.length, 7);
          assert.equal(
            resumedCommands[1]?.interactionMode,
            "plan",
            "resumed failed inspector stays plan",
          );
          assert.equal(
            resumedCommands[3]?.interactionMode,
            "plan",
            "resumed failed planner stays plan",
          );
          assert.equal(
            resumedCommands[5]?.interactionMode,
            "default",
            "resumed failed implementation defaults to default",
          );
          assert.equal(
            resumedCommands[6]?.interactionMode,
            "plan",
            "routine planner with implementer title stays plan under default parent",
          );
        }).pipe(
          Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
        );
      }),
  );

  it.effect(
    "validates token budget soft < hard and positive integers in schemas and delegate_task",
    () =>
      Effect.gen(function* () {
        // Schema-level validation for delegate_task input and ServerSettings.
        assert.isTrue(
          Result.isFailure(
            decodeDelegateTaskInput({
              task: "Invalid equal caps",
              tokenBudget: { soft: 5_000, hard: 5_000 },
            }),
          ),
        );
        assert.isTrue(
          Result.isFailure(
            decodeDelegateTaskInput({
              task: "Invalid inverted caps",
              tokenBudget: { soft: 10_000, hard: 5_000 },
            }),
          ),
        );
        assert.isTrue(
          Result.isFailure(
            decodeDelegateTaskInput({
              task: "Invalid non-positive cap",
              tokenBudget: { soft: 0, hard: 5_000 },
            }),
          ),
        );
        assert.isTrue(
          Result.isSuccess(
            decodeDelegateTaskInput({
              task: "Valid caps",
              tokenBudget: { soft: 1_000, hard: 5_000 },
            }),
          ),
        );
        assert.isTrue(
          Result.isFailure(
            decodeServerSettings({
              subagentTokenBudgets: {
                coder: { soft: 8_000, hard: 4_000 },
              },
            }),
          ),
        );
        assert.isTrue(
          Result.isSuccess(
            decodeServerSettings({
              subagentTokenBudgets: {
                inspector: { soft: 4_000, hard: 8_000 },
                default: { hard: 50_000 },
              },
            }),
          ),
        );

        // Runtime validation when OrchestratorMcpService.delegateTask is called directly.
        const testProjectId = ProjectId.make("project:token-budget-invalid");
        const testParentThreadId = ThreadId.make("thread:token-budget-invalid-parent");
        const scope = makeResumeScope(testParentThreadId, "token-budget-invalid");
        const parentShell = {
          id: testParentThreadId,
          projectId: testProjectId,
          title: "Parent",
          providerInstanceId: codexInstanceId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: testParentThreadId,
          },
          forkedFrom: null,
          deletedAt: null,
          archivedAt: null,
        } as unknown as OrchestrationV2ThreadShell;

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-token-budget-invalid-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(parentShell),
            getThreadRecords: () =>
              Effect.succeed({
                ...idleThreadProjection(parentShell),
                runs: [],
                subagents: [],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          singleCodexAdapterLayer(),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const inverted = yield* service
            .delegateTask(scope, {
              task: "Bad budget",
              tokenBudget: { soft: 5_000, hard: 5_000 },
            })
            .pipe(Effect.flip);
          assert.equal(inverted.code, "invalid_request");
          assert.include(inverted.message, "less than");

          const nonPositive = yield* service
            .delegateTask(scope, {
              task: "Bad budget zero",
              tokenBudget: { hard: 0 },
            })
            .pipe(Effect.flip);
          assert.equal(nonPositive.code, "invalid_request");
          assert.include(nonPositive.message, "positive integer");
        }).pipe(
          Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
        );
      }),
  );

  it.effect(
    "deduplicates delegate_task retries after a transient disconnect when the same clientRequestId is reused",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-delegate-disconnect-retry-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "ec-delegate-disconnect-retry-state-",
              }),
            ),
          );
          const testProjectId = ProjectId.make("project:delegate-disconnect-retry");
          const testParentThreadId = ThreadId.make("thread:delegate-disconnect-retry-parent");
          const dedupScope = makeResumeScope(testParentThreadId, "disconnect-retry");

          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            {
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () =>
                Effect.die("This test verifies committed command deduplication before execution."),
            },
          ]);
          const layerDatabase = SqlitePersistence.layerMemory;
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            {
              name: "mcp-delegate-disconnect-retry",
              runtimePolicyOverride: { cwd: workspaceRoot },
            },
            layerRegistry,
            { databaseLayer: layerDatabase, runEffectWorker: false },
          );
          const layerSettings = ServerSettings.layerTest({
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
            },
          });
          const layerThreads = ThreadManagementService.layer.pipe(
            Layer.provideMerge(layerOrchestrator),
            Layer.provide(
              LegacyV1ThreadImporter.layer.pipe(
                Layer.provide(layerOrchestrator),
                Layer.provide(layerDatabase),
              ),
            ),
            Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
            Layer.provideMerge(layerSettings),
          );
          const layerTest = OrchestratorMcpService.layer.pipe(
            Layer.provideMerge(layerThreads),
            Layer.provideMerge(configLayer),
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                layerRegistry,
                layerSettings,
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([readyCodexProvider()]),
                  refreshInstance: () => Effect.succeed([readyCodexProvider()]),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () =>
                    Effect.succeedSome({
                      id: testProjectId,
                      title: "Disconnect Retry Project",
                      workspaceRoot,
                    } as Project),
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  resolveCommit: () =>
                    Effect.succeed({ commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(testParentThreadId);

            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("disconnect-retry:parent:create"),
              threadId: testParentThreadId,
              projectId: testProjectId,
              title: "Disconnect retry parent",
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: workspaceRoot,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("disconnect-retry:parent:start"),
              threadId: testParentThreadId,
              messageId: MessageId.make("disconnect-retry:parent:message"),
              text: "Delegate work safely.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-dedup", text: "Dedup checklist item", status: "pending" }],
            });

            const request = {
              role: "implementation" as const,
              task: "Implement feature without duplicate subagents.",
              mode: "async" as const,
              checklistItemId: "item-dedup",
              clientRequestId: "disconnect-retry-same-key",
            };

            const first = yield* service.delegateTask(dedupScope, request);
            const persistedContext = yield* readTeamDelegatedTaskContext(
              scratchpadScope,
              first.taskId,
            );
            assert.isDefined(persistedContext?.commandId);
            const acceptedCommandId = CommandId.make(persistedContext!.commandId!);
            assert.isTrue(yield* threads.hasReceipt(acceptedCommandId));
            assert.equal(
              first.taskId,
              IdAllocator.derive.delegatedTaskNode({ commandId: acceptedCommandId }),
            );
            assert.equal(
              first.childThreadId,
              IdAllocator.derive.delegatedTaskThread({ commandId: acceptedCommandId }),
            );

            // Retry with the exact same clientRequestId as after a transient MCP disconnect.
            const retry = yield* service.delegateTask(dedupScope, request);
            assert.equal(retry.taskId, first.taskId);
            assert.equal(retry.childThreadId, first.childThreadId);

            const afterRetry = yield* orchestrator.getThreadProjection(testParentThreadId);
            assert.equal(afterRetry.subagents.length, 1);
            assert.equal(afterRetry.subagents[0]?.id, first.taskId);
            assert.equal(afterRetry.subagents[0]?.childThreadId, first.childThreadId);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items[0]?.status,
              "in_progress",
            );

            // A new clientRequestId creates a distinct subagent and child thread.
            const distinct = yield* service.delegateTask(dedupScope, {
              role: "implementation",
              task: "Second independent task.",
              mode: "async",
              clientRequestId: "disconnect-retry-new-key",
            });
            assert.notEqual(distinct.taskId, first.taskId);
            assert.notEqual(distinct.childThreadId, first.childThreadId);
            const afterDistinct = yield* orchestrator.getThreadProjection(testParentThreadId);
            assert.equal(afterDistinct.subagents.length, 2);
          }).pipe(Effect.provide(layerTest));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rolls back team registration and ignores rejected command receipts when delegated_task.request is rejected",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-delegate-rejected-receipt-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "ec-delegate-rejected-receipt-state-",
              }),
            ),
          );
          const testProjectId = ProjectId.make("project:delegate-rejected-receipt");
          const testParentThreadId = ThreadId.make("thread:delegate-rejected-receipt-parent");
          const missingAdapterInstanceId = ProviderInstanceId.make("codex-missing-adapter");
          const disabledInstanceId = ProviderInstanceId.make("codex-disabled");
          const rejectedScope = makeResumeScope(testParentThreadId, "rejected-receipt");

          const codexAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () =>
              Effect.die("This test verifies rejected command receipt handling before execution."),
          };
          const layerRegistry = Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
              list: () => Effect.succeed([codexInstanceId, missingAdapterInstanceId]),
              get: (instanceId) =>
                instanceId === codexInstanceId
                  ? Effect.succeed(codexAdapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId,
                      }),
                    ),
            }),
          );
          const providers: ReadonlyArray<ServerProvider> = [
            readyCodexProvider(),
            {
              ...readyCodexProvider(),
              instanceId: missingAdapterInstanceId,
            },
          ];
          const layerDatabase = SqlitePersistence.layerMemory;
          const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            {
              name: "mcp-delegate-rejected-receipt",
              runtimePolicyOverride: { cwd: workspaceRoot },
            },
            layerRegistry,
            { databaseLayer: layerDatabase, runEffectWorker: false },
          );
          const layerSettings = ServerSettings.layerTest({
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [missingAdapterInstanceId]: { driver: "codex", enabled: true },
              [disabledInstanceId]: { driver: "codex", enabled: false },
            },
          });
          const layerThreads = ThreadManagementService.layer.pipe(
            Layer.provideMerge(layerOrchestrator),
            Layer.provide(
              LegacyV1ThreadImporter.layer.pipe(
                Layer.provide(layerOrchestrator),
                Layer.provide(layerDatabase),
              ),
            ),
            Layer.provideMerge(layerReceipts),
            Layer.provideMerge(layerSettings),
          );
          const layerTest = OrchestratorMcpService.layer.pipe(
            Layer.provideMerge(layerThreads),
            Layer.provideMerge(configLayer),
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                layerRegistry,
                layerSettings,
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed(providers),
                  refreshInstance: () => Effect.succeed(providers),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () =>
                    Effect.succeedSome({
                      id: testProjectId,
                      title: "Rejected Receipt Project",
                      workspaceRoot,
                    } as Project),
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  resolveCommit: () =>
                    Effect.succeed({ commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const receiptStore = yield* CommandReceiptStore.CommandReceiptStoreV2;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(testParentThreadId);

            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("rejected-receipt:parent:create"),
              threadId: testParentThreadId,
              projectId: testProjectId,
              title: "Rejected receipt parent",
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: workspaceRoot,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("rejected-receipt:parent:start"),
              threadId: testParentThreadId,
              messageId: MessageId.make("rejected-receipt:parent:message"),
              text: "Delegate work against a missing adapter.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-rejected", text: "Rejected checklist item", status: "pending" }],
            });

            const rejectedRequest = {
              role: "implementation" as const,
              task: "Attempt delegation to an instance whose adapter lookup fails.",
              mode: "async" as const,
              target: {
                providerInstanceId: missingAdapterInstanceId,
                model: "gpt-5.4",
              },
              checklistItemId: "item-rejected",
              clientRequestId: "rejected-key-1",
            };
            const rejectedError = yield* service
              .delegateTask(rejectedScope, rejectedRequest)
              .pipe(Effect.flip);
            assert.equal(rejectedError.code, "orchestration_error");

            const rejectedCommandId = CommandId.make(
              `command:mcp:${encodeURIComponent(rejectedScope.requestNamespace)}:delegate-task:${encodeURIComponent("rejected-key-1")}`,
            );
            const storedRejectedReceipt = yield* receiptStore.getByCommandId(rejectedCommandId);
            assert.isTrue(Option.isSome(storedRejectedReceipt));
            if (Option.isSome(storedRejectedReceipt)) {
              assert.equal(storedRejectedReceipt.value.status, "rejected");
            }
            assert.isFalse(yield* threads.hasReceipt(rejectedCommandId));

            const afterRejectedChecklist = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(afterRejectedChecklist?.status, "pending");
            assert.isUndefined(afterRejectedChecklist?.claim);
            const afterRejectedContext = yield* readTeamDelegatedTaskContext(
              scratchpadScope,
              IdAllocator.derive.delegatedTaskNode({ commandId: rejectedCommandId }),
              rejectedCommandId,
            );
            assert.isUndefined(afterRejectedContext);

            const replayError = yield* service
              .delegateTask(rejectedScope, rejectedRequest)
              .pipe(Effect.flip);
            assert.equal(replayError.code, "orchestration_error");
            const afterReplayChecklist = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(afterReplayChecklist?.status, "pending");
            assert.isUndefined(afterReplayChecklist?.claim);
            const afterReplayContext = yield* readTeamDelegatedTaskContext(
              scratchpadScope,
              IdAllocator.derive.delegatedTaskNode({ commandId: rejectedCommandId }),
              rejectedCommandId,
            );
            assert.isUndefined(afterReplayContext);

            const accepted = yield* service.delegateTask(rejectedScope, {
              role: "implementation",
              task: "Retry delegation on a healthy provider adapter.",
              mode: "async",
              target: {
                providerInstanceId: codexInstanceId,
                model: "gpt-5.4",
              },
              checklistItemId: "item-rejected",
              clientRequestId: "retry-key-2",
            });
            const afterAccepted = yield* orchestrator.getThreadProjection(testParentThreadId);
            assert.equal(afterAccepted.subagents.length, 1);
            assert.equal(afterAccepted.subagents[0]?.id, accepted.taskId);
            const afterAcceptedChecklist = (yield* readTeamChecklist(scratchpadScope)).items[0];
            assert.equal(afterAcceptedChecklist?.status, "in_progress");

            const acceptedCommandId = CommandId.make(
              `command:mcp:${encodeURIComponent(rejectedScope.requestNamespace)}:delegate-task:${encodeURIComponent("retry-key-2")}`,
            );
            const disabledForRejected = yield* threads
              .assertProviderInstanceEnabled({
                projectId: testProjectId,
                commandId: rejectedCommandId,
                instanceId: disabledInstanceId,
              })
              .pipe(Effect.flip);
            assert.equal(disabledForRejected._tag, "ThreadManagementProviderInstanceDisabledError");
            yield* threads.assertProviderInstanceEnabled({
              projectId: testProjectId,
              commandId: acceptedCommandId,
              instanceId: disabledInstanceId,
            });
          }).pipe(Effect.provide(layerTest));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "suppresses phantom dirty-checkout receipt files and handoff pointers for read-only inspector, planner, and review tasks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-readonly-receipt-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-readonly-receipt-state-" }),
            ),
          );
          const parentThreadId = ThreadId.make("thread:mcp-readonly-receipt-parent");
          const projectId = ProjectId.make("project:mcp-readonly-receipt");
          const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
          const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

          const tasksRef = yield* Ref.make(
            new Map<
              NodeId,
              {
                readonly id: NodeId;
                readonly childThreadId: ThreadId;
                readonly prompt: string;
                readonly summary: string;
                readonly editedFile?: string;
                settled: boolean;
              }
            >(),
          );
          const dispatchedTasksRef = yield* Ref.make<Array<string>>([]);
          const gitDiffCallsRef = yield* Ref.make<Array<string>>([]);

          let nextChildOrdinal = 0;
          const scope = makeResumeScope(parentThreadId, "readonly-receipt");

          const buildChildProjection = (entry: {
            readonly id: NodeId;
            readonly childThreadId: ThreadId;
            readonly editedFile?: string;
            readonly settled: boolean;
          }) =>
            ({
              thread: {
                id: entry.childThreadId,
                projectId,
                title: "Read-only child",
                worktreePath: workspaceRoot,
                lineage: {
                  rootThreadId: parentThreadId,
                  parentThreadId,
                  relationshipToParent: "subagent",
                },
                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              },
              runs: [
                {
                  id: RunId.make(`run:${entry.id}`),
                  ordinal: 1,
                  delegatedTaskId: entry.id,
                  status: entry.settled ? "completed" : "running",
                  providerInstanceId: codexInstanceId,
                  modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                  requestedAt: DateTime.makeUnsafe(100),
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: entry.settled ? DateTime.makeUnsafe(200) : null,
                },
              ],
              contextTransfers: [],
              messages: [],
              subagents: [],
              providerThreads: [],
              providerTurns: [],
              nodes: [],
              runtimeRequests: [],
              turnItems: [
                {
                  id: `turn-item:read-${entry.id}`,
                  runId: RunId.make(`run:${entry.id}`),
                  type: "dynamic_tool",
                  status: "completed",
                  toolName: "ec_ws_read",
                  input: { path: "src/app.ts" },
                },
                ...(entry.editedFile === undefined
                  ? []
                  : [
                      {
                        id: `turn-item:edit-${entry.id}`,
                        runId: RunId.make(`run:${entry.id}`),
                        type: "file_change",
                        status: "completed",
                        path: entry.editedFile,
                      },
                    ]),
              ],
            }) as unknown as OrchestrationV2ThreadProjection;

          const makeParent = (
            entries: ReadonlyArray<{
              readonly id: NodeId;
              readonly childThreadId: ThreadId;
              readonly prompt: string;
              readonly summary: string;
              readonly editedFile?: string;
              readonly settled: boolean;
            }>,
          ) =>
            ({
              thread: {
                id: parentThreadId,
                projectId,
                title: "Parent",
                worktreePath: workspaceRoot,
                lineage: {
                  rootThreadId: parentThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              },
              runs: [
                {
                  id: parentRunId,
                  ordinal: 1,
                  status: "running",
                  rootNodeId: parentNodeId,
                  providerInstanceId: codexInstanceId,
                  modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                },
              ],
              contextTransfers: [],
              messages: [],
              subagents: entries.map((entry) => ({
                id: entry.id,
                threadId: parentThreadId,
                origin: "app_owned" as const,
                childThreadId: entry.childThreadId,
                providerInstanceId: codexInstanceId,
                driver: "codex",
                model: "gpt-5.4",
                prompt: entry.prompt,
                status: entry.settled ? ("completed" as const) : ("running" as const),
                result: entry.settled ? entry.summary : null,
                completionDelivery: entry.settled ? { state: "acknowledged" as const } : undefined,
              })),
              providerThreads: [],
              providerTurns: [],
              nodes: [],
              runtimeRequests: [],
              turnItems: [],
            }) as unknown as OrchestrationV2ThreadProjection;

          const getProjection = (threadId: ThreadId) =>
            Ref.get(tasksRef).pipe(
              Effect.map((tasks) => {
                if (threadId === parentThreadId) {
                  return makeParent([...tasks.values()]);
                }
                const match = [...tasks.values()].find((entry) => entry.childThreadId === threadId);
                if (match === undefined) {
                  throw new Error(`Unexpected threadId ${threadId}`);
                }
                return buildChildProjection(match);
              }),
            );

          const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)(
            {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (threadId) =>
                getProjection(threadId).pipe(
                  Effect.map((proj) => ({ ...liveThreadShell(threadId), ...proj.thread })),
                ),
              getThreadProjection: getProjection,
              getThreadRecords: (threadId) => getProjection(threadId),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    nextChildOrdinal += 1;
                    const id = NodeId.make(`node:mcp-readonly-task-${nextChildOrdinal}`);
                    const childThreadId = ThreadId.make(
                      `thread:mcp-readonly-child-${nextChildOrdinal}`,
                    );
                    yield* Ref.update(dispatchedTasksRef, (list) => [...list, command.task]);
                    yield* Ref.update(tasksRef, (map) => {
                      const next = new Map(map);
                      next.set(id, {
                        id,
                        childThreadId,
                        prompt: command.task,
                        summary: `Read-only findings #${nextChildOrdinal}`,
                        settled: false,
                      });
                      return next;
                    });
                    return {
                      sequence: nextChildOrdinal,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id,
                              threadId: parentThreadId,
                              origin: "app_owned",
                              childThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            },
          );

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            threadManagementLayer,
            ServerSettings.layerTest({
              agentRoleAssignments: {
                inspector: { instanceId: codexInstanceId, model: "gpt-5.4" },
                planner: { instanceId: codexInstanceId, model: "gpt-5.4" },
                reviewer: { instanceId: codexInstanceId, model: "gpt-5.4" },
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "Readonly Receipt Project",
                        workspaceRoot,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () => Effect.succeed({ commitSha: headSha }),
              execute: (input) =>
                Ref.update(gitDiffCallsRef, (calls) => [...calls, input.operation]).pipe(
                  Effect.as({
                    exitCode: 0,
                    stdout: input.args.includes("--numstat")
                      ? "12\t4\tdirty/uncommitted.ts\n"
                      : input.args.includes("ls-files")
                        ? "dirty/untracked.ts\n"
                        : "",
                    stderr: "",
                  } as never),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            const settledTaskIds: Array<NodeId> = [];

            for (const role of ["inspector", "planner", "review"] as const) {
              const delegated = yield* service.delegateTask(scope, {
                role,
                recordToScratchpad: { heading: `${role} findings`, author: role },
                task: `Inspect workspace for ${role}.`,
                mode: "async",
                clientRequestId: `req-readonly-${role}`,
              });
              yield* Ref.update(tasksRef, (map) => {
                const next = new Map(map);
                const existing = next.get(delegated.taskId)!;
                next.set(delegated.taskId, { ...existing, settled: true });
                return next;
              });
              const settled = yield* service.taskStatus(scope, delegated.taskId);
              assert.equal(settled.status, "completed");
              assert.isDefined(settled.receipt);
              assert.deepEqual(settled.receipt?.files, []);
              assert.equal(settled.receipt?.additions, 0);
              assert.equal(settled.receipt?.deletions, 0);
              settledTaskIds.push(delegated.taskId);
            }
            const receiptDiffCalls = (yield* Ref.get(gitDiffCallsRef)).filter(
              (op) => !op.startsWith("OrchestratorMcpService.reviewDiffFingerprint"),
            );
            assert.deepEqual(receiptDiffCalls, []);

            // Also seed a legacy persisted read-only receipt with phantom files to prove
            // loadHandoffContext strips them before emitting <handoff_context>.
            const inspectorTaskId = settledTaskIds[0]!;
            yield* recordTeamCompletionReceipt(scratchpadScope, {
              id: `rcpt_${inspectorTaskId}`,
              taskId: inspectorTaskId,
              childThreadId: ThreadId.make("thread:mcp-readonly-child-1"),
              ownerRole: "inspector",
              baseSha,
              headSha,
              root: workspaceRoot,
              files: ["dirty/phantom-legacy.ts"],
              additions: 99,
              deletions: 12,
              status: "passed",
              checks: [],
              completedAt: "2026-11-23T00:00:00.000Z",
            });

            yield* service.delegateTask(scope, {
              role: "implementation",
              handoffTaskIds: settledTaskIds,
              task: "Implement based on read-only findings.",
              mode: "async",
              clientRequestId: "req-coder-with-readonly-handoffs",
            });

            const dispatchedPrompts = yield* Ref.get(dispatchedTasksRef);
            const coderPrompt = dispatchedPrompts[dispatchedPrompts.length - 1]!;
            assert.include(coderPrompt, "<handoff_context");
            assert.notInclude(coderPrompt, "dirty/uncommitted.ts");
            assert.notInclude(coderPrompt, "dirty/untracked.ts");
            assert.notInclude(coderPrompt, "dirty/phantom-legacy.ts");
            assert.notInclude(coderPrompt, "\n- files:");

            // Conversely, if a read-only delegate actually emitted an edit turn item
            // (e.g., file_change) and recorded receipt files, loadHandoffContext must
            // keep those legitimate files instead of unconditionally stripping them.
            const editedReviewer = yield* service.delegateTask(scope, {
              role: "review",
              recordToScratchpad: { heading: "review with edit", author: "reviewer" },
              task: "Review and apply a tiny doc tweak.",
              mode: "async",
              clientRequestId: "req-readonly-review-with-edit",
            });
            yield* Ref.update(tasksRef, (map) => {
              const next = new Map(map);
              const existing = next.get(editedReviewer.taskId)!;
              next.set(editedReviewer.taskId, {
                ...existing,
                editedFile: "apps/server/src/real-edit.ts",
                settled: true,
              });
              return next;
            });
            const editedSettled = yield* service.taskStatus(scope, editedReviewer.taskId);
            assert.equal(editedSettled.status, "completed");
            const editedEntry = (yield* Ref.get(tasksRef)).get(editedReviewer.taskId)!;
            yield* recordTeamCompletionReceipt(scratchpadScope, {
              id: `rcpt_${editedReviewer.taskId}`,
              taskId: editedReviewer.taskId,
              childThreadId: editedEntry.childThreadId,
              ownerRole: "reviewer",
              baseSha,
              headSha,
              root: workspaceRoot,
              files: ["apps/server/src/real-edit.ts"],
              additions: 3,
              deletions: 1,
              status: "passed",
              checks: [],
              completedAt: "2026-11-23T00:00:01.000Z",
            });

            yield* service.delegateTask(scope, {
              role: "implementation",
              handoffTaskIds: [inspectorTaskId, editedReviewer.taskId],
              task: "Continue after mixed read-only handoffs.",
              mode: "async",
              clientRequestId: "req-coder-with-mixed-readonly-handoffs",
            });
            const latestPrompts = yield* Ref.get(dispatchedTasksRef);
            const mixedCoderPrompt = latestPrompts[latestPrompts.length - 1]!;
            assert.include(mixedCoderPrompt, "<handoff_context");
            assert.notInclude(mixedCoderPrompt, "dirty/phantom-legacy.ts");
            assert.include(mixedCoderPrompt, "- files: apps/server/src/real-edit.ts");
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces duplicate checklist assignment, maxParallelAgents, maxReviewRounds, UsageSaver budgets, capability validation, and telemetry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-w3d-orch-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-w3d-orch-state-" }),
            ),
          );
          const telemetryLayer = Layer.succeedContext(
            yield* Layer.build(ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive),
          );
          const parentThreadId = ThreadId.make("thread:w3d-orch-parent");
          const projectId = ProjectId.make("project:w3d-orch");
          const scope = makeResumeScope(parentThreadId, "w3d-orch");

          const tasksRef = yield* Ref.make<
            Array<{
              readonly id: NodeId;
              readonly childThreadId: ThreadId;
              readonly prompt: string;
              readonly title: string | null;
              status: "running" | "completed" | "failed" | "cancelled";
              readonly tokenBudget?:
                | {
                    readonly soft?: number | undefined;
                    readonly hard?: number | undefined;
                  }
                | undefined;
            }>
          >([]);
          const sessionReadyRef = yield* Ref.make(true);
          let nextOrdinal = 0;

          const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell => ({
            ...liveThreadShell(threadId),
            projectId,
            worktreePath: workspaceRoot,
            ...(threadId !== parentThreadId
              ? {
                  lineage: {
                    rootThreadId: parentThreadId,
                    parentThreadId,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });

          const threadManagementLayer = Layer.mock(
            ThreadManagementService.ThreadManagementService,
            {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
              cancelDelegatedTask: ({ taskId }) =>
                Ref.update(tasksRef, (list) =>
                  list.map((entry) =>
                    entry.id === taskId ? { ...entry, status: "cancelled" as const } : entry,
                  ),
                ).pipe(Effect.as({ sequence: 10, storedEvents: [] } as never)),
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  const all = yield* Ref.get(tasksRef);
                  if (threadId === parentThreadId) {
                    return {
                      ...idleThreadProjection(makeShell(parentThreadId)),
                      runs: [
                        {
                          id: RunId.make("run:w3d-parent"),
                          ordinal: 1,
                          status: "running",
                          rootNodeId: NodeId.make("node:w3d-parent-root"),
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      subagents: all.map((entry) => ({
                        id: entry.id,
                        threadId: parentThreadId,
                        origin: "app_owned",
                        childThreadId: entry.childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: entry.prompt,
                        title: entry.title,
                        status: entry.status,
                        ...(entry.tokenBudget === undefined
                          ? {}
                          : { tokenBudget: entry.tokenBudget }),
                        result: entry.status === "completed" ? "done" : null,
                      })),
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  const match = all.find((entry) => entry.childThreadId === threadId);
                  return {
                    ...idleThreadProjection(makeShell(threadId)),
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        ordinal: 1,
                        status: match?.status ?? "running",
                        delegatedTaskId: match?.id,
                        providerInstanceId: codexInstanceId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    nextOrdinal += 1;
                    const id = NodeId.make(`node:w3d-task-${nextOrdinal}`);
                    const childThreadId = ThreadId.make(`thread:w3d-child-${nextOrdinal}`);
                    yield* Ref.update(tasksRef, (list) => [
                      ...list,
                      {
                        id,
                        childThreadId,
                        prompt: command.task,
                        title: command.title ?? null,
                        status: "running" as const,
                        ...(command.tokenBudget === undefined
                          ? {}
                          : { tokenBudget: command.tokenBudget }),
                      },
                    ]);
                    return {
                      sequence: nextOrdinal,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id,
                              threadId: parentThreadId,
                              origin: "app_owned",
                              childThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              title: command.title ?? null,
                              status: "running",
                              ...(command.tokenBudget === undefined
                                ? {}
                                : { tokenBudget: command.tokenBudget }),
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            },
          );

          const adapterLayer = Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
              list: () => Effect.succeed([codexInstanceId]),
              get: () =>
                Effect.succeed({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  capabilities: CodexProviderCapabilitiesV2,
                } as never),
              getValidatedCapabilities: () =>
                Effect.gen(function* () {
                  const isReady = yield* Ref.get(sessionReadyRef);
                  return {
                    capabilities: CodexProviderCapabilitiesV2,
                    effectiveContextWindowTokens: 128_000,
                    isSessionReady: isReady,
                    degradationReasons: isReady ? [] : ["provider auth session expired"],
                    validatedAtRuntime: true,
                  };
                }),
            }),
          );

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            telemetryLayer,
            threadManagementLayer,
            ServerSettings.layerTest({
              usageSaver: {
                mode: "efficiency-first",
                preserveVerificationQuality: true,
              },
              adaptiveExecution: {
                ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
                orchestrationPolicy: {
                  ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
                  maxParallelAgents: 4,
                  maxReviewRounds: 2,
                },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            adapterLayer,
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Wave 3D Orch Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const monitor = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                { id: "item-w3d-1", text: "Implement wave 3d", status: "pending" },
                { id: "item-w3d-2", text: "Review wave 3d", status: "pending" },
              ],
            });

            // 1. Efficiency-first UsageSaver derives a tighter budget for implementer.
            const implTask = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-w3d-1",
              task: "Implement feature",
              mode: "async",
              clientRequestId: "w3d-impl-1",
            });
            assert.isDefined(implTask.tokenBudget?.hard);

            // 2. Duplicate concurrent assignment on active checklistItemId is rejected.
            const duplicate = yield* service
              .delegateTask(scope, {
                role: "implementation",
                checklistItemId: "item-w3d-1",
                task: "Duplicate assign",
                mode: "async",
                clientRequestId: "w3d-impl-dup",
              })
              .pipe(Effect.flip);
            assert.equal(duplicate.code, "invalid_request");
            assert.include(duplicate.message, "already assigned to active task");

            // 3. Second concurrent agent (review round #1) succeeds and preserves verification budget.
            const review1 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-w3d-2",
              task: "[security-reviewer] First security review pass",
              mode: "async",
              clientRequestId: "w3d-review-1",
            });
            assert.isDefined(review1.tokenBudget?.soft);
            assert.isUndefined(review1.tokenBudget?.hard);

            // 4. Third concurrent agent hits UsageSaver efficiency-first maxParallelAgentsCap (2).
            const overParallelCap = yield* service
              .delegateTask(scope, {
                role: "general",
                task: "Third parallel task exceeds efficiency-first cap",
                mode: "async",
                clientRequestId: "w3d-over-parallel",
              })
              .pipe(Effect.flip);
            assert.equal(overParallelCap.code, "invalid_request");
            assert.include(overParallelCap.message, "Maximum parallel delegated agents (2)");

            // Mark review1 completed so slot opens; run review round #2, then 3rd hits maxReviewRounds (2).
            yield* Ref.update(tasksRef, (list) =>
              list.map((entry) =>
                entry.id === review1.taskId ? { ...entry, status: "completed" as const } : entry,
              ),
            );
            const review2 = yield* service.delegateTask(scope, {
              role: "review",
              task: "Second review pass",
              mode: "async",
              clientRequestId: "w3d-review-2",
            });
            yield* Ref.update(tasksRef, (list) =>
              list.map((entry) =>
                entry.id === review2.taskId ? { ...entry, status: "completed" as const } : entry,
              ),
            );
            const review3 = yield* service
              .delegateTask(scope, {
                role: "review",
                task: "Third review pass should escalate",
                mode: "async",
                clientRequestId: "w3d-review-3",
              })
              .pipe(Effect.flip);
            assert.equal(review3.code, "invalid_request");
            assert.include(review3.message, "Maximum review rounds (2)");

            // 5. Capability validation rejects delegation when runtime session is not ready.
            yield* Ref.set(sessionReadyRef, false);
            const unready = yield* service
              .delegateTask(scope, {
                role: "general",
                task: "Should fail runtime readiness check",
                mode: "async",
                clientRequestId: "w3d-unready",
              })
              .pipe(Effect.flip);
            assert.equal(unready.code, "provider_unavailable");
            assert.include(unready.message, "provider auth session expired");
            yield* Ref.set(sessionReadyRef, true);

            // 6. Cancel implTask -> marks checklist failed + releases reservations -> resumeFromTaskId records recovery telemetry.
            yield* service.cancelTask(scope, { taskId: implTask.taskId });
            const failedCheck = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-w3d-1",
            );
            assert.equal(failedCheck?.status, "failed");
            assert.isDefined(failedCheck?.failureReason);

            const resumed = yield* service.delegateTask(scope, {
              role: "implementation",
              resumeFromTaskId: implTask.taskId,
              task: "Recover cancelled implementation",
              mode: "async",
              clientRequestId: "w3d-resume-1",
            });
            yield* service.taskStatus(scope, resumed.taskId);

            const telemetry = yield* monitor.getSnapshot(parentThreadId);
            assert.isTrue(telemetry.mcpToolCallCount >= 4);
            assert.isTrue(telemetry.agentCommunicationBytes > 0);
            assert.equal(telemetry.recoveryCount, 1);
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "excludes failed and cancelled review startup runs from Maximum review rounds cap while still enforcing completed and active rounds",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-review-rounds-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-review-rounds-state-" }),
            ),
          );
          const telemetryLayer = Layer.succeedContext(
            yield* Layer.build(ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive),
          );
          const parentThreadId = ThreadId.make("thread:review-rounds-parent");
          const projectId = ProjectId.make("project:review-rounds");
          const scope = makeResumeScope(parentThreadId, "review-rounds");

          const tasksRef = yield* Ref.make<
            Array<{
              readonly id: NodeId;
              readonly childThreadId: ThreadId;
              readonly prompt: string;
              readonly title: string | null;
              status: "running" | "completed" | "failed" | "cancelled";
            }>
          >([]);
          let nextOrdinal = 0;

          const makeShell = (threadId: ThreadId): OrchestrationV2ThreadShell => ({
            ...liveThreadShell(threadId),
            projectId,
            worktreePath: workspaceRoot,
            ...(threadId !== parentThreadId
              ? {
                  lineage: {
                    rootThreadId: parentThreadId,
                    parentThreadId,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });

          const threadManagementLayer = Layer.mock(
            ThreadManagementService.ThreadManagementService,
            {
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  const all = yield* Ref.get(tasksRef);
                  if (threadId === parentThreadId) {
                    return {
                      ...idleThreadProjection(makeShell(parentThreadId)),
                      runs: [
                        {
                          id: RunId.make("run:review-rounds-parent"),
                          ordinal: 1,
                          status: "running",
                          rootNodeId: NodeId.make("node:review-rounds-parent-root"),
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      subagents: all.map((entry) => ({
                        id: entry.id,
                        threadId: parentThreadId,
                        origin: "app_owned",
                        childThreadId: entry.childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: entry.prompt,
                        title: entry.title,
                        status: entry.status,
                        result: entry.status === "completed" ? "done" : null,
                      })),
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  const match = all.find((entry) => entry.childThreadId === threadId);
                  return {
                    ...idleThreadProjection(makeShell(threadId)),
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        ordinal: 1,
                        status: match?.status ?? "running",
                        delegatedTaskId: match?.id,
                        providerInstanceId: codexInstanceId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    nextOrdinal += 1;
                    const id = NodeId.make(`node:review-rounds-task-${nextOrdinal}`);
                    const childThreadId = ThreadId.make(
                      `thread:review-rounds-child-${nextOrdinal}`,
                    );
                    yield* Ref.update(tasksRef, (list) => [
                      ...list,
                      {
                        id,
                        childThreadId,
                        prompt: command.task,
                        title: command.title ?? null,
                        status: "running" as const,
                      },
                    ]);
                    return {
                      sequence: nextOrdinal,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: {
                              id,
                              threadId: parentThreadId,
                              origin: "app_owned",
                              childThreadId,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: command.task,
                              title: command.title ?? null,
                              status: "running",
                              result: null,
                            },
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            },
          );

          const adapterLayer = Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
              list: () => Effect.succeed([codexInstanceId]),
              get: () =>
                Effect.succeed({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  capabilities: CodexProviderCapabilitiesV2,
                } as never),
            }),
          );

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            telemetryLayer,
            threadManagementLayer,
            ServerSettings.layerTest({
              adaptiveExecution: {
                ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
                orchestrationPolicy: {
                  ...DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
                  maxParallelAgents: 4,
                  maxReviewRounds: 2,
                },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            adapterLayer,
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Review Rounds Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            // Failed startup attempt does not consume a review round.
            const failedAttempt = yield* service.delegateTask(scope, {
              role: "review",
              task: "Review startup failure attempt",
              mode: "async",
              clientRequestId: "rr-failed-1",
            });
            yield* Ref.update(tasksRef, (list) =>
              list.map((entry) =>
                entry.id === failedAttempt.taskId ? { ...entry, status: "failed" as const } : entry,
              ),
            );

            // Cancelled startup attempt does not consume a review round.
            const cancelledAttempt = yield* service.delegateTask(scope, {
              role: "review",
              task: "Review cancelled attempt",
              mode: "async",
              clientRequestId: "rr-cancelled-1",
            });
            yield* Ref.update(tasksRef, (list) =>
              list.map((entry) =>
                entry.id === cancelledAttempt.taskId
                  ? { ...entry, status: "cancelled" as const }
                  : entry,
              ),
            );

            // Round 1 (completed) succeeds despite prior failed + cancelled attempts.
            const round1 = yield* service.delegateTask(scope, {
              role: "review",
              task: "Review round 1",
              mode: "async",
              clientRequestId: "rr-completed-1",
            });
            yield* Ref.update(tasksRef, (list) =>
              list.map((entry) =>
                entry.id === round1.taskId ? { ...entry, status: "completed" as const } : entry,
              ),
            );

            // Round 2 (still active/running) succeeds.
            yield* service.delegateTask(scope, {
              role: "review",
              task: "Review round 2 active",
              mode: "async",
              clientRequestId: "rr-active-2",
            });

            // Round 3 hits Maximum review rounds (2) due to 1 completed + 1 active round.
            const round3 = yield* service
              .delegateTask(scope, {
                role: "review",
                task: "Review round 3 should escalate",
                mode: "async",
                clientRequestId: "rr-escalate-3",
              })
              .pipe(Effect.flip);
            assert.equal(round3.code, "invalid_request");
            assert.include(round3.message, "Maximum review rounds (2)");
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "pins clean 40-char baseSha onto checklistItemId before edits and preserves already-pinned baseSha",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-p5-basesha-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-p5-basesha-state-" }),
            ),
          );
          const parentThreadId = ThreadId.make("thread:p5-basesha-parent");
          const projectId = ProjectId.make("project:p5-basesha");
          const headSha = "1111111111111111111111111111111111111111";
          const existingPinnedSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
          const dispatchedBaseShasRef = yield* Ref.make<Array<string | undefined>>([]);
          const tasksRef = yield* Ref.make<Array<unknown>>([]);
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId).pipe(
            Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)),
          );
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [
              {
                id: "item-unpinned",
                text: "Implement unpinned slice",
                owner: "Coder",
                files: ["apps/server/src/a.ts"],
              },
              {
                id: "item-pinned",
                text: "Implement already-pinned slice",
                owner: "Coder",
                files: ["apps/server/src/b.ts"],
                baseSha: existingPinnedSha,
              },
            ],
          }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)));

          let nextOrdinal = 0;
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              cancelDelegatedTask: () => Effect.void,
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id),
                  projectId,
                  worktreePath: workspaceRoot,
                }),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((tasks) =>
                    threadId === parentThreadId
                      ? ({
                          thread: {
                            ...liveThreadShell(parentThreadId),
                            projectId,
                            worktreePath: workspaceRoot,
                          },
                          runs: [
                            {
                              id: RunId.make("run:p5-basesha-parent"),
                              ordinal: 1,
                              status: "running",
                              rootNodeId: NodeId.make("node:p5-basesha-root"),
                              providerInstanceId: codexInstanceId,
                              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                            },
                          ],
                          subagents: tasks,
                        } as unknown as OrchestrationV2ThreadProjection)
                      : idleThreadProjection(liveThreadShell(threadId)),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    const checklistAtDispatch = yield* readTeamChecklist(scratchpadScope).pipe(
                      Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)),
                      Effect.orDie,
                    );
                    const targetItemId = nextOrdinal === 0 ? "item-unpinned" : "item-pinned";
                    const itemAtDispatch = checklistAtDispatch.items.find(
                      (candidate) => candidate.id === targetItemId,
                    );
                    yield* Ref.update(dispatchedBaseShasRef, (list) => [
                      ...list,
                      itemAtDispatch?.baseSha,
                    ]);
                    nextOrdinal += 1;
                    const id = IdAllocator.derive.delegatedTaskNode({
                      commandId: command.commandId,
                    });
                    const childThreadId = IdAllocator.derive.delegatedTaskThread({
                      commandId: command.commandId,
                    });
                    const subagent = {
                      id,
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.update(tasksRef, (list) => [...list, subagent]);
                    return {
                      sequence: nextOrdinal,
                      storedEvents: [{ event: { type: "subagent.updated", payload: subagent } }],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "BaseSha Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () => Effect.succeed({ commitSha: headSha }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scope = makeResumeScope(parentThreadId, "p5-basesha");
            const task1 = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-unpinned",
              task: "Implement unpinned slice.",
              mode: "async",
              clientRequestId: "p5-basesha-1",
            });
            const task2 = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-pinned",
              task: "Implement already-pinned slice.",
              mode: "async",
              clientRequestId: "p5-basesha-2",
            });

            const observedAtDispatch = yield* Ref.get(dispatchedBaseShasRef);
            assert.deepEqual(observedAtDispatch, [headSha, existingPinnedSha]);

            const checklist = yield* readTeamChecklist(scratchpadScope);
            assert.equal(
              checklist.items.find((item) => item.id === "item-unpinned")?.baseSha,
              headSha,
            );
            assert.equal(
              checklist.items.find((item) => item.id === "item-pinned")?.baseSha,
              existingPinnedSha,
            );

            const ctx1 = yield* readTeamDelegatedTaskContext(scratchpadScope, task1.taskId);
            const ctx2 = yield* readTeamDelegatedTaskContext(scratchpadScope, task2.taskId);
            assert.equal(ctx1?.baseSha, headSha);
            assert.equal(ctx2?.baseSha, existingPinnedSha);
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects Coder delegation with invalid_request when checklist circuitBreakerTripped is true until Planner revises spec",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-p5-cb-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-p5-cb-state-" }),
            ),
          );
          const parentThreadId = ThreadId.make("thread:p5-cb-parent");
          const projectId = ProjectId.make("project:p5-cb");
          const headSha = "2222222222222222222222222222222222222222";
          const tasksRef = yield* Ref.make<Array<unknown>>([]);
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId).pipe(
            Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)),
          );
          yield* Effect.gen(function* () {
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-cb",
                  text: "Fix parser crash",
                  owner: "Coder",
                  files: ["apps/server/src/parser.ts"],
                  acceptanceCriteria: "Parser handles empty input",
                  verifyCmd: "vp test run apps/server/src/parser.test.ts",
                  baseSha: headSha,
                },
              ],
            });
            for (let attempt = 0; attempt < 3; attempt += 1) {
              yield* recordChecklistVerificationAttempt(scratchpadScope, {
                id: "item-cb",
                passed: false,
                rootErrorSignature: "TS2345: Argument of type 'undefined' is not assignable",
              });
            }
          }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)));

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              cancelDelegatedTask: () => Effect.void,
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id),
                  projectId,
                  worktreePath: workspaceRoot,
                }),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((tasks) =>
                    threadId === parentThreadId
                      ? ({
                          thread: {
                            ...liveThreadShell(parentThreadId),
                            projectId,
                            worktreePath: workspaceRoot,
                          },
                          runs: [
                            {
                              id: RunId.make("run:p5-cb-parent"),
                              ordinal: 1,
                              status: "running",
                              rootNodeId: NodeId.make("node:p5-cb-root"),
                              providerInstanceId: codexInstanceId,
                              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                            },
                          ],
                          subagents: tasks,
                        } as unknown as OrchestrationV2ThreadProjection)
                      : idleThreadProjection(liveThreadShell(threadId)),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    const id = IdAllocator.derive.delegatedTaskNode({
                      commandId: command.commandId,
                    });
                    const childThreadId = IdAllocator.derive.delegatedTaskThread({
                      commandId: command.commandId,
                    });
                    const subagent = {
                      id,
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.update(tasksRef, (list) => [...list, subagent]);
                    return {
                      sequence: 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: subagent } }],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "CircuitBreaker Project",
                  workspaceRoot,
                } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () => Effect.succeed({ commitSha: headSha }),
              execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scope = makeResumeScope(parentThreadId, "p5-cb");
            const trippedBefore = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-cb",
            );
            assert.equal(trippedBefore?.circuitBreakerTripped, true);
            assert.isDefined(trippedBefore?.circuitBreakerSummary);

            const blocked = yield* service
              .delegateTask(scope, {
                role: "implementation",
                checklistItemId: "item-cb",
                task: "Retry parser fix.",
                mode: "async",
                clientRequestId: "p5-cb-blocked",
              })
              .pipe(Effect.flip);
            assert.equal(blocked.code, "invalid_request");
            assert.include(blocked.message, "circuit breaker");
            assert.include(blocked.message, "Planner");
            assert.include(blocked.message, trippedBefore!.circuitBreakerSummary!);

            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update_item",
              id: "item-cb",
              acceptanceCriteria:
                "Parser handles empty and undefined input via Option.fromNullable",
            });
            const unblocked = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-cb",
              task: "Implement revised parser spec.",
              mode: "async",
              clientRequestId: "p5-cb-unblocked",
            });
            assert.isDefined(unblocked.taskId);
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "injects only Planner Spec, bounded raw git diff with ec_diff baseRef hint, and verification output for independentReviewer across recordToScratchpad set and unset",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-p5-rev-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-p5-rev-state-" }),
            ),
          );
          const parentThreadId = ThreadId.make("thread:p5-rev-parent");
          const projectId = ProjectId.make("project:p5-rev");
          const baseShaA = "3333333333333333333333333333333333333333";
          const headShaA = "4444444444444444444444444444444444444444";
          const baseShaB = "5555555555555555555555555555555555555555";
          const headShaB = "6666666666666666666666666666666666666666";
          const siblingWithScratchpadId = NodeId.make("node:p5-coder-with-sp");
          const siblingNoScratchpadId = NodeId.make("node:p5-coder-no-sp");
          const siblingThreadA = ThreadId.make("thread:p5-coder-child-a");
          const siblingThreadB = ThreadId.make("thread:p5-coder-child-b");
          const dispatchedPromptsRef = yield* Ref.make<Array<string>>([]);
          const dispatchedSubagentsRef = yield* Ref.make<Array<unknown>>([]);

          const largeDiffA = [
            "diff --git a/apps/server/src/in-scope.ts b/apps/server/src/in-scope.ts",
            "--- a/apps/server/src/in-scope.ts",
            "+++ b/apps/server/src/in-scope.ts",
            "@@ -1 +1,2 @@",
            "+export const inScopeFix = true;",
            "diff --git a/apps/server/src/out-of-scope.ts b/apps/server/src/out-of-scope.ts",
            "--- a/apps/server/src/out-of-scope.ts",
            "+++ b/apps/server/src/out-of-scope.ts",
            "@@ -1 +1,200 @@",
            ...Array.from(
              { length: 240 },
              (_, i) => `+const fillerLine${i} = "${"z".repeat(60)}";`,
            ),
          ].join("\n");
          const smallDiffB = [
            "diff --git a/apps/server/src/plain.ts b/apps/server/src/plain.ts",
            "--- a/apps/server/src/plain.ts",
            "+++ b/apps/server/src/plain.ts",
            "@@ -1 +1,2 @@",
            "+export const plainFix = 42;",
          ].join("\n");

          const scratchpadScope = yield* teamScratchpadScope(parentThreadId).pipe(
            Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)),
          );
          yield* Effect.gen(function* () {
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-rev-a",
                  text: "Implement isolated diff A",
                  owner: "Coder",
                  files: ["apps/server/src/in-scope.ts"],
                  acceptanceCriteria: "Only modify in-scope.ts and pass unit tests",
                  verifyCmd: "vp test run apps/server/src/in-scope.test.ts",
                  baseSha: baseShaA,
                },
                {
                  id: "item-rev-b",
                  text: "Implement isolated diff B",
                  owner: "Coder",
                  files: ["apps/server/src/**"],
                  acceptanceCriteria: "Export plainFix constant",
                  verifyCmd: "vp test run apps/server/src/plain.test.ts",
                  baseSha: baseShaB,
                },
              ],
            });
            yield* mutateTeamScratchpad(scratchpadScope, {
              action: "append",
              author: "Coder",
              heading: "Coder scratchpad prose",
              kind: "verified_fact",
              verified: true,
              note: "SCRATCHPAD_PROSE_MUST_NOT_LEAK_TO_REVIEWER",
            });
            yield* recordTeamDelegatedTaskContext(scratchpadScope, {
              taskId: siblingWithScratchpadId,
              childThreadId: siblingThreadA,
              commandId: "cmd:p5-coder-a",
              claimToken: "cmd:p5-coder-a",
              registrationState: "bound",
              checklistItemId: "item-rev-a",
              ownerRole: "coder",
              baseSha: baseShaA,
              root: workspaceRoot,
              recordToScratchpad: { heading: "Coder A report", author: "Coder" },
              scratchpadRecordedKey: "recorded-a",
            });
            yield* recordTeamDelegatedTaskContext(scratchpadScope, {
              taskId: siblingNoScratchpadId,
              childThreadId: siblingThreadB,
              commandId: "cmd:p5-coder-b",
              claimToken: "cmd:p5-coder-b",
              registrationState: "bound",
              checklistItemId: "item-rev-b",
              ownerRole: "coder",
              baseSha: baseShaB,
              root: workspaceRoot,
            });
            yield* recordTeamCompletionReceipt(scratchpadScope, {
              id: "rcpt_p5_a",
              taskId: siblingWithScratchpadId,
              childThreadId: siblingThreadA,
              checklistItemId: "item-rev-a",
              ownerRole: "coder",
              baseSha: baseShaA,
              headSha: headShaA,
              root: workspaceRoot,
              files: ["apps/server/src/in-scope.ts", "apps/server/src/out-of-scope.ts"],
              additions: 241,
              deletions: 0,
              status: "passed",
              checks: [
                {
                  source: "test",
                  exitCode: 0,
                  errorCount: 0,
                  warningCount: 0,
                  summary: "vp test run apps/server/src/in-scope.test.ts",
                },
              ],
              completedAt: "2026-11-24T12:00:00.000Z",
            });
            yield* recordTeamCompletionReceipt(scratchpadScope, {
              id: "rcpt_p5_b",
              taskId: siblingNoScratchpadId,
              childThreadId: siblingThreadB,
              checklistItemId: "item-rev-b",
              ownerRole: "coder",
              baseSha: baseShaB,
              headSha: headShaB,
              root: workspaceRoot,
              files: ["apps/server/src/plain.ts"],
              additions: 1,
              deletions: 0,
              status: "passed",
              checks: [
                {
                  source: "typecheck",
                  exitCode: 0,
                  errorCount: 0,
                  warningCount: 0,
                  summary: "vp run typecheck",
                },
              ],
              completedAt: "2026-11-24T12:01:00.000Z",
            });
          }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)));

          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              delegatedTaskResultPending: () => Effect.succeed(false),
              cancelDelegatedTask: () => Effect.void,
              listAppOwnedChildThreadIds: () => Effect.succeed([]),
              getThreadShell: (id) =>
                Effect.succeed({ ...liveThreadShell(id), projectId, worktreePath: workspaceRoot }),
              getThreadRecords: (threadId) =>
                Ref.get(dispatchedSubagentsRef).pipe(
                  Effect.map((dispatchedSubagents) =>
                    threadId === parentThreadId
                      ? ({
                          thread: {
                            ...liveThreadShell(parentThreadId),
                            projectId,
                            worktreePath: workspaceRoot,
                          },
                          runs: [
                            {
                              id: RunId.make("run:p5-rev-parent"),
                              ordinal: 1,
                              status: "running",
                              rootNodeId: NodeId.make("node:p5-rev-root"),
                              providerInstanceId: codexInstanceId,
                              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                            },
                          ],
                          subagents: [
                            {
                              id: siblingWithScratchpadId,
                              threadId: parentThreadId,
                              origin: "app_owned" as const,
                              childThreadId: siblingThreadA,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: taskPrompt({ role: "implementation", task: "Implement A" }),
                              status: "completed" as const,
                              result: "CODER_NARRATIVE_WITH_SCRATCHPAD_SECRET_DO_NOT_LEAK",
                              completionDelivery: { state: "acknowledged" as const },
                            },
                            {
                              id: siblingNoScratchpadId,
                              threadId: parentThreadId,
                              origin: "app_owned" as const,
                              childThreadId: siblingThreadB,
                              providerInstanceId: codexInstanceId,
                              driver: "codex",
                              model: "gpt-5.4",
                              prompt: taskPrompt({ role: "implementation", task: "Implement B" }),
                              status: "completed" as const,
                              result: "CODER_NARRATIVE_NO_SCRATCHPAD_SECRET_DO_NOT_LEAK",
                              completionDelivery: { state: "acknowledged" as const },
                            },
                            ...dispatchedSubagents,
                          ],
                        } as unknown as OrchestrationV2ThreadProjection)
                      : idleThreadProjection(liveThreadShell(threadId)),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "delegated_task.request") {
                    yield* Ref.update(dispatchedPromptsRef, (list) => [...list, command.task]);
                    const createdSubagent = {
                      id: IdAllocator.derive.delegatedTaskNode({
                        commandId: command.commandId,
                      }),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: IdAllocator.derive.delegatedTaskThread({
                        commandId: command.commandId,
                      }),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.update(dispatchedSubagentsRef, (list) => [...list, createdSubagent]);
                    return {
                      sequence: 1,
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: createdSubagent,
                          },
                        },
                      ],
                    } as never;
                  }
                  return { sequence: 99, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { reviewer: { instanceId: codexInstanceId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({ id: projectId, title: "Rev", workspaceRoot } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () => Effect.succeed({ commitSha: headShaB }),
              execute: (req) => {
                const args = req.args.join(" ");
                if (args.includes(baseShaA)) {
                  return Effect.succeed({ exitCode: 0, stdout: largeDiffA, stderr: "" } as never);
                }
                if (args.includes(baseShaB)) {
                  return Effect.succeed({ exitCode: 0, stdout: smallDiffB, stderr: "" } as never);
                }
                return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never);
              },
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scope = makeResumeScope(parentThreadId, "p5-rev");
            yield* service.delegateTask(scope, {
              role: "review",
              handoffTaskIds: [siblingWithScratchpadId, siblingNoScratchpadId],
              task: "Adversarially review both diffs.",
              mode: "async",
              clientRequestId: "p5-rev-1",
            });

            const prompts = yield* Ref.get(dispatchedPromptsRef);
            assert.equal(prompts.length, 1);
            const prompt = prompts[0]!;
            assert.notInclude(prompt, "CODER_NARRATIVE_WITH_SCRATCHPAD_SECRET_DO_NOT_LEAK");
            assert.notInclude(prompt, "CODER_NARRATIVE_NO_SCRATCHPAD_SECRET_DO_NOT_LEAK");
            assert.notInclude(prompt, "SCRATCHPAD_PROSE_MUST_NOT_LEAK_TO_REVIEWER");
            const handoffMatch = /<handoff_context\b[^>]*>([\s\S]*?)<\/handoff_context>/.exec(
              prompt,
            );
            assert.isNotNull(handoffMatch);
            assert.notInclude(handoffMatch![1]!, "ec_thread_read");
            assert.notInclude(prompt, "call ec_thread_read for full output");
            assert.notInclude(prompt, "Scratchpad:\n");
            assert.include(prompt, "item-rev-a");
            assert.include(prompt, "Only modify in-scope.ts and pass unit tests");
            assert.include(prompt, baseShaA);
            assert.include(prompt, "item-rev-b");
            assert.include(prompt, "Export plainFix constant");
            assert.include(prompt, baseShaB);
            assert.include(prompt, "diff --git a/apps/server/src/in-scope.ts");
            assert.include(prompt, "+export const inScopeFix = true;");
            assert.include(prompt, "diff --git a/apps/server/src/plain.ts");
            assert.include(prompt, "+export const plainFix = 42;");
            assert.include(prompt, `baseRef: "${baseShaA}"`);
            assert.include(prompt, "ec_diff");
            assert.include(prompt, "vp test run apps/server/src/in-scope.test.ts");
            assert.include(prompt, "vp run typecheck");
            assert.include(prompt, "outOfScopeFiles");
            assert.include(prompt, "apps/server/src/out-of-scope.ts");
            assert.notInclude(prompt, "outOfScopeFiles: [apps/server/src/plain.ts]");
          }).pipe(
            Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies))),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "blocks independentReviewer ec_thread_read on sibling Coder threads with capability_denied in service and handler",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-p5-read-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-p5-read-state-" }),
            ),
          );
          const parentThreadId = ThreadId.make("thread:p5-read-parent");
          const reviewerThreadId = ThreadId.make("thread:p5-read-reviewer");
          const coderSiblingThreadId = ThreadId.make("thread:p5-read-coder");
          const projectId = ProjectId.make("project:p5-read");
          const reviewerTaskId = NodeId.make("node:p5-read-reviewer-task");

          const parentShell = {
            ...liveThreadShell(parentThreadId),
            projectId,
            worktreePath: workspaceRoot,
          };
          const reviewerShell = {
            ...liveThreadShell(reviewerThreadId),
            projectId,
            worktreePath: workspaceRoot,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent" as const,
            },
          };
          const coderShell = {
            ...liveThreadShell(coderSiblingThreadId),
            projectId,
            worktreePath: workspaceRoot,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent" as const,
            },
          };
          const reviewerSubagent = {
            id: reviewerTaskId,
            threadId: parentThreadId,
            origin: "app_owned" as const,
            childThreadId: reviewerThreadId,
            providerInstanceId: codexInstanceId,
            driver: "codex",
            model: "gpt-5.4",
            prompt: taskPrompt({ role: "review", task: "Audit the Coder diff." }),
            status: "running" as const,
            result: null,
          };

          const baseDeps = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configLayer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(
                  id === reviewerThreadId
                    ? reviewerShell
                    : id === coderSiblingThreadId
                      ? coderShell
                      : parentShell,
                ),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? ({
                        ...idleThreadProjection(parentShell),
                        thread: parentShell,
                        subagents: [reviewerSubagent],
                      } as unknown as OrchestrationV2ThreadProjection)
                    : threadId === reviewerThreadId
                      ? ({
                          ...idleThreadProjection(reviewerShell),
                          thread: reviewerShell,
                        } as unknown as OrchestrationV2ThreadProjection)
                      : ({
                          ...idleThreadProjection(coderShell),
                          thread: coderShell,
                        } as unknown as OrchestrationV2ThreadProjection),
                ),
              getProjectThreadRecords: (input) =>
                Effect.succeed({
                  ...idleThreadProjection(
                    input.threadId === coderSiblingThreadId ? coderShell : parentShell,
                  ),
                  thread: input.threadId === coderSiblingThreadId ? coderShell : parentShell,
                } as unknown as OrchestrationV2ThreadProjection),
              getRunCount: () => Effect.succeed(0),
              getTimelinePage: () =>
                Effect.succeed({
                  items: [],
                  totalItems: 0,
                  nextPosition: null,
                  earlierPosition: null,
                  hasMore: false,
                  hasEarlier: false,
                }),
            }),
            ServerSettings.layerTest({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([readyCodexProvider()]),
              refreshInstance: () => Effect.succeed([readyCodexProvider()]),
            }),
            singleCodexAdapterLayer(),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({ id: projectId, title: "Read", workspaceRoot } as Project),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
            Layer.mock(PeerLinks.PeerLinks)({}),
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          );
          const serviceLayer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(baseDeps));
          const handlersLayer = McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer).pipe(
            Layer.provideMerge(serviceLayer),
          );

          const reviewerScope = makeResumeScope(reviewerThreadId, "p5-reviewer");
          const parentScope = makeResumeScope(parentThreadId, "p5-parent");

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const serviceDenied = yield* service
              .readThread(reviewerScope, { threadId: coderSiblingThreadId })
              .pipe(Effect.flip);
            assert.equal(serviceDenied.code, "capability_denied");
            assert.include(serviceDenied.message, "ec_checklist");
            assert.include(serviceDenied.message, "ec_diff");
            assert.include(serviceDenied.message, "ec_verify");

            const toolkit = yield* OrchestratorToolkit;
            const handlerParts = yield* toolkit
              .handle("ec_thread_read", { threadId: coderSiblingThreadId })
              .pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.provideService(McpInvocationContext.McpInvocationContext, reviewerScope),
                Effect.result,
              );
            const handlerFailure = Result.isFailure(handlerParts)
              ? handlerParts.failure
              : (() => {
                  const last = handlerParts.success.at(-1);
                  assert.isDefined(last);
                  assert.equal(last!.isFailure, true);
                  return last!.result;
                })();
            assert.equal((handlerFailure as { readonly code?: string }).code, "capability_denied");
            assert.include(
              (handlerFailure as { readonly message?: string }).message ?? "",
              "ec_checklist",
            );
            assert.include(
              (handlerFailure as { readonly message?: string }).message ?? "",
              "ec_diff",
            );
            assert.include(
              (handlerFailure as { readonly message?: string }).message ?? "",
              "ec_verify",
            );

            // Parent orchestrator thread can still read the Coder thread normally.
            const parentRead = yield* service.readThread(parentScope, {
              threadId: coderSiblingThreadId,
            });
            assert.equal(parentRead.thread.threadId, coderSiblingThreadId);
          }).pipe(Effect.provide(handlersLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("OrchestratorMcpService review attachment, receipt ordering, and TDD red-to-green checks", () => {
  const parentThreadId = ThreadId.make("thread:rev-attach-parent");
  const parentRunId = RunId.make("run:rev-attach-parent");
  const parentNodeId = NodeId.make("node:rev-attach-root");
  const projectId = ProjectId.make("project:rev-attach");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:rev-attach"),
    requestNamespace: "provider-session:rev-attach",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:rev-attach",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const readyCodexProvider = (): ServerProvider => ({
    instanceId: codexInstanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-15T12:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["approval-required", "auto", "full-access"],
  });

  const setupHarness = (
    workspaceRoot: string,
    configLayer: Layer.Layer<ServerConfig.ServerConfig>,
  ) =>
    Effect.gen(function* () {
      const parentShell = {
        ...liveThreadShell(parentThreadId),
        projectId,
        worktreePath: workspaceRoot,
      };
      interface MockTask {
        readonly id: NodeId;
        readonly childThreadId: ThreadId;
        readonly prompt: string;
        readonly title: string | null;
        readonly status: "running" | "completed" | "failed";
        readonly result: string | null;
        readonly runs?: ReadonlyArray<{
          readonly id: RunId;
          readonly status: "running" | "completed" | "failed";
        }>;
        readonly turnItems: ReadonlyArray<Record<string, unknown>>;
      }
      const tasksRef = yield* Ref.make<ReadonlyMap<NodeId, MockTask>>(new Map());
      const domainEventsQueue = yield* Queue.unbounded<OrchestrationV2StoredEvent["event"]>();
      const settledBarrierGate = yield* Ref.make<Deferred.Deferred<void> | null>(null);
      let seq = 0;
      let diffTag = "v1";

      const deps = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        configLayer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          cancelDelegatedTask: () => Effect.void,
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          streamDomainEvents: Stream.fromQueue(domainEventsQueue).pipe(
            Stream.tap((event) =>
              event.type === "run.updated"
                ? Ref.get(settledBarrierGate).pipe(
                    Effect.flatMap((gate) =>
                      gate === null
                        ? Effect.void
                        : Deferred.succeed(gate, void 0).pipe(Effect.asVoid),
                    ),
                  )
                : Effect.void,
            ),
          ),
          getThreadShell: (id) =>
            Effect.succeed({
              ...liveThreadShell(id),
              projectId,
              worktreePath: workspaceRoot,
              ...(id === parentThreadId
                ? {}
                : {
                    lineage: {
                      rootThreadId: parentThreadId,
                      parentThreadId,
                      relationshipToParent: "subagent" as const,
                    },
                  }),
            }),
          getThreadRecords: (threadId) =>
            Ref.get(tasksRef).pipe(
              Effect.map((tasks) => {
                if (threadId === parentThreadId) {
                  return {
                    ...idleThreadProjection(parentShell),
                    thread: parentShell,
                    runs: [
                      {
                        id: parentRunId,
                        ordinal: 1,
                        status: "running",
                        rootNodeId: parentNodeId,
                        providerInstanceId: codexInstanceId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                    subagents: [...tasks.values()].map((entry) => ({
                      id: entry.id,
                      threadId: parentThreadId,
                      runId: parentRunId,
                      parentNodeId,
                      origin: "app_owned" as const,
                      childThreadId: entry.childThreadId,
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: entry.prompt,
                      title: entry.title,
                      status: entry.status,
                      result: entry.result,
                      startedAt: DateTime.makeUnsafe(100),
                      completedAt: entry.status === "running" ? null : DateTime.makeUnsafe(250),
                      updatedAt: DateTime.makeUnsafe(250),
                    })),
                  } as unknown as OrchestrationV2ThreadProjection;
                }
                const matching = [...tasks.values()].find((t) => t.childThreadId === threadId);
                return {
                  ...idleThreadProjection(liveThreadShell(threadId)),
                  thread: {
                    ...liveThreadShell(threadId),
                    projectId,
                    worktreePath: workspaceRoot,
                    lineage: {
                      rootThreadId: parentThreadId,
                      parentThreadId,
                      relationshipToParent: "subagent" as const,
                    },
                  },
                  runs:
                    matching === undefined
                      ? []
                      : matching.runs !== undefined
                        ? matching.runs.map((run, index) => ({
                            id: run.id,
                            ordinal: index + 1,
                            delegatedTaskId: matching.id,
                            status: run.status,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                            requestedAt: DateTime.makeUnsafe(100 + index * 100),
                            startedAt: DateTime.makeUnsafe(100 + index * 100),
                            completedAt:
                              run.status === "running"
                                ? null
                                : DateTime.makeUnsafe(250 + index * 100),
                          }))
                        : [
                            {
                              id: RunId.make(`run:${matching.id}`),
                              ordinal: 1,
                              delegatedTaskId: matching.id,
                              status: matching.status,
                              providerInstanceId: codexInstanceId,
                              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                              requestedAt: DateTime.makeUnsafe(100),
                              startedAt: DateTime.makeUnsafe(100),
                              completedAt:
                                matching.status === "running" ? null : DateTime.makeUnsafe(250),
                            },
                          ],
                  turnItems: matching?.turnItems ?? [],
                } as unknown as OrchestrationV2ThreadProjection;
              }),
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "delegated_task.request") {
                return { sequence: 1, storedEvents: [] } as never;
              }
              seq += 1;
              const id = IdAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
              const childThreadId = IdAllocator.derive.delegatedTaskThread({
                commandId: command.commandId,
              });
              const created = {
                id,
                childThreadId,
                prompt: command.task,
                title: command.title ?? null,
                status: "running" as const,
                result: null,
                turnItems: [],
              };
              yield* Ref.update(tasksRef, (map) => {
                const next = new Map(map);
                next.set(id, created);
                return next;
              });
              return {
                sequence: seq,
                storedEvents: [
                  {
                    event: {
                      type: "subagent.updated",
                      payload: {
                        id,
                        threadId: parentThreadId,
                        origin: "app_owned",
                        childThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: command.task,
                        title: command.title ?? null,
                        status: "running",
                        result: null,
                      },
                    },
                  },
                ],
              } as never;
            }),
        }),
        ServerSettings.layerTest({
          agentRoleAssignments: {
            coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
            reviewer: { instanceId: codexInstanceId, model: "gpt-5.4" },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([readyCodexProvider()]),
          refreshInstance: () => Effect.succeed([readyCodexProvider()]),
        }),
        Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([codexInstanceId]),
            get: () =>
              Effect.succeed({
                instanceId: codexInstanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"]),
          }),
        ),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Review Attach Project",
              workspaceRoot,
            } as Project),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveCommit: () =>
            Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
          execute: (req) =>
            Effect.sync(() => {
              if (req.args.includes("status")) {
                return { exitCode: 0, stdout: ` M src/${diffTag}.ts\0`, stderr: "" } as never;
              }
              return {
                exitCode: 0,
                stdout: `diff --git a/${diffTag}\n+${diffTag}\n`,
                stderr: "",
              } as never;
            }),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      return {
        layer: OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps)),
        setDiffTag: (next: string) => {
          diffTag = next;
        },
        settleTask: (
          taskId: NodeId,
          update: {
            readonly status: "completed" | "failed";
            readonly result: string | null;
            readonly runs?: ReadonlyArray<{
              readonly id: RunId;
              readonly status: "running" | "completed" | "failed";
            }>;
            readonly turnItems?: ReadonlyArray<Record<string, unknown>>;
          },
        ) =>
          Ref.update(tasksRef, (map) => {
            const current = map.get(taskId);
            if (current === undefined) return map;
            const next = new Map(map);
            next.set(taskId, {
              ...current,
              status: update.status,
              result: update.result,
              ...(update.runs === undefined ? {} : { runs: update.runs }),
              turnItems: update.turnItems ?? [],
            });
            return next;
          }),
        emitCompletedSubagentEventAndDrain: (taskId: NodeId) =>
          Effect.gen(function* () {
            const task = (yield* Ref.get(tasksRef)).get(taskId);
            assert.isDefined(task);
            const gate = yield* Deferred.make<void>();
            yield* Ref.set(settledBarrierGate, gate);
            yield* Queue.offer(domainEventsQueue, {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: {
                id: task!.id,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId,
                origin: "app_owned",
                childThreadId: task!.childThreadId,
                providerInstanceId: codexInstanceId,
                driver: "codex",
                model: "gpt-5.4",
                prompt: task!.prompt,
                title: task!.title,
                status: task!.status,
                result: task!.result,
                startedAt: DateTime.makeUnsafe(100),
                completedAt: DateTime.makeUnsafe(250),
                updatedAt: DateTime.makeUnsafe(250),
              },
            } as unknown as OrchestrationV2StoredEvent["event"]);
            yield* Queue.offer(domainEventsQueue, {
              type: "run.updated",
              threadId: parentThreadId,
              payload: {
                id: parentRunId,
                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            } as unknown as OrchestrationV2StoredEvent["event"]);
            yield* Deferred.await(gate);
            yield* Ref.set(settledBarrierGate, null);
          }),
      };
    });

  it.effect(
    "allows review attachment on pending, in_progress, and completed items without overwriting owner/claim and guards crashed reviewer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-rev-attach-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-rev-attach-state-" }),
            ),
          );
          const harness = yield* setupHarness(workspaceRoot, configLayer);

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-pending",
                  text: "Pending review target",
                  status: "pending",
                  owner: "implementation",
                },
                {
                  id: "item-active",
                  text: "In progress item",
                  status: "pending",
                  owner: "implementation",
                },
                { id: "item-done", text: "Completed item", status: "completed", owner: "Coder" },
                { id: "item-blocked", text: "Blocked item", status: "blocked" },
                { id: "item-failed", text: "Failed item", status: "failed" },
                { id: "item-tripped", text: "Tripped item", status: "pending" },
              ],
            });
            yield* claimChecklistItemForDelegation(scratchpadScope, {
              id: "item-active",
              claimToken: "coder-claim-1",
            });
            for (let i = 0; i < 3; i += 1) {
              yield* recordChecklistVerificationAttempt(scratchpadScope, {
                id: "item-tripped",
                passed: false,
                rootErrorSignature: "fatal error",
              });
            }

            const blockedErr = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-blocked",
                task: "Review blocked",
              })
              .pipe(Effect.flip);
            assert.equal(blockedErr.code, "invalid_request");

            const failedErr = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-failed",
                task: "Review failed",
              })
              .pipe(Effect.flip);
            assert.equal(failedErr.code, "invalid_request");

            const trippedErr = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-tripped",
                task: "Review tripped",
              })
              .pipe(Effect.flip);
            assert.equal(trippedErr.code, "invalid_request");

            const revPending = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-pending",
              task: "Review pending item",
              mode: "async",
              clientRequestId: "rev-pending",
            });
            const revActive = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-active",
              task: "Review active item",
              mode: "async",
              clientRequestId: "rev-active",
            });
            const revDone = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-done",
              task: "Review completed item",
              mode: "async",
              clientRequestId: "rev-done",
            });

            const checklistAfterAttach = (yield* readTeamChecklist(scratchpadScope)).items;
            const pendingAfter = checklistAfterAttach.find((i) => i.id === "item-pending");
            const activeAfter = checklistAfterAttach.find((i) => i.id === "item-active");
            const doneAfter = checklistAfterAttach.find((i) => i.id === "item-done");
            assert.equal(pendingAfter?.status, "pending");
            assert.equal(pendingAfter?.owner, "implementation");
            assert.isUndefined(pendingAfter?.claim);

            assert.equal(activeAfter?.status, "in_progress");
            assert.equal(activeAfter?.owner, "implementation");
            assert.equal(activeAfter?.claim, "coder-claim-1");

            assert.equal(doneAfter?.status, "completed");
            assert.equal(doneAfter?.owner, "Coder");
            assert.isUndefined(doneAfter?.claim);

            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update_item",
              id: "item-active",
              claim: null,
            });
            yield* harness.settleTask(revActive.taskId, {
              status: "failed",
              result: "Reviewer crashed",
            });
            yield* service.taskStatus(scope, revActive.taskId);
            const activeAfterCrash = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (i) => i.id === "item-active",
            );
            assert.equal(activeAfterCrash?.status, "in_progress");
            assert.isString(revPending.taskId);
            assert.isString(revDone.taskId);
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "finalizes receipt before settlement, gates completion on review PASS and passing receipt, and requires independent_review for Coder completion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-rev-order-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-rev-order-state-" }),
            ),
          );
          const harness = yield* setupHarness(workspaceRoot, configLayer);

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-order", text: "Implement and review", status: "pending" }],
            });

            const coderTask = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-order",
              task: "Implement feature",
              mode: "async",
              clientRequestId: "order-coder",
            });
            yield* harness.settleTask(coderTask.taskId, {
              status: "completed",
              result: "Implemented item.",
              turnItems: [
                {
                  id: "ti:coder-test",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/a.test.ts",
                  output: "Tests  1 passed (1)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(110),
                  completedAt: DateTime.makeUnsafe(200),
                },
              ],
            });
            yield* service.taskStatus(scope, coderTask.taskId);
            const afterCoder = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (i) => i.id === "item-order",
            );
            assert.equal(afterCoder?.status, "in_progress");
            assert.isUndefined(afterCoder?.claim);

            const revBadReceipt = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-order",
              task: "Review pass 1",
              mode: "async",
              clientRequestId: "order-rev-bad-rcpt",
            });
            yield* harness.settleTask(revBadReceipt.taskId, {
              status: "completed",
              result: "PASS\nAll good.",
              turnItems: [
                {
                  id: "ti:rev-bad-test",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/a.test.ts",
                  output: "Tests  1 failed (1)\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(110),
                  completedAt: DateTime.makeUnsafe(200),
                },
              ],
            });
            yield* service.taskStatus(scope, revBadReceipt.taskId);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find((i) => i.id === "item-order")
                ?.status,
              "in_progress",
            );

            const revFail = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-order",
              task: "Review pass 2",
              mode: "async",
              clientRequestId: "order-rev-fail",
            });
            yield* harness.settleTask(revFail.taskId, {
              status: "completed",
              result: "Verdict: FAIL\n- Missing edge test.",
            });
            yield* service.taskStatus(scope, revFail.taskId);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find((i) => i.id === "item-order")
                ?.status,
              "in_progress",
            );

            harness.setDiffTag("v2");
            const revPass = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-order",
              task: "Review pass 3",
              mode: "async",
              clientRequestId: "order-rev-pass",
            });
            yield* harness.settleTask(revPass.taskId, {
              status: "completed",
              result: "PASS\nVerified diff and tests.",
              turnItems: [
                {
                  id: "ti:rev-pass-test",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/a.test.ts",
                  output: "Tests  1 passed (1)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(110),
                  completedAt: DateTime.makeUnsafe(200),
                },
              ],
            });
            yield* service.taskStatus(scope, revPass.taskId);
            const afterPass = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (i) => i.id === "item-order",
            );
            assert.equal(afterPass?.status, "completed");
            assert.isTrue(
              afterPass?.verificationEvidence?.some(
                (e) => e.kind === "independent_review" && e.passed === true,
              ) ?? false,
            );
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "aggregates TDD red-to-green receipt checks by latest execution and post-edit epoch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tdd-rcpt-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-tdd-rcpt-state-" }),
            ),
          );
          const harness = yield* setupHarness(workspaceRoot, configLayer);

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            const t1 = yield* service.delegateTask(scope, {
              role: "implementation",
              task: "TDD red-to-green",
              mode: "async",
              clientRequestId: "tdd-1",
            });
            yield* harness.settleTask(t1.taskId, {
              status: "completed",
              result: "Fixed via TDD.",
              turnItems: [
                {
                  id: "ti:1-red",
                  type: "command_execution",
                  status: "completed",
                  input: 'vp test run src/foo.test.ts -t "red case"',
                  output: "Tests  1 failed (1)\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: DateTime.makeUnsafe(120),
                },
                {
                  id: "ti:1-edit",
                  type: "dynamic_tool",
                  status: "completed",
                  toolName: "ec_ws_replace",
                  input: { path: "src/foo.ts" },
                },
                {
                  id: "ti:1-green",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/foo.test.ts",
                  output: "Tests  2 passed (2)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(150),
                  completedAt: DateTime.makeUnsafe(180),
                },
              ],
            });
            const s1 = yield* service.taskStatus(scope, t1.taskId);
            assert.equal(s1.receipt?.status, "passed");
            assert.equal(s1.receipt?.checks.length, 1);
            assert.equal(s1.receipt?.checks[0]?.exitCode, 0);

            const t2 = yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Green to red regression",
              mode: "async",
              clientRequestId: "tdd-2",
            });
            yield* harness.settleTask(t2.taskId, {
              status: "completed",
              result: "Regressed.",
              turnItems: [
                {
                  id: "ti:2-green",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/foo.test.ts",
                  output: "Tests  2 passed (2)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: DateTime.makeUnsafe(120),
                },
                {
                  id: "ti:2-edit",
                  type: "file_change",
                  fileName: "src/foo.ts",
                },
                {
                  id: "ti:2-red",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/foo.test.ts",
                  output: "Tests  1 failed (1)\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(150),
                  completedAt: DateTime.makeUnsafe(180),
                },
              ],
            });
            assert.equal((yield* service.taskStatus(scope, t2.taskId)).receipt?.status, "failed");

            const t3 = yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Pre-edit lint failure superseded by post-edit passing test",
              mode: "async",
              clientRequestId: "tdd-3",
            });
            yield* harness.settleTask(t3.taskId, {
              status: "completed",
              result: "Tests pass.",
              turnItems: [
                {
                  id: "ti:3-lint-fail",
                  type: "command_execution",
                  status: "completed",
                  input: "vp run lint",
                  output: "Found 1 error.\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: DateTime.makeUnsafe(120),
                },
                {
                  id: "ti:3-edit",
                  type: "file_change",
                  fileName: "src/foo.ts",
                },
                {
                  id: "ti:3-test-pass",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/foo.test.ts",
                  output: "Tests  2 passed (2)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(150),
                  completedAt: DateTime.makeUnsafe(180),
                },
              ],
            });
            const s3 = yield* service.taskStatus(scope, t3.taskId);
            assert.equal(s3.receipt?.status, "passed");
            assert.deepEqual(
              s3.receipt?.checks.map((check) => check.exitCode),
              [1, 0],
            );

            const t4 = yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Same epoch retry test passes",
              mode: "async",
              clientRequestId: "tdd-4",
            });
            yield* harness.settleTask(t4.taskId, {
              status: "completed",
              result: "Retry passed.",
              turnItems: [
                {
                  id: "ti:4-a-fail",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/a.test.ts",
                  output: "Tests  1 failed (1)\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: DateTime.makeUnsafe(120),
                },
                {
                  id: "ti:4-b-pass",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/b.test.ts",
                  output: "Tests  1 passed (1)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(130),
                  completedAt: DateTime.makeUnsafe(150),
                },
              ],
            });
            const s4 = yield* service.taskStatus(scope, t4.taskId);
            assert.equal(s4.receipt?.status, "passed");
            assert.deepEqual(
              s4.receipt?.checks.map((check) => check.exitCode),
              [1, 0],
            );

            const t4CrossSource = yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Same epoch cross-source failure stays failed",
              mode: "async",
              clientRequestId: "tdd-4-cross-source",
            });
            yield* harness.settleTask(t4CrossSource.taskId, {
              status: "completed",
              result: "Tests pass but lint failed in same epoch.",
              turnItems: [
                {
                  id: "ti:4c-lint-fail",
                  type: "command_execution",
                  status: "completed",
                  input: "vp run lint",
                  output: "Found 1 error.\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: DateTime.makeUnsafe(120),
                },
                {
                  id: "ti:4c-test-pass",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/b.test.ts",
                  output: "Tests  1 passed (1)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(130),
                  completedAt: DateTime.makeUnsafe(150),
                },
              ],
            });
            const s4CrossSource = yield* service.taskStatus(scope, t4CrossSource.taskId);
            assert.equal(s4CrossSource.receipt?.status, "failed");
            assert.deepEqual(
              s4CrossSource.receipt?.checks.map((check) => check.exitCode),
              [1, 0],
            );

            // Finding #6: Single-underscore MCP edit tools (e.g. mcp_eccode_ec_ws_replace,
            // mcp_filesystem_edit_file, mcp_filesystem_write_file) advance editEpoch so post-edit
            // passing tests supersede prior red checks, while read tools do not.
            for (const [idx, editToolName] of [
              "mcp_eccode_ec_ws_replace",
              "mcp_filesystem_edit_file",
              "mcp_filesystem_write_file",
            ].entries()) {
              const editTask = yield* service.delegateTask(scope, {
                role: "implementation",
                task: `TDD with ${editToolName}`,
                mode: "async",
                clientRequestId: `tdd-single-underscore-${idx}`,
              });
              yield* harness.settleTask(editTask.taskId, {
                status: "completed",
                result: `Fixed using ${editToolName}.`,
                turnItems: [
                  {
                    id: `ti:su-red-${idx}`,
                    type: "command_execution",
                    status: "completed",
                    input: 'vp test run src/foo.test.ts -t "red"',
                    output: "Tests  1 failed (1)\n",
                    exitCode: 1,
                    startedAt: DateTime.makeUnsafe(100),
                    completedAt: DateTime.makeUnsafe(120),
                  },
                  {
                    id: `ti:su-edit-${idx}`,
                    type: "dynamic_tool",
                    status: "completed",
                    toolName: editToolName,
                    input: { path: "src/foo.ts" },
                  },
                  {
                    id: `ti:su-green-${idx}`,
                    type: "command_execution",
                    status: "completed",
                    input: "vp test run src/foo.test.ts",
                    output: "Tests  2 passed (2)\n",
                    exitCode: 0,
                    startedAt: DateTime.makeUnsafe(150),
                    completedAt: DateTime.makeUnsafe(180),
                  },
                ],
              });
              const status = yield* service.taskStatus(scope, editTask.taskId);
              assert.equal(status.receipt?.status, "passed");
              assert.equal(status.receipt?.checks.length, 1);
              assert.equal(status.receipt?.checks[0]?.exitCode, 0);
            }

            const readOnlyToolTask = yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Read tool does not advance editEpoch",
              mode: "async",
              clientRequestId: "tdd-single-underscore-read-negative",
            });
            yield* harness.settleTask(readOnlyToolTask.taskId, {
              status: "completed",
              result: "Only read files.",
              turnItems: [
                {
                  id: "ti:su-read-red",
                  type: "command_execution",
                  status: "completed",
                  input: "vp run lint",
                  output: "Found 1 error.\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: DateTime.makeUnsafe(120),
                },
                {
                  id: "ti:su-read-tool",
                  type: "dynamic_tool",
                  status: "completed",
                  toolName: "mcp_eccode_ec_ws_read",
                  input: { path: "src/foo.ts" },
                },
                {
                  id: "ti:su-read-green",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/foo.test.ts",
                  output: "Tests  2 passed (2)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(150),
                  completedAt: DateTime.makeUnsafe(180),
                },
              ],
            });
            const readOnlyStatus = yield* service.taskStatus(scope, readOnlyToolTask.taskId);
            assert.equal(readOnlyStatus.receipt?.status, "failed");
            assert.deepEqual(
              readOnlyStatus.receipt?.checks.map((check) => check.exitCode),
              [1, 0],
            );

            for (const badStatus of ["failed", "cancelled"] as const) {
              const failedEditTask = yield* service.delegateTask(scope, {
                role: "implementation",
                task: `Failed file_change (${badStatus}) does not advance editEpoch`,
                mode: "async",
                clientRequestId: `tdd-failed-file-change-${badStatus}`,
              });
              yield* harness.settleTask(failedEditTask.taskId, {
                status: "completed",
                result: "No edit applied.",
                turnItems: [
                  {
                    id: `ti:fc-red-${badStatus}`,
                    type: "command_execution",
                    status: "completed",
                    input: "vp run lint",
                    output: "Found 1 error.\n",
                    exitCode: 1,
                    startedAt: DateTime.makeUnsafe(100),
                    completedAt: DateTime.makeUnsafe(120),
                  },
                  {
                    id: `ti:fc-edit-${badStatus}`,
                    type: "file_change",
                    status: badStatus,
                    fileName: "src/a.ts",
                  },
                  {
                    id: `ti:fc-green-${badStatus}`,
                    type: "command_execution",
                    status: "completed",
                    input: "vp test run src/b.test.ts",
                    output: "Tests  1 passed (1)\n",
                    exitCode: 0,
                    startedAt: DateTime.makeUnsafe(150),
                    completedAt: DateTime.makeUnsafe(180),
                  },
                ],
              });
              const failedEditStatus = yield* service.taskStatus(scope, failedEditTask.taskId);
              assert.equal(failedEditStatus.receipt?.status, "failed");
              assert.deepEqual(
                failedEditStatus.receipt?.checks.map((check) => check.exitCode),
                [1, 0],
              );
            }

            // Red test before final edit followed by green verify_cmd after it passes and
            // preserves both chronological checks in receipt.checks.
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-tdd-chrono",
                  text: "TDD red-then-green verify_cmd",
                  status: "pending",
                  verifyCmd: "vp run check:changed",
                },
              ],
            });
            const chronoTask = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-tdd-chrono",
              task: "Write failing test, edit, then run verify_cmd",
              mode: "async",
              clientRequestId: "tdd-chrono-verify",
            });
            yield* harness.settleTask(chronoTask.taskId, {
              status: "completed",
              result: "Fixed and verified.",
              turnItems: [
                {
                  id: "ti:chrono-red-test",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/foo.test.ts",
                  output: "Tests  1 failed (1)\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(100),
                  completedAt: DateTime.makeUnsafe(120),
                },
                {
                  id: "ti:chrono-edit",
                  type: "file_change",
                  fileName: "src/foo.ts",
                },
                {
                  id: "ti:chrono-green-verify",
                  type: "command_execution",
                  status: "completed",
                  input: "vp run check:changed",
                  output: "All checks passed.\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(150),
                  completedAt: DateTime.makeUnsafe(200),
                },
              ],
            });
            const chronoStatus = yield* service.taskStatus(scope, chronoTask.taskId);
            assert.equal(chronoStatus.receipt?.status, "passed");
            assert.deepEqual(
              chronoStatus.receipt?.checks.map((check) => ({
                source: check.source,
                exitCode: check.exitCode,
                summary: check.summary,
              })),
              [
                { source: "test", exitCode: 1, summary: "vp test run src/foo.test.ts" },
                { source: "verify_cmd", exitCode: 0, summary: "vp run check:changed" },
              ],
            );
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "derives completed review assistant text on background subagent.updated when task.result is null without locking settlement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-bg-settle-ws-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-bg-settle-state-" }),
            ),
          );
          const harness = yield* setupHarness(workspaceRoot, configLayer);

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                { id: "item-null-result", text: "Null subagent result", status: "in_progress" },
              ],
            });

            const revTask = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-null-result",
              task: "Review with assistant_message only",
              mode: "async",
              clientRequestId: "bg-rev-null-result",
            });
            yield* harness.settleTask(revTask.taskId, {
              status: "completed",
              result: null,
              turnItems: [
                {
                  id: "ti:bg-rev-test",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/a.test.ts",
                  output: "Tests  1 passed (1)\n",
                  exitCode: 0,
                  startedAt: DateTime.makeUnsafe(110),
                  completedAt: DateTime.makeUnsafe(180),
                },
                {
                  id: "ti:bg-rev-msg",
                  runId: RunId.make(`run:${revTask.taskId}`),
                  providerTurnId: null,
                  ordinal: 2,
                  type: "assistant_message",
                  status: "completed",
                  text: "PASS\nVerified via assistant message.",
                  createdAt: DateTime.makeUnsafe(200),
                  updatedAt: DateTime.makeUnsafe(200),
                },
              ],
            });

            yield* harness.emitCompletedSubagentEventAndDrain(revTask.taskId);

            const afterEvent = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-null-result",
            );
            assert.equal(afterEvent?.status, "completed");
            assert.isTrue(
              afterEvent?.verificationEvidence?.some(
                (entry) => entry.kind === "independent_review" && entry.passed === true,
              ) ?? false,
            );

            yield* service.taskStatus(scope, revTask.taskId);
            const afterReadTask = (yield* readTeamChecklist(scratchpadScope)).items.find(
              (item) => item.id === "item-null-result",
            );
            assert.equal(afterReadTask?.status, "completed");
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "re-finalizes receipts on follow-up runs of the same taskId and defers settlement when receipt persistence fails",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-followup-rcpt-ws-",
          });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-followup-rcpt-state-" }),
            ),
          );
          const harness = yield* setupHarness(workspaceRoot, configLayer);

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-followup",
                  text: "Follow-up run on same taskId",
                  status: "in_progress",
                },
                {
                  id: "item-finalize-err",
                  text: "Receipt persistence failure",
                  status: "in_progress",
                },
              ],
            });

            // Part A: run-1 passes checks with FAIL verdict, then run-2 fails checks with PASS verdict.
            const revTask = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-followup",
              task: "Review with follow-up run",
              mode: "async",
              clientRequestId: "followup-rev",
            });
            const run1 = RunId.make("run:followup-1");
            const run2 = RunId.make("run:followup-2");
            const passCheckRun1 = {
              id: "ti:fu-1-pass",
              runId: run1,
              type: "command_execution",
              status: "completed",
              input: "vp test run src/a.test.ts",
              output: "Tests  1 passed (1)\n",
              exitCode: 0,
              startedAt: DateTime.makeUnsafe(110),
              completedAt: DateTime.makeUnsafe(140),
            };
            yield* harness.settleTask(revTask.taskId, {
              status: "completed",
              result: "FAIL\n- Needs follow-up",
              runs: [{ id: run1, status: "completed" }],
              turnItems: [passCheckRun1],
            });
            yield* harness.emitCompletedSubagentEventAndDrain(revTask.taskId);

            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (i) => i.id === "item-followup",
              )?.status,
              "in_progress",
            );
            assert.equal(
              (yield* listTeamCompletionReceipts(scratchpadScope)).find(
                (r) => r.taskId === revTask.taskId,
              )?.status,
              "passed",
            );

            yield* harness.settleTask(revTask.taskId, {
              status: "completed",
              result: "PASS\nAll good.",
              runs: [
                { id: run1, status: "completed" },
                { id: run2, status: "completed" },
              ],
              turnItems: [
                passCheckRun1,
                {
                  id: "ti:fu-2-fail",
                  runId: run2,
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/b.test.ts",
                  output: "Tests  1 failed (1)\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(210),
                  completedAt: DateTime.makeUnsafe(240),
                },
              ],
            });
            yield* harness.emitCompletedSubagentEventAndDrain(revTask.taskId);

            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (i) => i.id === "item-followup",
              )?.status,
              "in_progress",
            );
            assert.equal(
              (yield* listTeamCompletionReceipts(scratchpadScope)).find(
                (r) => r.taskId === revTask.taskId,
              )?.status,
              "failed",
            );

            // Part B: receipt persistence failure keeps receiptFinalized = false so settlement defers.
            const revErrTask = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-finalize-err",
              task: "Review when receipt persistence fails",
              mode: "async",
              clientRequestId: "finalize-err-rev",
            });
            yield* harness.settleTask(revErrTask.taskId, {
              status: "completed",
              result: "PASS\nAll checks ok.",
              turnItems: [
                {
                  id: "ti:fe-fail",
                  type: "command_execution",
                  status: "completed",
                  input: "vp test run src/a.test.ts",
                  output: "Tests  1 failed (1)\n",
                  exitCode: 1,
                  startedAt: DateTime.makeUnsafe(110),
                  completedAt: DateTime.makeUnsafe(140),
                },
              ],
            });
            yield* fs.remove(scratchpadScope.receiptsPath, { force: true });
            yield* fs.makeDirectory(scratchpadScope.receiptsPath, { recursive: true });
            yield* harness.emitCompletedSubagentEventAndDrain(revErrTask.taskId);

            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (i) => i.id === "item-finalize-err",
              )?.status,
              "in_progress",
            );

            yield* fs.remove(scratchpadScope.receiptsPath, { recursive: true, force: true });
            yield* harness.emitCompletedSubagentEventAndDrain(revErrTask.taskId);
            assert.equal(
              (yield* readTeamChecklist(scratchpadScope)).items.find(
                (i) => i.id === "item-finalize-err",
              )?.status,
              "in_progress",
            );
            assert.equal(
              (yield* listTeamCompletionReceipts(scratchpadScope)).find(
                (r) => r.taskId === revErrTask.taskId,
              )?.status,
              "failed",
            );
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
