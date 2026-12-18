import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
} from "@egresscode/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";

import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ManagedAgentRpc from "./ManagedAgentRpc.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorCoreService from "./OrchestratorCoreService.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";

const environmentId = EnvironmentId.make("env:managed-rpc-parity");
const projectId = ProjectId.make("project:managed-rpc-parity");
const leadThreadId = ThreadId.make("thread:managed-rpc-lead");
const coderThreadId = ThreadId.make("thread:managed-rpc-coder");
const reviewerThreadId = ThreadId.make("thread:managed-rpc-reviewer");
const missingThreadId = ThreadId.make("thread:managed-rpc-missing");
const providerInstanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
const nowIso = "2026-08-04T12:00:00.000Z";

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "parity-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "parity-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const makeThreadScope = (
  threadId: ThreadId,
  subagent?: boolean,
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: `session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId,
    ...(subagent === undefined ? {} : { subagent }),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const readOnlyClientScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:readonly",
  thread: undefined,
  client: {
    sessionId: "client-session-ro",
    label: "Read-Only External Client",
    access: "read-only",
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const makeProvider = (): ServerProvider => ({
  instanceId: providerInstanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: {},
    },
  ],
  checkedAt: nowIso,
});

function makeParityHarness() {
  const scheduled = new Map<ScheduledTaskId, ScheduledTask>();
  let nextSchedId = 1;

  const mkShell = (
    id: ThreadId,
    overrides?: Partial<OrchestrationV2ThreadShell>,
  ): OrchestrationV2ThreadShell => ({
    ...liveThreadShell(id),
    projectId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    ...overrides,
  });

  const coderTaskId = NodeId.make("node:managed-rpc-coder-task");
  const reviewerTaskId = NodeId.make("node:managed-rpc-reviewer-task");

  const leadShell = mkShell(leadThreadId, { title: "Lead Thread" });
  const coderShell = mkShell(coderThreadId, {
    title: "Coder Thread",
    lineage: {
      rootThreadId: leadThreadId,
      parentThreadId: leadThreadId,
      relationshipToParent: "subagent",
    },
  });
  const reviewerShell = mkShell(reviewerThreadId, {
    title: "Independent Reviewer Thread",
    lineage: {
      rootThreadId: leadThreadId,
      parentThreadId: leadThreadId,
      relationshipToParent: "subagent",
    },
  });

  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [leadThreadId, leadShell],
    [coderThreadId, coderShell],
    [reviewerThreadId, reviewerShell],
  ]);

  const leadSubagents = [
    {
      id: coderTaskId,
      origin: "app_owned" as const,
      threadId: leadThreadId,
      childThreadId: coderThreadId,
      providerInstanceId,
      model: "gpt-5.4",
      prompt: "Act as the implementation sub-agent for this task.",
      assignedRole: "implementation",
      status: "running" as const,
      result: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: reviewerTaskId,
      origin: "app_owned" as const,
      threadId: leadThreadId,
      childThreadId: reviewerThreadId,
      providerInstanceId,
      model: "gpt-5.4",
      prompt: "Act as the Independent Reviewer for this task.",
      assignedRole: "review",
      status: "running" as const,
      result: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const projectionFor = (shell: OrchestrationV2ThreadShell) => ({
    ...idleThreadProjection(shell),
    subagents: shell.id === leadThreadId ? leadSubagents : [],
    runs: [
      {
        id: RunId.make(`run:${shell.id}`),
        ordinal: 1,
        status: "running" as const,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        providerInstanceId,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        activeAttemptId: null,
        rootNodeId: null,
        queuedAfterRunId: null,
        createdAt: now,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    ],
  });

  const upsertScheduled = (input: ScheduledTaskUpsertInput): ScheduledTask => {
    const id = input.id ?? ScheduledTaskId.make(`sched-parity:${nextSchedId++}`);
    const task: ScheduledTask = {
      id,
      title: input.title,
      prompt: input.prompt,
      enabled: input.enabled,
      schedule: input.schedule as ScheduledTask["schedule"],
      projectId: input.projectId,
      threadId: input.threadId ?? null,
      threadMode: input.threadMode,
      workspaceStrategy: input.workspaceStrategy,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      createdBy: input.createdBy ?? "agent",
      creationSource: input.creationSource ?? "mcp",
      nextRunAt: "2026-08-05T12:00:00.000Z",
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    scheduled.set(id, task);
    return task;
  };

  const baseDeps = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      getShellSnapshot: (options) =>
        Effect.succeed({
          threads: (options?.threadIds ?? [...shells.keys()])
            .map((id) => shells.get(id))
            .filter((s): s is OrchestrationV2ThreadShell => s !== undefined),
        } as never),
      getRunCount: () => Effect.succeed(1),
      getTimelinePage: () =>
        Effect.succeed({
          items: [],
          totalItems: 0,
          nextPosition: null,
          earlierPosition: null,
          hasMore: false,
          hasEarlier: false,
        } as never),
      getThreadRecords: (id) => {
        const shell = shells.get(id);
        return shell === undefined
          ? Effect.fail({
              _tag: "ThreadManagementThreadNotFoundError",
              message: `Thread ${id} was not found.`,
            } as never)
          : Effect.succeed(projectionFor(shell) as never);
      },
      getProjectThreadRecords: ({ threadId: id }) => {
        const shell = shells.get(id);
        return shell === undefined
          ? Effect.fail({
              _tag: "ThreadManagementThreadNotFoundError",
              message: `Thread ${id} was not found.`,
            } as never)
          : Effect.succeed(projectionFor(shell) as never);
      },
      listProjectThreads: () =>
        Effect.succeed([...shells.values()].map((s) => projectionFor(s).thread)),
      listAppOwnedChildThreadIds: () => Effect.succeed([]),
      dispatch: () => Effect.succeed({} as never),
      cancelDelegatedTask: () => Effect.succeed({} as never),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      execute: () => Effect.succeed({ code: 0, stdout: "", stderr: "" } as never),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([makeProvider()]),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([providerInstanceId]),
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      list: () => Effect.succeed({ tasks: [...scheduled.values()], runs: [] }),
      upsert: (input) => Effect.succeed({ task: upsertScheduled(input) }),
      delete: ({ id }) => Effect.succeed({ id, deleted: scheduled.delete(id) }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id: projectId,
                title: "Managed RPC Parity Project",
                workspaceRoot: "/tmp/managed-rpc-parity",
                defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
                scripts: [],
                createdAt: now,
                updatedAt: now,
              } as never)
            : Option.none(),
        ),
    }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    ServerSettings.layerTest({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(PeerForwarding.PeerForwarding)({
      links: () => Effect.succeed({ links: [] } as never),
    }),
    Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
    Layer.mock(PeerLinks.PeerLinks)({}),
    ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive,
  );

  // Share ONE OrchestratorCoreService across both MCP toolkit and ManagedAgentRpc.
  const sharedCore = OrchestratorCoreService.layer.pipe(Layer.provide(baseDeps));
  const sharedMetadata = ThreadMetadataMcpService.layer.pipe(Layer.provide(baseDeps));
  const sharedMcpAdapter = OrchestratorMcpService.layerFromCore.pipe(Layer.provide(sharedCore));

  const mcpLayer = McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(sharedMcpAdapter),
    Layer.provide(sharedMetadata),
    Layer.provide(baseDeps),
  );

  const rpcLayer = ManagedAgentRpc.layerFromCore.pipe(
    Layer.provide(sharedCore),
    Layer.provide(sharedMetadata),
    Layer.provide(baseDeps),
  );

  const telemetryLayer = ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive;
  const combinedLayer = Layer.mergeAll(
    mcpLayer,
    rpcLayer,
    sharedCore,
    sharedMcpAdapter,
    telemetryLayer,
  );

  const callMcp = (
    scope: McpInvocationContext.McpInvocationScope,
    name: string,
    args: Record<string, unknown>,
  ) =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name, arguments: args })),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );

  return { combinedLayer, callMcp, baseDeps, coderTaskId };
}

function parseMcpToolPayload(result: {
  readonly isError?: boolean | undefined;
  readonly structuredContent?: unknown;
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const textBlock = result.content.find((block) => block.type === "text");
  return textBlock?.text !== undefined ? JSON.parse(textBlock.text) : undefined;
}

describe("ManagedAgentRpc parity with MCP orchestrator toolkit", () => {
  it.effect(
    "matches MCP success payloads for capabilities, thread listing, thread reads, and scheduled tasks",
    () =>
      Effect.gen(function* () {
        const harness = makeParityHarness();
        const leadScope = makeThreadScope(leadThreadId);

        yield* Effect.gen(function* () {
          const rpcService = yield* ManagedAgentRpc.ManagedAgentRpc;
          const bound = yield* rpcService.bindManagedThread(leadScope);

          const [rpcCaps, mcpCapsRaw] = yield* Effect.all([
            bound.capabilities({}),
            harness.callMcp(leadScope, "orchestrator_capabilities", {}),
          ]);
          assert.isNotTrue(mcpCapsRaw.isError);
          assert.deepEqual(rpcCaps, parseMcpToolPayload(mcpCapsRaw));

          const [rpcThreads, mcpThreadsRaw] = yield* Effect.all([
            bound.listThreads({}),
            harness.callMcp(leadScope, "ec_thread_list", {}),
          ]);
          assert.isNotTrue(mcpThreadsRaw.isError);
          assert.deepEqual(rpcThreads, parseMcpToolPayload(mcpThreadsRaw));

          const created = yield* bound.scheduleTask({
            prompt: "Run parity check",
            schedule: { type: "interval", everyMs: 3_600_000 },
            clientRequestId: "parity-sched-1",
          });
          assert.equal(created.title, "Run parity check");

          const [rpcListed, mcpListedRaw] = yield* Effect.all([
            bound.listScheduledTasks({}),
            harness.callMcp(leadScope, "list_scheduled_tasks", {}),
          ]);
          assert.isNotTrue(mcpListedRaw.isError);
          assert.deepEqual(rpcListed, parseMcpToolPayload(mcpListedRaw));
        }).pipe(Effect.provide(harness.combinedLayer));
      }),
  );

  it.effect(
    "matches MCP access denials for read-only clients and Independent Reviewer zero-chat-context isolation",
    () =>
      Effect.gen(function* () {
        const harness = makeParityHarness();
        const reviewerScope = makeThreadScope(reviewerThreadId, true);

        yield* Effect.gen(function* () {
          const rpcService = yield* ManagedAgentRpc.ManagedAgentRpc;

          // 1. Read-only client write denial parity
          const roBound = yield* rpcService.bindInvocation(readOnlyClientScope);
          const deleteArgs = { scheduledTaskId: ScheduledTaskId.make("sched-parity:1") };
          const [rpcRoFailure, mcpRoRaw] = yield* Effect.all([
            roBound.deleteScheduledTask(deleteArgs).pipe(Effect.flip),
            harness.callMcp(readOnlyClientScope, "delete_scheduled_task", deleteArgs),
          ]);
          const mcpRoPayload = parseMcpToolPayload(mcpRoRaw) as { code: string; message: string };
          assert.equal(rpcRoFailure.code, "capability_denied");
          assert.equal(mcpRoRaw.isError, true);
          assert.equal(mcpRoPayload.code, rpcRoFailure.code);
          assert.equal(mcpRoPayload.message, rpcRoFailure.message);

          // 2. Independent Reviewer sibling thread read denial parity
          const reviewerBound = yield* rpcService.bindManagedThread(reviewerScope);
          const [rpcReviewerFailure, mcpReviewerRaw] = yield* Effect.all([
            reviewerBound.readThread({ threadId: coderThreadId }).pipe(Effect.flip),
            harness.callMcp(reviewerScope, "ec_thread_read", { threadId: coderThreadId }),
          ]);
          const mcpReviewerPayload = parseMcpToolPayload(mcpReviewerRaw) as {
            code: string;
            message: string;
          };
          assert.equal(rpcReviewerFailure.code, "capability_denied");
          assert.include(rpcReviewerFailure.message, "zero-chat-context isolation policy");
          assert.equal(mcpReviewerRaw.isError, true);
          assert.equal(mcpReviewerPayload.code, rpcReviewerFailure.code);
          assert.equal(mcpReviewerPayload.message, rpcReviewerFailure.message);

          // Self-read remains allowed for Independent Reviewer in both paths
          const [rpcSelfRead, mcpSelfReadRaw] = yield* Effect.all([
            reviewerBound.readThread({ threadId: reviewerThreadId }),
            harness.callMcp(reviewerScope, "ec_thread_read", { threadId: reviewerThreadId }),
          ]);
          assert.isNotTrue(mcpSelfReadRaw.isError);
          assert.equal(rpcSelfRead.thread.threadId, reviewerThreadId);
          assert.deepEqual(rpcSelfRead, parseMcpToolPayload(mcpSelfReadRaw));
        }).pipe(Effect.provide(harness.combinedLayer));
      }),
  );

  it.effect(
    "matches MCP typed failures and fails closed when no server-bound invocation context exists",
    () =>
      Effect.gen(function* () {
        const harness = makeParityHarness();
        const leadScope = makeThreadScope(leadThreadId);

        yield* Effect.gen(function* () {
          // Missing ambient invocation context fails closed with capability_denied
          const missingContextError = yield* ManagedAgentRpc.fromAmbientContext.pipe(Effect.flip);
          assert.equal(missingContextError.code, "capability_denied");

          // Ambient context binds cleanly when provided by server middleware
          const ambientBound = yield* ManagedAgentRpc.fromAmbientContext.pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, leadScope),
          );
          const [rpcMissing, mcpMissingRaw] = yield* Effect.all([
            ambientBound.readThread({ threadId: missingThreadId }).pipe(Effect.flip),
            harness.callMcp(leadScope, "ec_thread_read", { threadId: missingThreadId }),
          ]);
          const mcpMissingPayload = parseMcpToolPayload(mcpMissingRaw) as {
            code: string;
            message: string;
          };
          assert.equal(rpcMissing.code, "thread_not_found");
          assert.equal(mcpMissingRaw.isError, true);
          assert.equal(mcpMissingPayload.code, rpcMissing.code);
          assert.equal(mcpMissingPayload.message, rpcMissing.message);

          // Non-thread scope rejected by bindManagedThread
          const rpcService = yield* ManagedAgentRpc.ManagedAgentRpc;
          const nonThreadError = yield* rpcService
            .bindManagedThread(readOnlyClientScope as never)
            .pipe(Effect.flip);
          assert.equal(nonThreadError.code, "capability_denied");
        }).pipe(Effect.provide(harness.combinedLayer));
      }),
  );

  it.effect(
    "matches MCP ExecutionTelemetryMonitor budget charges without double-counting task_status or task_cancel",
    () =>
      Effect.gen(function* () {
        const harness = makeParityHarness();
        const leadScope = makeThreadScope(leadThreadId);

        yield* Effect.gen(function* () {
          const rpcService = yield* ManagedAgentRpc.ManagedAgentRpc;
          const monitor = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
          const bound = yield* rpcService.bindManagedThread(leadScope);

          // Non-metered read calls charge 0 in both MCP and ManagedAgentRpc.
          const beforeReads = (yield* monitor.getSnapshot(leadThreadId)).mcpToolCallCount;
          yield* bound.capabilities({});
          yield* bound.listThreads({});
          const afterRpcReads = (yield* monitor.getSnapshot(leadThreadId)).mcpToolCallCount;
          yield* harness.callMcp(leadScope, "orchestrator_capabilities", {});
          yield* harness.callMcp(leadScope, "ec_thread_list", {});
          const afterMcpReads = (yield* monitor.getSnapshot(leadThreadId)).mcpToolCallCount;
          assert.equal(afterRpcReads - beforeReads, 0);
          assert.equal(afterMcpReads - afterRpcReads, 0);

          // task_status charges exactly 1 in ManagedAgentRpc and 1 in MCP.
          yield* bound.taskStatus({ taskId: harness.coderTaskId });
          const afterRpcStatus = (yield* monitor.getSnapshot(leadThreadId)).mcpToolCallCount;
          const mcpStatusRaw = yield* harness.callMcp(leadScope, "task_status", {
            taskId: harness.coderTaskId,
          });
          assert.isNotTrue(mcpStatusRaw.isError);
          const afterMcpStatus = (yield* monitor.getSnapshot(leadThreadId)).mcpToolCallCount;
          assert.equal(afterRpcStatus - afterMcpReads, 1);
          assert.equal(afterMcpStatus - afterRpcStatus, 1);

          // task_cancel charges exactly 1 in ManagedAgentRpc and 1 in MCP.
          yield* bound.cancelTask({
            taskId: harness.coderTaskId,
            clientRequestId: "rpc-cancel-parity-1",
          });
          const afterRpcCancel = (yield* monitor.getSnapshot(leadThreadId)).mcpToolCallCount;
          const mcpCancelRaw = yield* harness.callMcp(leadScope, "task_cancel", {
            taskId: harness.coderTaskId,
            clientRequestId: "mcp-cancel-parity-1",
          });
          assert.isNotTrue(mcpCancelRaw.isError);
          const afterMcpCancel = (yield* monitor.getSnapshot(leadThreadId)).mcpToolCallCount;
          assert.equal(afterRpcCancel - afterMcpStatus, 1);
          assert.equal(afterMcpCancel - afterRpcCancel, 1);
        }).pipe(Effect.provide(harness.combinedLayer));

        // Public live ManagedAgentRpc.layer constructs cleanly and binds direct calls.
        yield* Effect.gen(function* () {
          const rpcService = yield* ManagedAgentRpc.ManagedAgentRpc;
          const bound = yield* rpcService.bindManagedThread(leadScope);
          const caps = yield* bound.capabilities({});
          assert.isArray(caps.providers);
        }).pipe(Effect.provide(ManagedAgentRpc.layer.pipe(Layer.provide(harness.baseDeps))));
      }),
  );
});
