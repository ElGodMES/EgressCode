import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_AGENT_ROLES,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type Project,
  type RepositoryIdentity,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@egresscode/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import { derive } from "@egresscode/provider-core/server/IdAllocator";
import {
  mutateTeamChecklist,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@egresscode/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error" | "proposed_plan" | "user_input_request";
}

type ReportRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "delegatedTaskId" | "manualContinuationOfRunId"
> &
  Partial<Pick<OrchestrationV2Run, "status" | "userMessageId">>;

interface BoxThread {
  readonly reportBodyReads: Ref.Ref<number>;
  readonly reportRuns: Ref.Ref<ReadonlyArray<ReportRun>>;
  readonly reportMessages: Ref.Ref<ReadonlyArray<OrchestrationV2ConversationMessage>>;
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  readonly launchedIds: Ref.Ref<ReadonlySet<ThreadId>>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of a run queued there behind the later one; once set, the thread settles on it. */
  readonly queuedReply: Ref.Ref<string | null>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    reportBodyReads: yield* Ref.make(0),
    reportRuns: yield* Ref.make<ReadonlyArray<ReportRun>>([]),
    reportMessages: yield* Ref.make<ReadonlyArray<OrchestrationV2ConversationMessage>>([]),
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    launchedIds: yield* Ref.make<ReadonlySet<ThreadId>>(new Set()),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    queuedReply: yield* Ref.make<string | null>(null),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const serveBox = (
  thread: BoxThread,
  beforeProjectCheck = Effect.void,
  providers: ReadonlyArray<ServerProvider> = [boxClaude],
) => {
  return servePeer(box, boxToolkitLayer(thread, beforeProjectCheck, providers));
};

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (
  thread: BoxThread,
  beforeProjectCheck: Effect.Effect<void>,
  providers: ReadonlyArray<ServerProvider> = [boxClaude],
) => {
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const history = yield* Ref.get(thread.reportRuns);
      const messages = yield* Ref.get(thread.reportMessages);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: runless
              ? []
              : history.length === 0
                ? [
                    {
                      ...runOf(status),
                      userMessageId: MessageId.make(threadId),
                    },
                  ]
                : history.map((row) => ({
                    ...runOf(row.id === runId ? status : "completed"),
                    ...row,
                  })),
            messages,
            providerTurns: (model === null
              ? []
              : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
          };
    });
  const timelineRows = Effect.fn("RemoteDelegation.test.timelineRows")(function* (
    threadId: ThreadId,
  ) {
    const reply = yield* Ref.get(thread.reply);
    const later = yield* Ref.get(thread.laterReply);
    const queued = yield* Ref.get(thread.queuedReply);
    const error = yield* Ref.get(thread.error);
    const laterError = yield* Ref.get(thread.laterError);
    const restart = yield* Ref.get(thread.restart);
    const replies = (
      (yield* Ref.get(thread.timeline)) ?? [
        ...(reply === null
          ? []
          : [
              {
                id: TurnItemId.make("item:reply"),
                runId,
                text: reply,
                type: "assistant_message",
              },
            ]),
        ...(error === null
          ? []
          : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
        ...(later === null
          ? []
          : [
              {
                id: TurnItemId.make("item:later-reply"),
                runId: boxLaterRunId,
                text: later,
                type: "assistant_message",
              },
            ]),
        ...(laterError === null
          ? []
          : [
              {
                id: TurnItemId.make("item:later-error"),
                runId: boxLaterRunId,
                text: laterError,
                type: "error",
              },
            ]),
        ...(queued === null
          ? []
          : [
              {
                id: TurnItemId.make("item:queued-reply"),
                runId: boxQueuedRunId,
                text: queued,
                type: "assistant_message",
              },
            ]),
        ...(restart === null
          ? []
          : [
              {
                id: TurnItemId.make("item:restarted-reply"),
                runId: continuationOf(restart.of),
                text: restart.reply,
                type: "assistant_message",
              },
            ]),
      ]
    ).map((entry, position) => ({ ...entry, position }));
    return replies.map(({ id, runId: itemRunId, text, position, type }) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        threadId,
        runId: itemRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: position + 1,
        status: "completed" as const,
        title: null,
        startedAt: DateTime.makeUnsafe(0),
        completedAt: DateTime.makeUnsafe(0),
        updatedAt: DateTime.makeUnsafe(0),
        ...(type === "error"
          ? { type, failure: { message: text } }
          : type === "proposed_plan"
            ? { type, markdown: text, streaming: false }
            : type === "user_input_request"
              ? { type, requestId: "request:report", questions: [] }
              : {
                  type,
                  messageId: MessageId.make(`message:${id}`),
                  text,
                  streaming: false,
                }),
      } as OrchestrationV2TurnItem,
    }));
  });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId, _fields, filter) =>
      Effect.gen(function* () {
        const projection = yield* projectionOf(threadId);
        if (filter?.delegatedTaskMessagesOnly || filter?.turnItemTypes !== undefined) {
          yield* Ref.update(thread.reportBodyReads, (reads) => reads + 1);
        }
        if (filter?.runIds === undefined) {
          return {
            ...projection,
            messages: filter?.delegatedTaskMessagesOnly ? projection.messages : [],
          };
        }
        const selected = new Set(filter.runIds);
        const items = (yield* timelineRows(threadId)).map((row) => row.item);
        const runs = filter.runIds.flatMap((id) => {
          const run = projection.runs.find((candidate) => candidate.id === id);
          if (run !== undefined) return [run];
          return items.some((item) => item.runId === id)
            ? [{ ...runOf("completed"), id, activeAttemptId: null }]
            : [];
        });
        const turnItems = items.filter((item) => item.runId !== null && selected.has(item.runId));
        const lastTurnItemOrdinals = new Map<RunId, number>();
        for (const item of turnItems) {
          if (filter.turnItemOrdinalTypes?.includes(item.type) && item.runId !== null) {
            lastTurnItemOrdinals.set(item.runId, item.ordinal);
          }
        }
        return {
          ...projection,
          runs,
          messages: projection.messages.filter(
            (message) =>
              message.runId !== null &&
              selected.has(message.runId) &&
              (filter.messageRoles?.includes(message.role) ?? true),
          ),
          turnItems: turnItems.filter((item) => filter.turnItemTypes?.includes(item.type) ?? true),
          lastTurnItemOrdinals,
        };
      }),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) return yield* Effect.never;
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // Settled, the thread's answer is the run queued behind it, once there is one.
          const queued =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.queuedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          return {
            threadId: input.threadId,
            run: {
              id: latest(boxLaterRunId),
              status: Option.isSome(laterDone) ? "completed" : "running",
            } as OrchestrationV2Run,
            timedOut: Option.isNone(laterDone),
            ...(queued
              ? {
                  resultRun: {
                    id: latest(boxQueuedRunId),
                    status: "completed",
                  } as OrchestrationV2Run,
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: {
            id: later ? boxLaterRunId : runId,
            status: later ? "completed" : yield* Ref.get(thread.status),
          } as OrchestrationV2Run,
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.reportBodyReads, (reads) => reads + 1);
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const replies = yield* timelineRows(threadId);
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (row) => options.view === "activity" || row.item.type === "assistant_message",
              )
            : replies.filter((row) => row.sourceItemId === options.itemId);
        const matching = visible
          .filter((row) => row.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching,
          totalItems: replies.length,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({ type: "interrupt_requested", run: runOf("running") } as never),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                yield* Deferred.succeed(thread.stopStarted, undefined);
                yield* Deferred.await(thread.releaseStop);
              }),
            ),
            Effect.as({ sequence: 0, storedEvents: [] } as never),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as(
          (input.mode === "queue"
            ? { run: { id: boxQueuedRunId, status: "queued" }, delivery: "queued" }
            : { run: { id: boxLaterRunId, status: "running" }, delivery: "started" }) as never,
        ),
      ),
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Ref.get(thread.runless).pipe(
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(
              Ref.update(thread.launchedIds, (ids) => new Set(ids).add(input.threadId!)),
            ),
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.as({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            } as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
  });
  return Layer.merge(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "ec-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(providers),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
      }),
    ),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          beforeProjectCheck.pipe(
            Effect.as(Option.fromNullishOr(boxProjects.find((project) => project.id === id))),
          ),
        // More than a page, so finding the project with this repository pages.
        listPage: ({ cursor, limit }) =>
          Effect.succeed({
            projects: boxProjects.slice(cursor, cursor + limit),
            nextCursor: cursor + limit < boxProjects.length ? cursor + limit : null,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeServices.layer),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  options?: {
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly beforeResolveProject?: Effect.Effect<void>;
    readonly onDelegate?: (
      input: Parameters<RemoteDelegation.RemoteDelegation["Service"]["delegate"]>[1],
    ) => Effect.Effect<void>;
  },
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const baseRemoteLayer = RemoteDelegation.layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return {
              ...threads,
              getThreadEventSequence: (threadId: ThreadId) =>
                beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
            };
          }),
        ),
      ),
      Layer.provideMerge(PeerForwarding.layer),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          // A cold enrichment cache: the project itself reports no identity yet.
          getById: () =>
            (options?.beforeResolveProject ?? Effect.void).pipe(
              Effect.andThen(
                Effect.succeedSome({
                  workspaceRoot: "/home/me/app",
                  repositoryIdentity: null,
                } as never),
              ),
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: (cwd) =>
            Effect.succeed(
              cwd === "/home/me/app"
                ? ({ canonicalKey: "github.com/acme/app" } as RepositoryIdentity)
                : null,
            ),
        }),
      ),
    );
    const remoteLayer =
      options?.onDelegate === undefined
        ? baseRemoteLayer
        : Layer.effect(
            RemoteDelegation.RemoteDelegation,
            Effect.gen(function* () {
              const service = yield* RemoteDelegation.RemoteDelegation;
              return {
                ...service,
                delegate: (scope, input, ...original) =>
                  options.onDelegate!(input).pipe(
                    Effect.andThen(service.delegate(scope, input, ...original)),
                  ),
              };
            }),
          ).pipe(Layer.provideMerge(baseRemoteLayer));
    const layerHere = Layer.merge(
      McpHttpServer.layerOrchestratorToolkit,
      OrchestratorMcpService.layer,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(remoteLayer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(options?.providers ?? []),
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () =>
            Effect.succeed(options?.providers?.map((provider) => provider.instanceId) ?? []),
        }),
      ),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
      ),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      forwarding: Context.get(here, PeerForwarding.PeerForwarding),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
  options?: { readonly omitProviderThread?: boolean },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const parentInstanceId = parentModelSelection.instanceId;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        ...(options?.omitProviderThread
          ? []
          : [
              {
                id: EventId.make("event:seed-provider-thread:laptop-parent"),
                type: "provider-thread.updated" as const,
                threadId: parentThreadId,
                driver,
                providerInstanceId: parentInstanceId,
                occurredAt: now,
                payload: {
                  id: providerThreadId,
                  driver,
                  providerInstanceId: parentInstanceId,
                  providerSessionId: null,
                  appThreadId: parentThreadId,
                  ownerNodeId: parentRootNode,
                  nativeThreadRef: {
                    driver,
                    nativeId: "native:laptop-parent",
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: null,
                  status: "active" as const,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: parentInstanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: parentInstanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: parentInstanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureLaunchCalls = (nativeFetch: typeof globalThis.fetch) => {
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc = JSON.parse(body);
      const name = rpc.params?.name;
      if (
        rpc.method === "tools/call" &&
        (name === "ec_thread_launch" || name === "ec_thread_launch_lookup")
      ) {
        calls.push(name);
      }
    }
    return nativeFetch(input, init);
  };
  return { calls, fetch };
};

const captureThreadReads = (nativeFetch: typeof globalThis.fetch, legacy = false) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const responses = new Map<OrchestratorMcpThreadReadInput, OrchestratorMcpThreadReadResult>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: {
          name?: string;
          arguments?: OrchestratorMcpThreadReadInput & { untilDelegatedWorkSettled?: boolean };
        };
      } = JSON.parse(body);
      if (rpc.method === "tools/call" && rpc.params?.arguments !== undefined) {
        if (rpc.params.name === "ec_thread_read") {
          const read = rpc.params.arguments;
          reads.push(read);
          const response = await nativeFetch(input, init);
          const rpcResponse = (await response.clone().json()) as {
            result: { structuredContent: OrchestratorMcpThreadReadResult };
          };
          responses.set(read, rpcResponse.result.structuredContent);
          return response;
        }
        if (legacy && rpc.params.name === "ec_thread_wait") {
          // Simulate a peer that returns no report capability.
          delete rpc.params.arguments.untilDelegatedWorkSettled;
          return nativeFetch(input, {
            ...init,
            body: new TextEncoder().encode(JSON.stringify(rpc)),
          });
        }
      }
    }
    return nativeFetch(input, init);
  };
  const expectRefills = (itemId: string, expectedText: string) => {
    const refills = reads.filter((read) => read.itemId !== undefined);
    expect(refills.length).toBeGreaterThan(0);
    let item = reads
      .slice(0, reads.indexOf(refills[0]!))
      .flatMap(
        (read) => responses.get(read)?.items.filter((entry) => entry.itemId === itemId) ?? [],
      )
      .at(-1)!;
    let text = item.text ?? "";
    let offset = 0;
    for (const read of refills) {
      expect(read).toMatchObject({ itemId, textOffset: item.nextTextOffset });
      expect(read.textOffset).toBeGreaterThan(offset);
      offset = read.textOffset!;
      item = responses.get(read)!.items[0]!;
      expect(item.itemId).toBe(itemId);
      text += item.text ?? "";
    }
    expect(item.nextTextOffset ?? null).toBeNull();
    expect(text).toBe(expectedText);
  };
  return { reads, fetch, expectRefills };
};

const setAcceptedSlot = (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  slot: "team1" | null,
  ordinal: number,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const id = MessageId.make("message:seed-user:laptop-parent");

    yield* a.sink.write({
      events: [
        {
          id: EventId.make("accepted-slot-" + ordinal),
          type: "message.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: {
            id,
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            role: "user",
            text: "Initial task.",
            createdBy: "user",
            creationSource: "web",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            acceptedTeamSteer: {
              slot,
              messageId: MessageId.make("accepted-" + ordinal),
              ordinal,
            },
          },
        },
      ],
    });
  });

it.effect(
  "linked peer acceptance keeps the winning private brief across two simultaneous reservations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(thread);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const request = {
          task: "Audit the release.",
          target: { environmentId: box.environmentId },
          clientRequestId: "competing-senders",
        };
        const caller = yield* McpInvocationContext.requireThreadScope(parentScope, "delegate_task");
        const commandId = RemoteDelegation.remoteDelegationCommandId(
          parentScope.requestNamespace,
          request.clientRequestId,
        );
        const makeSender = Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const proceed = yield* Deferred.make<void>();
          const sender = yield* makeLaptop(database, offers, linking, Effect.void, {
            beforeResolveProject: Deferred.succeed(ready, undefined).pipe(
              Effect.andThen(Deferred.await(proceed)),
            ),
          });
          return { ready, proceed, sender };
        });
        const first = yield* makeSender;
        const second = yield* makeSender;
        yield* linkTo(first.sender.links, peer, "full-access");
        yield* seedParent(first.sender);
        const accepted = yield* Deferred.make<void>();
        const launchCount = yield* Ref.make(0);
        yield* Ref.set(
          thread.afterLaunch,
          Ref.update(launchCount, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(accepted, undefined)),
            Effect.andThen(Effect.never),
          ),
        );
        const dispatch = (sender: typeof first, teammateId: string) =>
          sender.sender.remote.delegate(
            caller,
            {
              ...request,
              teammateId,
              configuredRoleBrief: "Private instructions for " + teammateId,
            },
            request,
          );
        const winner = yield* dispatch(first, "first").pipe(Effect.forkScoped);
        const loser = yield* dispatch(second, "second").pipe(Effect.forkScoped);
        yield* Deferred.await(first.ready);
        yield* Deferred.await(second.ready);
        yield* Deferred.succeed(first.proceed, undefined);
        yield* Deferred.await(accepted);
        yield* Fiber.interrupt(winner);
        const sql = Context.get(database, SqlClient.SqlClient);
        const proof = yield* sql`SELECT json_extract(value, '$.brief.teammateId') AS teammateId,
        json_extract(value, '$.brief.configuredRoleBrief') AS configuredRoleBrief,
        json_extract(value, '$.publicTask') AS publicTask,
        json_extract(value, '$.launch.message') AS message FROM remote_delegation_admissions WHERE id = ${commandId}`;
        const message = yield* Ref.get(thread.message);
        expect(message).toBe(
          taskPrompt({
            ...request,
            teammateId: "first",
            configuredRoleBrief: "Private instructions for first",
          }),
        );
        expect(proof).toEqual([
          {
            teammateId: "first",
            configuredRoleBrief: "Private instructions for first",
            publicTask: request.task,
            message,
          },
        ]);
        yield* Deferred.succeed(second.proceed, undefined);
        const recorded = yield* Fiber.join(loser);
        const restarted = yield* makeLaptop(database, offers, linking);
        const replay = yield* restarted.remote.delegate(caller, request, request);
        expect(replay.taskId).toBe(recorded.taskId);
        expect(
          yield* sql`SELECT json_extract(value, '$.recorded') AS recorded,
        json_extract(value, '$.brief.teammateId') AS teammateId,
        json_extract(value, '$.brief.configuredRoleBrief') AS configuredRoleBrief
        FROM remote_delegation_admissions WHERE id = ${commandId}`,
        ).toEqual([
          {
            recorded: 1,
            teammateId: "first",
            configuredRoleBrief: "Private instructions for first",
          },
        ]);
        expect(
          (yield* restarted.projections.getThreadRecords(parentThreadId, ["subagents"])).subagents,
        ).toMatchObject([{ id: replay.taskId, prompt: request.task }]);
        expect(yield* Ref.get(launchCount)).toBe(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["fresh dispatch", "restart with an older admission"] as const)(
  "linked peer acceptance only records the public prompt after %s",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(thread);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build);
        const sender = yield* makeLaptop(database, offers, linking);
        yield* linkTo(sender.links, peer, "full-access");
        yield* seedParent(sender);
        const request = {
          task: "Audit the exact release notes.\n\nKeep the examples.",
          target: { environmentId: box.environmentId },
          clientRequestId: "public-task-text",
        };
        const childInput = {
          ...request,
          teammateId: "coder",
          configuredRoleBrief: "Private release audit instructions.",
        };
        const caller = yield* McpInvocationContext.requireThreadScope(parentScope, "delegate_task");
        const launch = sender.remote.delegate(caller, childInput, request);
        let recorder = sender;
        if (scenario === "restart with an older admission") {
          const accepted = yield* Deferred.make<void>();
          yield* Ref.set(
            thread.afterLaunch,
            Deferred.succeed(accepted, undefined).pipe(Effect.andThen(Effect.never)),
          );
          const pending = yield* launch.pipe(Effect.forkScoped);
          yield* Deferred.await(accepted);
          yield* Fiber.interrupt(pending);
          const commandId = RemoteDelegation.remoteDelegationCommandId(
            parentScope.requestNamespace,
            request.clientRequestId,
          );
          const sql = Context.get(database, SqlClient.SqlClient);
          yield* sql`UPDATE remote_delegation_admissions
            SET value = CAST(json_remove(CAST(value AS TEXT), '$.publicTask') AS BLOB)
            WHERE id = ${commandId}`;
          recorder = yield* makeLaptop(database, offers, linking);
        }
        const dispatch =
          recorder === sender ? launch : recorder.remote.delegate(caller, request, request);
        const { taskId } = yield* dispatch;
        const message = yield* Ref.get(thread.message);
        expect(message).toBe(taskPrompt(childInput));
        expect(message).toContain(childInput.configuredRoleBrief);
        expect(
          (yield* recorder.projections.getThreadRecords(parentThreadId, ["subagents"])).subagents,
        ).toMatchObject([{ id: taskId, prompt: request.task }]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["model_unavailable", "invalid_request", "capability_denied"] as const)(
  "linked peer acceptance allows a corrected same-key launch after a definitive %s refusal",
  (code) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(thread);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const { calls, fetch } = captureLaunchCalls(yield* FetchHttpClient.Fetch);
        const sender = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
        const launchCount = yield* Ref.make(0);
        yield* Ref.set(
          thread.afterLaunch,
          Ref.update(launchCount, (count) => count + 1),
        );
        yield* linkTo(
          sender.links,
          peer,
          code === "capability_denied" ? "read-only" : "full-access",
        );
        yield* seedParent(sender);
        const request = {
          task: "Check the release.",
          clientRequestId: "correct-rejected-launch",
          recordToScratchpad: { heading: "Release audit" },
          target: {
            environmentId: box.environmentId,
            projectId: code === "invalid_request" ? ProjectId.make("missing-project") : boxProject,
            providerInstanceId: boxClaude.instanceId,
            model: code === "model_unavailable" ? "removed-model" : boxClaude.models[0]!.slug,
          },
        };
        const scope = yield* teamScratchpadScope(parentThreadId);
        const commandId = RemoteDelegation.remoteDelegationCommandId(
          parentScope.requestNamespace,
          request.clientRequestId,
        );
        const taskId = derive.delegatedTaskNode({ commandId });
        const rejected = yield* sender.call("delegate_task", request);
        expect(rejected.isError).toBe(true);
        expect(JSON.stringify(rejected.content)).toContain(code);
        expect(calls).toEqual(["ec_thread_launch"]);
        expect(yield* Ref.get(launchCount)).toBe(0);
        expect(yield* readTeamDelegatedTaskContext(scope, taskId)).toBeUndefined();
        if (code === "capability_denied") yield* linkTo(sender.links, peer, "full-access");
        const corrected = {
          ...request,
          target: { ...request.target, projectId: boxProject, model: boxClaude.models[0]!.slug },
        };
        const accepted = yield* sender.call("delegate_task", corrected);
        expect(accepted.structuredContent, JSON.stringify(accepted.content)).toMatchObject({
          taskId,
        });
        expect(calls).toEqual(["ec_thread_launch", "ec_thread_launch"]);
        expect(yield* Ref.get(launchCount)).toBe(1);
        expect((yield* sender.call("delegate_task", corrected)).structuredContent).toMatchObject({
          taskId,
        });
        expect(calls).toEqual(["ec_thread_launch", "ec_thread_launch"]);
        expect(yield* Ref.get(launchCount)).toBe(1);
        expect(yield* readTeamDelegatedTaskContext(scope, taskId)).toMatchObject({
          taskId,
          recordToScratchpad: request.recordToScratchpad,
        });
        expect(
          (yield* sender.projections.getThreadRecords(parentThreadId, ["subagents"])).subagents,
        ).toHaveLength(1);
      }),
    ).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "ec-rejected-linked-registration-" }).pipe(
          Layer.provideMerge(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
        ),
      ),
    ),
);

it.effect.each(["admission delete", "registration removal"] as const)(
  "linked peer acceptance resumes a confirmed refusal after failed %s",
  (failure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const refuse = yield* Deferred.make<void>();
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(
          thread,
          Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(refuse))),
        );
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const sql = Context.get(database, SqlClient.SqlClient);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const { calls, fetch } = captureLaunchCalls(yield* FetchHttpClient.Fetch);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build, Effect.provideService(FetchHttpClient.Fetch, fetch));
        const sender = yield* makeLaptop(database, offers, linking);
        yield* linkTo(sender.links, peer, "full-access");
        yield* seedParent(sender);
        const team = yield* teamScratchpadScope(parentThreadId);
        const checklist = yield* mutateTeamChecklist(team, {
          action: "add_item",
          text: "Run smoke checks.",
        });
        const checklistItemId = checklist.items[0]!.id;
        const request = {
          task: "Run smoke checks.",
          clientRequestId: "recover-refused-launch",
          recordToScratchpad: { heading: "Rejected audit" },
          target: {
            environmentId: box.environmentId,
            projectId: ProjectId.make("missing-project"),
          },
        };
        const commandId = RemoteDelegation.remoteDelegationCommandId(
          parentScope.requestNamespace,
          request.clientRequestId,
        );
        const taskId = derive.delegatedTaskNode({ commandId });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const registrationPath = path.join(team.dir, "delegated-tasks.json");
        const pending = yield* sender
          .call("delegate_task", { ...request, checklistItemId })
          .pipe(Effect.forkScoped);
        yield* Effect.raceFirst(
          Deferred.await(checking),
          Fiber.join(pending).pipe(
            Effect.map((reply) => expect.unreachable(JSON.stringify(reply.content))),
          ),
        );
        const intent = yield* fs.readFileString(registrationPath);
        expect((yield* readTeamChecklist(team)).items).toMatchObject([
          { id: checklistItemId, status: "in_progress", claim: commandId },
        ]);
        const reservation = sql<{
          attemptId: string;
        }>`SELECT json_extract(value, '$.attemptId') AS attemptId
          FROM remote_delegation_admissions WHERE id = ${commandId}`;
        const original = yield* reservation;
        expect(original).toHaveLength(1);
        if (failure === "admission delete") {
          yield* sql`CREATE TRIGGER fail_admission_delete BEFORE DELETE ON remote_delegation_admissions
            BEGIN SELECT RAISE(ABORT, 'injected admission delete failure'); END`;
        } else {
          // The actual team store rejects malformed history instead of silently rewriting it.
          yield* fs.writeFileString(registrationPath, "invalid JSON");
        }
        yield* Deferred.succeed(refuse, undefined);
        const response = yield* Fiber.join(pending);
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response.content)).toContain("invalid_request");
        expect(calls).toEqual(["ec_thread_launch"]);
        expect(yield* reservation).toEqual(original);
        if (failure === "admission delete") {
          expect(yield* readTeamDelegatedTaskContext(team, taskId)).toBeUndefined();
          yield* sql`DROP TRIGGER fail_admission_delete`;
        }

        const restarted = yield* makeLaptop(database, offers, linking);
        const corrected = {
          ...request,
          recordToScratchpad: { heading: "Corrected audit" },
          target: { ...request.target, projectId: boxProject },
        };
        if (failure === "registration removal") {
          const blocked = yield* restarted.call("delegate_task", corrected);
          expect(blocked.isError).toBe(true);
          expect(yield* reservation).toEqual(original);
          expect(calls).toEqual(["ec_thread_launch"]);
          expect((yield* readTeamChecklist(team)).items).toMatchObject([
            { id: checklistItemId, status: "in_progress", claim: commandId },
          ]);
          yield* fs.writeFileString(registrationPath, intent);
        }
        const accepted = yield* restarted.call("delegate_task", corrected);
        expect(accepted.structuredContent, JSON.stringify(accepted.content)).toMatchObject({
          taskId,
        });
        expect(yield* reservation).not.toEqual(original);
        expect((yield* readTeamChecklist(team)).items).toMatchObject([
          { id: checklistItemId, status: "pending" },
        ]);
        expect((yield* restarted.call("delegate_task", corrected)).structuredContent).toMatchObject(
          {
            taskId,
          },
        );
        expect(calls).toEqual(["ec_thread_launch", "ec_thread_launch"]);
        expect([...(yield* Ref.get(thread.launchedIds))]).toHaveLength(1);
        expect(yield* readTeamDelegatedTaskContext(team, taskId)).toMatchObject({
          taskId,
          recordToScratchpad: corrected.recordToScratchpad,
        });
      }),
    ).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "ec-refusal-cleanup-recovery-" }).pipe(
          Layer.provideMerge(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
        ),
      ),
    ),
);

it.effect.each(["completed", "interrupt requested"] as const)(
  "linked peer acceptance preserves admission and registration after a definitive refusal when the parent is %s",
  (parentState) =>
    Effect.scoped(
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const refuse = yield* Deferred.make<void>();
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(
          thread,
          Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(refuse))),
        );
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const { calls, fetch } = captureLaunchCalls(yield* FetchHttpClient.Fetch);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build, Effect.provideService(FetchHttpClient.Fetch, fetch));
        const sender = yield* makeLaptop(database, offers, linking);
        yield* linkTo(sender.links, peer, "full-access");
        yield* seedParent(sender);
        const request = {
          task: "Audit the release.",
          clientRequestId: "refused-after-parent-stops",
          recordToScratchpad: { heading: "Release audit" },
          target: {
            environmentId: box.environmentId,
            projectId: ProjectId.make("missing-project"),
          },
        };
        const scope = yield* teamScratchpadScope(parentThreadId);
        const commandId = RemoteDelegation.remoteDelegationCommandId(
          parentScope.requestNamespace,
          request.clientRequestId,
        );
        const taskId = derive.delegatedTaskNode({ commandId });
        const pending = yield* sender.call("delegate_task", request).pipe(Effect.forkScoped);
        yield* Deferred.await(checking);
        expect(calls).toEqual(["ec_thread_launch"]);
        const sql = Context.get(database, SqlClient.SqlClient);
        const reservation = sql`SELECT json_extract(value, '$.attemptId') AS attemptId
          FROM remote_delegation_admissions WHERE id = ${commandId}`;
        const before = yield* reservation;
        expect(before).toHaveLength(1);
        const registration = yield* readTeamDelegatedTaskContext(scope, taskId);
        expect(registration).toMatchObject({
          taskId,
          recordToScratchpad: request.recordToScratchpad,
        });

        const now = yield* DateTime.now;
        const run = (yield* sender.projections.getRun(parentThreadId, parentRunId))!;
        const event = {
          id: EventId.make("parent-stopped-before-refusal"),
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
        };
        yield* sender.sink.write({
          events: [
            parentState === "completed"
              ? {
                  ...event,
                  type: "run.updated",
                  payload: { ...run, status: "completed", completedAt: now },
                }
              : {
                  ...event,
                  type: "turn-item.updated",
                  payload: {
                    id: TurnItemId.make("interrupt-before-refusal"),
                    threadId: parentThreadId,
                    runId: parentRunId,
                    nodeId: parentRootNode,
                    providerThreadId: run.providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "completed",
                    title: "Interrupt requested",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "run_interrupt_request",
                    message: "Stop",
                  },
                },
          ],
        });
        if (parentState === "interrupt requested") {
          expect(
            yield* sender.projections.hasRunInterruptRequest(parentThreadId, parentRunId),
          ).toBe(true);
        }
        yield* Deferred.succeed(refuse, undefined);
        const refused = yield* Fiber.join(pending);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("invalid_request");
        expect(yield* reservation).toEqual(before);
        expect(yield* readTeamDelegatedTaskContext(scope, taskId)).toEqual(registration);

        const replay = yield* sender.call("delegate_task", request);
        expect(replay.isError).toBe(true);
        expect(calls).toEqual(["ec_thread_launch", "ec_thread_launch_lookup"]);
        expect(yield* reservation).toEqual(before);
        expect(yield* readTeamDelegatedTaskContext(scope, taskId)).toEqual(registration);
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "ec-late-linked-refusal-" }).pipe(
          Layer.provideMerge(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
        ),
      ),
    ),
);

it.effect(
  "linked peer acceptance keeps a superseding reservation when a stale rejection arrives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(
          thread,
          Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
        );
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build);
        const sender = yield* makeLaptop(database, offers, linking);
        yield* linkTo(sender.links, peer, "full-access");
        yield* seedParent(sender);
        const request = {
          task: "Audit the release.",
          clientRequestId: "stale-project-rejection",
          target: {
            environmentId: box.environmentId,
            projectId: ProjectId.make("missing-project"),
            providerInstanceId: boxClaude.instanceId,
            model: boxClaude.models[0]!.slug,
          },
        };
        const caller = yield* McpInvocationContext.requireThreadScope(parentScope, "delegate_task");
        const pending = yield* sender.remote
          .delegate(caller, request)
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(checking);
        const commandId = RemoteDelegation.remoteDelegationCommandId(
          parentScope.requestNamespace,
          request.clientRequestId,
        );
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* sql`UPDATE remote_delegation_admissions SET value = CAST(json_set(value, '$.attemptId', 'new-attempt') AS BLOB) WHERE id = ${commandId}`;
        yield* Deferred.succeed(proceed, undefined);
        expect((yield* Fiber.join(pending)).message).toContain("admission has changed");
        expect(
          yield* sql`SELECT json_extract(value, '$.attemptId') AS attempt FROM remote_delegation_admissions WHERE id = ${commandId}`,
        ).toEqual([{ attempt: "new-attempt" }]);
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("linked peer acceptance rejects a fresh launch when Single Agent wins admission", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const ready = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const a = yield* makeLaptop(database, offers, undefined, Effect.void, {
        providers: [boxClaude],
        beforeResolveProject: Deferred.succeed(ready, undefined).pipe(
          Effect.andThen(Deferred.await(proceed)),
        ),
      });
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const now = yield* DateTime.now;
      yield* a.settings.updateSettings({
        providerInstances: { [boxClaude.instanceId]: { driver: boxClaude.driver, enabled: true } },
      });
      const selection = { instanceId: boxClaude.instanceId, model: boxClaude.models[0]!.slug };
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        threadId: parentThreadId,
        commandId: CommandId.make("set-team"),
        agentRoleAssignments: { coder: selection },
      });
      yield* setAcceptedSlot(a, "team1", 1);
      const request = {
        task: "Run the suite.",
        teammateId: "coder",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        clientRequestId: "linked-admission-race",
      };
      const pending = yield* a.call("delegate_task", request).pipe(Effect.forkScoped);
      yield* Effect.raceFirst(
        Deferred.await(ready),
        Fiber.join(pending).pipe(
          Effect.flatMap((result) =>
            Effect.die(
              new Error(
                "Linked call returned before project resolution: " + JSON.stringify(result.content),
              ),
            ),
          ),
        ),
      );
      yield* setAcceptedSlot(a, null, 2);
      yield* Deferred.succeed(proceed, undefined);
      const refused = yield* Fiber.join(pending);
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("parent_not_active");
      expect(yield* Ref.get(thread.launched)).toBeNull();
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(0);
      yield* setAcceptedSlot(a, "team1", 3);
      const accepted = yield* a.call("delegate_task", request);
      expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
      const [task] = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(task).toMatchObject({ teamSlot: "team1", modelSelection: selection });
      yield* setAcceptedSlot(a, null, 4);
      const retried = yield* a.call("delegate_task", request);
      expect(retried.structuredContent).toMatchObject({
        taskId: task!.id,
        remoteChild: { threadId: task!.remoteChild!.threadId },
      });
      const single = yield* a.call("delegate_task", {
        ...request,
        clientRequestId: "new-in-single",
      });
      expect(JSON.stringify(single.content)).toContain("capability_denied");
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
      const parentRun = (yield* a.projections.getRun(parentThreadId, parentRunId))!;
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("completed-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            occurredAt: now,
            payload: { ...parentRun, status: "completed", completedAt: now },
          },
        ],
      });
      const afterCompletion = yield* a.call("delegate_task", request);
      expect(afterCompletion.structuredContent).toMatchObject({ taskId: task!.id });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  "Single Agent",
  "completed parent",
  "a local receipt write failure during recovery",
  "revoked link",
  "disconnected link",
  "re-paired link",
  "admission without grant",
  "revocation after concurrent recovery",
  "legacy admission",
] as const)(
  "linked peer acceptance replays the admitted launch after losing its response and restarting with %s",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build);
        const launched = yield* Deferred.make<void>();
        const request = {
          task: "Run the original suite.",
          clientRequestId: "lost-response",
          teammateId: "coder",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
        };
        const original = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking, Effect.void, {
              providers: [boxClaude],
            });
            yield* seedParent(before);
            yield* linkTo(before.links, b, "full-access");
            yield* before.settings.updateSettings({
              providerInstances: {
                [boxClaude.instanceId]: { driver: boxClaude.driver, enabled: true },
              },
            });
            yield* before.orchestrator.dispatch({
              type: "thread.metadata.update",
              threadId: parentThreadId,
              commandId: CommandId.make("original-roster"),
              agentRoleAssignments: {
                coder: { instanceId: boxClaude.instanceId, model: boxClaude.models[0]!.slug },
              },
            });
            yield* setAcceptedSlot(before, "team1", 1);
            yield* Ref.set(
              thread.afterLaunch,
              Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.never)),
            );
            const pending = yield* before.call("delegate_task", request).pipe(Effect.forkScoped);
            yield* Deferred.await(launched);
            yield* Fiber.interrupt(pending);
            expect(
              (yield* before.projections.getThreadRecords(parentThreadId, ["subagents"])).subagents,
            ).toHaveLength(0);
            return {
              id: yield* Ref.get(thread.launched),
              prompt: yield* Ref.get(thread.message),
              selection: (yield* Ref.get(thread.launchedWith))?.modelSelection,
            };
          }),
        );
        const retryLaunches = yield* Ref.make(0);
        yield* Ref.set(
          thread.afterLaunch,
          Ref.update(retryLaunches, (n) => n + 1),
        );
        const after = yield* makeLaptop(database, offers, linking);
        yield* setAcceptedSlot(after, null, 2);
        if (state !== "Single Agent") {
          const now = yield* DateTime.now;
          const run = (yield* after.projections.getRun(parentThreadId, parentRunId))!;
          yield* after.sink.write({
            events: [
              {
                id: EventId.make("completed-before-recovery"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
          });
        }
        const changed = yield* after.call("delegate_task", {
          ...request,
          task: "A different prompt.",
        });
        expect(JSON.stringify(changed.content)).toContain("invalid_request");
        const wrongSession = yield* after.call("delegate_task", request, {
          ...parentScope,
          thread: { ...parentScope.thread!, providerSessionId: "different-session" },
        });
        expect(wrongSession.isError).toBe(true);
        const differentDestination = yield* after.call("delegate_task", {
          ...request,
          target: { ...request.target, environmentId: "different-environment" },
        });
        expect(differentDestination.isError).toBe(true);
        const fresh = yield* after.call("delegate_task", { ...request, clientRequestId: "fresh" });
        expect(JSON.stringify(fresh.content)).toContain(
          state === "Single Agent" ? "capability_denied" : "parent_not_active",
        );
        if (state !== "Single Agent") {
          const local = yield* after.call("delegate_task", { task: request.task });
          expect(JSON.stringify(local.content)).toContain("parent_not_active");
          const unrelated = yield* after.call("delegate_task", request, {
            ...parentScope,
            thread: { ...parentScope.thread!, threadId: ThreadId.make("unrelated") },
          });
          expect(unrelated.isError).toBe(true);
          const otherTool = yield* after.call("task_status", { taskId: "unrecorded" });
          expect(JSON.stringify(otherTool.content)).toContain("parent_not_active");
        }
        expect(yield* Ref.get(retryLaunches)).toBe(0);
        if (
          state === "disconnected link" ||
          state === "re-paired link" ||
          state === "admission without grant" ||
          state === "revoked link" ||
          state === "legacy admission"
        ) {
          if (state === "re-paired link") yield* linkTo(after.links, b, "full-access");
          if (state === "disconnected link") yield* after.links.unlink(box.environmentId);
          if (state === "revoked link") {
            const [session] = yield* b.linkedSessions;
            yield* b.auth.revokeSession(session!.sessionId);
          }
          if (state === "legacy admission" || state === "admission without grant") {
            const sql = Context.get(database, SqlClient.SqlClient);
            const key = RemoteDelegation.remoteDelegationCommandId(
              parentScope.requestNamespace,
              request.clientRequestId,
            );
            yield* sql`
              UPDATE remote_delegation_admissions
              SET value = CAST(json_remove(CAST(value AS TEXT), ${state === "legacy admission" ? "$.requestFingerprint" : "$.grantId"}) AS BLOB)
              WHERE id = ${key}
            `;
          }
          const refused = yield* after.call("delegate_task", request);
          expect(refused.isError).toBe(true);
          const reason = {
            "disconnected link": "not linked to",
            "re-paired link": "original link",
            "admission without grant": "original link",
            "revoked link": "no longer accepts this link",
            "legacy admission": "invalid_request",
          }[state];
          expect(JSON.stringify(refused.content)).toContain(reason);
          if (state === "re-paired link") {
            const lookup = () =>
              after.forwarding
                .call(
                  parentScope,
                  ProjectToolkit.tools.ec_thread_launch_lookup,
                  box.environmentId,
                  {
                    projectId: boxProject,
                    clientRequestId: `delegate:${parentThreadId}:${request.clientRequestId}`,
                  },
                )
                .pipe(Effect.flip);
            expect((yield* lookup()).code).toBe("thread_not_found");
            yield* linkTo(after.links, b, "read-only");
            expect((yield* lookup()).code).toBe("capability_denied");
          }
          expect(yield* Ref.get(retryLaunches)).toBe(0);
          expect(
            (yield* after.projections.getThreadRecords(parentThreadId, ["subagents"])).subagents,
          ).toHaveLength(0);
          expect([...(yield* Ref.get(thread.launchedIds))]).toEqual([original.id]);
          return;
        }
        if (state === "revocation after concurrent recovery") {
          const winner = yield* after.call("delegate_task", request);
          expect(winner.structuredContent).toMatchObject({
            remoteChild: { threadId: original.id },
          });
          const [session] = yield* b.linkedSessions;
          yield* b.auth.revokeSession(session!.sessionId);
          yield* Ref.set(retryLaunches, 0);
          // The other caller proved the pending fingerprint before waiting on the command lock.
          const caller = yield* McpInvocationContext.requireThreadScope(
            parentScope,
            "delegate_task",
          );
          const refused = yield* after.remote
            .delegate(caller, request, request, true)
            .pipe(Effect.flip);
          expect(refused.message).toContain("no longer accepts this link");
          expect(yield* Ref.get(retryLaunches)).toBe(0);
          expect([...(yield* Ref.get(thread.launchedIds))]).toEqual([original.id]);
          return;
        }
        if (state === "a local receipt write failure during recovery") {
          yield* Ref.set(thread.reportRuns, [
            {
              id: boxRunId,
              ordinal: 1,
              status: "completed",
              userMessageId: MessageId.make(original.id!),
            },
            { id: boxLaterRunId, ordinal: 2, status: "running" },
          ]);
          const sql = Context.get(database, SqlClient.SqlClient);
          const commandId = RemoteDelegation.remoteDelegationCommandId(
            parentScope.requestNamespace,
            request.clientRequestId,
          );
          yield* sql`
            CREATE TRIGGER fail_remote_receipt BEFORE INSERT ON orchestration_command_receipts
            WHEN NEW.command_type = 'delegated_task.remote.request'
            BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END
          `;
          const refused = yield* after.call("delegate_task", request);
          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("Unable to record the delegated task.");
          expect(yield* Ref.get(thread.stops)).toEqual([]);
          expect(yield* Ref.get(retryLaunches)).toBe(0);
          expect(
            yield* sql`SELECT id FROM remote_delegation_admissions WHERE id = ${commandId}`,
          ).toEqual([{ id: commandId }]);
          expect(
            (yield* after.projections.getThreadRecords(parentThreadId, ["subagents"])).subagents,
          ).toHaveLength(0);
          yield* sql`DROP TRIGGER fail_remote_receipt`;
        }
        const reply = yield* after.call("delegate_task", request);
        expect(reply.isError, JSON.stringify(reply.content)).toBe(false);
        expect(reply.structuredContent).toMatchObject({ remoteChild: { threadId: original.id } });
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        const tracked = yield* after.call("task_status", {
          taskId: (reply.structuredContent as { taskId: string }).taskId,
        });
        expect(tracked.structuredContent).toMatchObject({ remoteChild: { threadId: original.id } });
        expect([...(yield* Ref.get(thread.launchedIds))]).toEqual([original.id]);
        expect(yield* Ref.get(retryLaunches)).toBe(0);
        expect(yield* Ref.get(thread.message)).toEqual(original.prompt);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(original.selection);
        expect(
          (yield* after.projections.getThreadRecords(parentThreadId, ["subagents"])).subagents,
        ).toMatchObject([
          {
            runId: parentRunId,
            modelSelection: original.selection,
            remoteChild: { threadId: original.id, runId: boxRunId },
          },
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { failure: "HTTP failure", expected: "503" },
  { failure: "HTTP 404 followed by a tool refusal", expected: "invalid_request" },
  { failure: "HTTP authentication failure", expected: "capability_denied" },
  { failure: "transport loss", expected: "orchestration_error" },
  { failure: "JSON-RPC error", expected: "invalid_request" },
  { failure: "incomplete tool error", expected: "orchestration_error" },
  { failure: "mismatched tool response", expected: "invalid_request" },
  { failure: "mismatched mode refusal response", expected: "runtime_mode_escalation_denied" },
  { failure: "non-object structured content", expected: "invalid_request" },
  { failure: "unsupported refusal media type", expected: "invalid_request" },
] as const)(
  "linked peer acceptance only looks up the launch after $failure on the initial submission",
  ({ failure, expected }) =>
    Effect.gen(function* () {
      const nativeFetch = yield* FetchHttpClient.Fetch;
      const calls: string[] = [];
      const fetch: typeof nativeFetch = async (input, init) => {
        if (init?.body instanceof Uint8Array) {
          const body = new TextDecoder().decode(init.body);
          if (body.startsWith("{")) {
            const rpc = JSON.parse(body);
            const name = rpc.params?.name;
            if (
              rpc.method === "tools/call" &&
              (name === "ec_thread_launch" || name === "ec_thread_launch_lookup")
            ) {
              calls.push(name);
              if (name === "ec_thread_launch" && calls.length === 1) {
                switch (failure) {
                  case "HTTP failure":
                    return new Response(null, { status: 503 });
                  case "HTTP 404 followed by a tool refusal":
                    return new Response(null, { status: 404 });
                  case "HTTP authentication failure":
                    return new Response(null, { status: 401 });
                  case "transport loss":
                    throw new TypeError("Peer response lost");
                  case "JSON-RPC error":
                    return Response.json({
                      jsonrpc: "2.0",
                      id: rpc.id,
                      error: { code: -32602, message: "Invalid params" },
                    });
                  case "incomplete tool error":
                  case "mismatched tool response":
                  case "mismatched mode refusal response":
                  case "non-object structured content":
                  case "unsupported refusal media type":
                    return Response.json(
                      {
                        jsonrpc: "2.0",
                        id: failure.startsWith("mismatched") ? 0 : rpc.id,
                        result: {
                          isError: true,
                          ...(failure === "non-object structured content" && {
                            structuredContent: "not an object",
                          }),
                          content: [
                            {
                              type: "text",
                              text: JSON.stringify({
                                code:
                                  failure === "mismatched mode refusal response"
                                    ? expected
                                    : "invalid_request",
                                ...(failure !== "incomplete tool error" && { message: "Refused" }),
                              }),
                            },
                          ],
                        },
                      },
                      failure === "unsupported refusal media type"
                        ? { headers: { "content-type": "text/plain" } }
                        : undefined,
                    );
                }
              }
            }
          }
        }
        return nativeFetch(input, init);
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(
            laptop,
            undefined,
            Layer.succeedContext(database),
          ).pipe(Layer.build);
          const a = yield* makeLaptop(database, offers, linking);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const afterRenewal = failure === "HTTP 404 followed by a tool refusal";
          const request = {
            task: "Run the suite.",
            target: {
              environmentId: box.environmentId,
              projectId: afterRenewal ? ProjectId.make("missing-project") : boxProject,
            },
            clientRequestId: "before-first-submission",
          };
          const first = yield* a.call("delegate_task", request);
          expect(first.isError).toBe(true);
          expect(JSON.stringify(first.content)).toContain(expected);
          expect(calls).toEqual(
            afterRenewal ? ["ec_thread_launch", "ec_thread_launch"] : ["ec_thread_launch"],
          );
          const sql = Context.get(database, SqlClient.SqlClient);
          const commandId = RemoteDelegation.remoteDelegationCommandId(
            parentScope.requestNamespace,
            request.clientRequestId,
          );
          const reservation = sql<{
            attemptId: string;
          }>`SELECT json_extract(value, '$.attemptId') AS attemptId
            FROM remote_delegation_admissions WHERE id = ${commandId}`;
          const before = yield* reservation;
          expect(before).toHaveLength(1);
          calls.length = 0;
          for (const _attempt of [1, 2]) {
            const retry = yield* a.call("delegate_task", request);
            expect(retry.isError).toBe(true);
            expect(JSON.stringify(retry.content)).toContain("not found");
          }
          expect(calls).toEqual(["ec_thread_launch_lookup", "ec_thread_launch_lookup"]);
          expect(yield* reservation).toEqual(before);
          expect(yield* Ref.get(thread.launched)).toBeNull();
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  { scenario: "current JSON reply", stale: false, event: undefined, released: true },
  { scenario: "earlier overlapping JSON reply", stale: true, event: undefined, released: false },
  { scenario: "named SSE message", stale: false, event: "message", released: true },
  { scenario: "default SSE message", stale: false, event: "", released: true },
  { scenario: "non-message SSE event", stale: false, event: "notification", released: false },
  {
    scenario: "SSE reply followed by a heartbeat",
    stale: false,
    event: "",
    tail: "heartbeat",
    released: true,
  },
  {
    scenario: "SSE reply cut off before dispatch",
    stale: false,
    event: "",
    tail: "incomplete",
    released: false,
  },
])(
  "linked peer acceptance correlates refusal evidence from $scenario",
  ({ stale, event, tail, released }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeFetch = yield* FetchHttpClient.Fetch;
        const earlier = Promise.withResolvers<{ id: string | number; session: string | null }>();
        const finishEarlier = Promise.withResolvers<void>();
        const secondPosted = Promise.withResolvers<void>();
        const finishSecond = Promise.withResolvers<void>();
        const calls: string[] = [];
        const refusal = (id: string | number) => ({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: '{"code":"invalid_request","message":"Refused"}' }],
          },
        });
        const fetch: typeof nativeFetch = async (input, init) => {
          if (!(init?.body instanceof Uint8Array)) return nativeFetch(input, init);
          const body = new TextDecoder().decode(init.body);
          if (!body.startsWith("{")) return nativeFetch(input, init);
          const rpc = JSON.parse(body);
          const name = rpc.params?.name;
          if (
            rpc.method !== "tools/call" ||
            (name !== "ec_thread_launch" && name !== "ec_thread_launch_lookup")
          ) {
            return nativeFetch(input, init);
          }
          calls.push(name);
          if (name === "ec_thread_launch") {
            const session = new Headers(init.headers).get("mcp-session-id");
            if (calls.length === 1) {
              earlier.resolve({ id: rpc.id, session });
              await finishEarlier.promise;
              return Response.json(refusal(rpc.id));
            }
            if (calls.length === 2) {
              const previous = await earlier.promise;
              expect(session).not.toBeNull();
              expect(session).toBe(previous.session);
              secondPosted.resolve();
              await finishSecond.promise;
              const reply = refusal(stale ? previous.id : rpc.id);
              if (event === undefined) return Response.json(reply);
              const eventField = event === "" ? "" : `event: ${event}\r\n`;
              const frame = `: heartbeat\r\n\r\ndata: ${JSON.stringify(reply)}\r\n${eventField}`;
              const end = tail === "incomplete" ? "" : "\r\n";
              const heartbeat = tail === "heartbeat" ? ": heartbeat\r\n" : "";
              return new Response(frame + end + heartbeat, {
                headers: { "content-type": "text/event-stream" },
              });
            }
          }
          return nativeFetch(input, init);
        };
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(thread);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build, Effect.provideService(FetchHttpClient.Fetch, fetch));
        const sender = yield* makeLaptop(database, offers, linking);
        yield* linkTo(sender.links, peer, "full-access");
        yield* seedParent(sender);
        const request = {
          task: "Run the suite.",
          target: { environmentId: box.environmentId, projectId: boxProject },
          clientRequestId: "response-under-test",
        };
        const earlierLaunch = yield* sender
          .call("delegate_task", { ...request, clientRequestId: "earlier-response" })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => earlier.promise);
        const pending = yield* sender.call("delegate_task", request).pipe(Effect.forkScoped);
        yield* Effect.promise(() => secondPosted.promise);

        const sql = Context.get(database, SqlClient.SqlClient);
        const admission = (clientRequestId: string) => {
          const commandId = RemoteDelegation.remoteDelegationCommandId(
            parentScope.requestNamespace,
            clientRequestId,
          );
          return sql<{ attemptId: string }>`
            SELECT json_extract(value, '$.attemptId') AS attemptId
            FROM remote_delegation_admissions WHERE id = ${commandId}
          `;
        };
        const original = yield* admission(request.clientRequestId);
        finishSecond.resolve();
        const first = yield* Fiber.join(pending);
        finishEarlier.resolve();
        expect((yield* Fiber.join(earlierLaunch)).isError).toBe(true);
        expect(first.isError).toBe(true);
        expect(JSON.stringify(first.content)).toContain("invalid_request");
        expect(calls).toEqual(["ec_thread_launch", "ec_thread_launch"]);
        expect(yield* admission("earlier-response")).toEqual([]);
        expect(original).toHaveLength(1);
        expect(yield* admission(request.clientRequestId)).toEqual(released ? [] : original);

        const retry = yield* sender.call("delegate_task", request);
        expect(calls[2]).toBe(released ? "ec_thread_launch" : "ec_thread_launch_lookup");
        expect(retry.isError).toBe(!released);
        if (released) {
          expect(yield* Ref.get(thread.launched)).not.toBeNull();
        } else {
          expect(JSON.stringify(retry.content)).toContain("not found");
          expect(yield* admission(request.clientRequestId)).toEqual(original);
          expect(yield* Ref.get(thread.launched)).toBeNull();
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["launch", "lookup", "neither"] as const)(
  "linked peer acceptance checks the wire ID when overlapping success replies mismatch on %s",
  (mismatch) =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeFetch = yield* FetchHttpClient.Fetch;
        const earlier = Promise.withResolvers<{ response: Response; session: string | null }>();
        const finishEarlier = Promise.withResolvers<void>();
        const calls: Array<{ name: string; id: number }> = [];
        const fetch: typeof nativeFetch = async (input, init) => {
          if (!(init?.body instanceof Uint8Array)) return nativeFetch(input, init);
          const body = new TextDecoder().decode(init.body);
          if (!body.startsWith("{")) return nativeFetch(input, init);
          const rpc = JSON.parse(body);
          const name = rpc.params?.name;
          if (
            rpc.method !== "tools/call" ||
            (name !== "ec_thread_launch" && name !== "ec_thread_launch_lookup")
          ) {
            return nativeFetch(input, init);
          }
          calls.push({ name, id: rpc.id });
          const index = calls.length;
          const session = new Headers(init.headers).get("mcp-session-id");
          const response = await nativeFetch(input, init);
          if (index === 1) {
            earlier.resolve({ response: response.clone(), session });
            await finishEarlier.promise;
          } else if (index === 2) {
            const previous = await earlier.promise;
            expect(session).not.toBeNull();
            expect(session).toBe(previous.session);
            if (mismatch === "launch") return previous.response.clone();
            if (mismatch === "lookup") return new Response(null, { status: 502 });
          } else if (index === 3 && mismatch === "lookup") {
            return (await earlier.promise).response.clone();
          }
          return response;
        };

        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(thread);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          undefined,
          Layer.succeedContext(database),
        ).pipe(Layer.build, Effect.provideService(FetchHttpClient.Fetch, fetch));
        const sender = yield* makeLaptop(database, offers, linking);
        yield* linkTo(sender.links, peer, "full-access");
        yield* seedParent(sender);
        const request = {
          task: "Run the suite.",
          target: { environmentId: box.environmentId, projectId: boxProject },
          clientRequestId: "success-under-test",
        };
        const earlierLaunch = yield* sender
          .call("delegate_task", { ...request, clientRequestId: "earlier-success" })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => earlier.promise);
        const earlierChild = yield* Ref.get(thread.launched);
        const first = yield* sender.call("delegate_task", request);
        const currentChild = yield* Ref.get(thread.launched);
        expect(earlierChild).not.toBeNull();
        expect(currentChild).not.toBeNull();
        expect(currentChild).not.toBe(earlierChild);

        const records = sender.projections.getThreadRecords(parentThreadId, ["subagents"]);
        const commandId = RemoteDelegation.remoteDelegationCommandId(
          parentScope.requestNamespace,
          request.clientRequestId,
        );
        const sql = Context.get(database, SqlClient.SqlClient);
        const admission = sql<{ attemptId: string; refused: boolean | null }>`
          SELECT json_extract(value, '$.attemptId') AS attemptId,
            json_extract(value, '$.refused') AS refused
          FROM remote_delegation_admissions WHERE id = ${commandId}
        `;
        let accepted = first;
        if (mismatch !== "neither") {
          expect(first.isError, JSON.stringify(first.content)).toBe(true);
          expect((yield* records).subagents).toEqual([]);
          const original = yield* admission;
          expect(original).toEqual([{ attemptId: expect.any(String), refused: null }]);
          if (mismatch === "lookup") {
            const staleLookup = yield* sender.call("delegate_task", request);
            expect(staleLookup.isError, JSON.stringify(staleLookup.content)).toBe(true);
            expect((yield* records).subagents).toEqual([]);
            expect(yield* admission).toEqual(original);
          }
          accepted = yield* sender.call("delegate_task", request);
        }

        expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
        expect(accepted.structuredContent).toMatchObject({
          remoteChild: { threadId: currentChild },
        });
        expect((yield* records).subagents).toHaveLength(1);
        finishEarlier.resolve();
        const previous = yield* Fiber.join(earlierLaunch);
        expect(previous.structuredContent).toMatchObject({
          remoteChild: { threadId: earlierChild },
        });
        expect((yield* records).subagents).toHaveLength(2);
        expect(calls.map(({ name }) => name)).toEqual([
          "ec_thread_launch",
          "ec_thread_launch",
          ...(mismatch === "neither" ? [] : ["ec_thread_launch_lookup"]),
          ...(mismatch === "lookup" ? ["ec_thread_launch_lookup"] : []),
        ]);
        expect(new Set(calls.map(({ id }) => id)).size).toBe(calls.length);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { scenario: "HTTP 307", redirectStatus: 307, malformed: undefined, media: "json" },
  { scenario: "HTTP 308", redirectStatus: 308, malformed: undefined, media: "json" },
  { scenario: "unknown launch block", malformed: "launch", media: "json" },
  { scenario: "incomplete lookup block", malformed: "lookup", media: "sse" },
  {
    scenario: "non-object launch structuredContent",
    malformed: "launch",
    malformedFields: { structuredContent: "not an object" },
    media: "json",
  },
  {
    scenario: "non-object launch _meta",
    malformed: "launch",
    malformedFields: { _meta: [] },
    media: "sse",
  },
  {
    scenario: "non-object lookup structuredContent",
    malformed: "lookup",
    malformedFields: { structuredContent: null },
    media: "sse",
  },
  {
    scenario: "non-object lookup _meta",
    malformed: "lookup",
    malformedFields: { _meta: false },
    media: "sse",
  },
  { scenario: "valid JSON launch", malformed: undefined, media: "json" },
  { scenario: "valid SSE launch", malformed: undefined, media: "sse" },
] as const)("linked peer acceptance requires a direct, valid receipt after $scenario", (fixture) =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(
        laptop,
        undefined,
        Layer.succeedContext(database),
      ).pipe(Layer.build);
      const origin = "https://peer.example";
      const link = {
        environmentId: box.environmentId,
        label: box.label,
        urls: [origin],
        access: "full-access",
        linkedAt: DateTime.makeUnsafe(0),
        expiresAt: DateTime.makeUnsafe(60_000),
        lastReachedAt: null,
        lastError: null,
      } as const;
      const child = { threadId: ThreadId.make("fixture-child"), runId: boxRunId };
      const calls: string[] = [];
      const redirectStatus = "redirectStatus" in fixture ? fixture.redirectStatus : undefined;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        expect(String(input)).toBe(`${origin}/mcp`);
        expect(init?.method).toBe("POST");
        if (!(init?.body instanceof Uint8Array)) throw new Error("Missing fixture MCP body");
        const rpc = JSON.parse(new TextDecoder().decode(init.body));
        if (rpc.method === "initialize") {
          calls.push(rpc.method);
          return new Response(null, { headers: { "mcp-session-id": "fixture-session" } });
        }
        expect(new Headers(init.headers).get("mcp-session-id")).toBe("fixture-session");
        if (rpc.method === "notifications/initialized") {
          calls.push(rpc.method);
          return new Response(null, { status: 202 });
        }
        expect(rpc.method).toBe("tools/call");
        const name = rpc.params.name;
        if (name === "ec_thread_read") return new Response(null, { status: 503 });
        if (name === "orchestrator_capabilities") {
          const capabilities = {
            parentThreadId: null,
            inheritedProviderInstanceId: null,
            inheritedModel: null,
            runtimeMode: "full-access",
            interactionMode: "default",
            providers: [
              {
                providerInstanceId: instanceId,
                driverKind: driver,
                displayName: null,
                canRunChildTask: true,
                canRunCrossProviderChildTask: true,
                constraints: [],
                models: [{ id: modelSelection.model }],
              },
            ],
            features: {
              appOwnedSubagents: true,
              asyncPolling: true,
              cancellation: true,
              batchThreadCreation: true,
              threadManagement: true,
              incrementalThreadRead: true,
              scheduledTasks: true,
              maxBatchThreads: 8,
            },
          };
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(capabilities) }],
              structuredContent: capabilities,
            },
          });
        }
        expect(["ec_thread_launch", "ec_thread_launch_lookup"]).toContain(name);
        calls.push(name);
        const launch = name === "ec_thread_launch";
        if (launch && redirectStatus !== undefined) {
          // Log what automatic following would do without dispatching another request.
          if (init.redirect === undefined || init.redirect === "follow") {
            calls.push("would follow redirect with a second POST");
          }
          return new Response(null, {
            status: redirectStatus,
            headers: { location: "/unused-redirect-target" },
          });
        }
        if (launch && fixture.malformed === "lookup") return new Response(null, { status: 502 });
        const firstLookup = !launch && calls.filter((call) => call === name).length === 1;
        if (firstLookup && fixture.malformed !== "lookup")
          return new Response(null, { status: 502 });
        const receipt = launch
          ? { ...child, projectId: boxProject, modelSelection, status: "running" }
          : child;
        const malformed = launch
          ? fixture.malformed === "launch"
          : firstLookup && fixture.malformed === "lookup";
        const malformedFields = "malformedFields" in fixture ? fixture.malformedFields : undefined;
        const type =
          malformed && malformedFields === undefined ? (launch ? "unknown" : "image") : "text";
        const objectFields = { structuredContent: { receipt }, _meta: { fixture: true } };
        const fields = malformed
          ? malformedFields
          : !launch || fixture.media === "sse"
            ? objectFields
            : undefined;
        const reply = {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type, text: JSON.stringify(receipt) }], ...fields },
        };
        return fixture.media === "sse" || !launch
          ? new Response(`data: ${JSON.stringify(reply)}\r\n\r\n: heartbeat\r\n`, {
              headers: { "content-type": "text/event-stream" },
            })
          : Response.json(reply);
      };
      const peer = yield* PeerMcpClient.layer.pipe(
        Layer.provideMerge(
          Layer.mock(PeerLinks.PeerLinks)({
            enabled: Effect.succeed(true),
            get: () => Effect.succeedSome(link),
            grantId: () => Effect.succeed("fixture-grant"),
            resolve: () => Effect.succeed({ link, url: origin, token: "fixture" }),
            recordOutcome: () => Effect.void,
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const sender = yield* makeLaptop(
        database,
        offers,
        Context.merge(linking, peer),
        Effect.never,
      );
      yield* seedParent(sender);
      const request = {
        task: "Synthetic fixture task.",
        target: { environmentId: box.environmentId, projectId: boxProject },
        clientRequestId: "offline-receipt",
      };
      const sql = Context.get(database, SqlClient.SqlClient);
      const commandId = RemoteDelegation.remoteDelegationCommandId(
        parentScope.requestNamespace,
        request.clientRequestId,
      );
      const admission = sql<{ attemptId: string; recorded: number | null; refused: number | null }>`
        SELECT json_extract(value, '$.attemptId') AS attemptId,
          json_extract(value, '$.recorded') AS recorded, json_extract(value, '$.refused') AS refused
        FROM remote_delegation_admissions WHERE id = ${commandId}
      `;
      const records = sender.projections.getThreadRecords(parentThreadId, ["subagents"]);
      const first = yield* sender.call("delegate_task", request);
      const launched = ["initialize", "notifications/initialized", "ec_thread_launch"];
      expect(calls).toEqual(launched);
      let accepted = first;
      if (redirectStatus !== undefined || fixture.malformed !== undefined) {
        expect(first.isError, JSON.stringify(first.content)).toBe(true);
        expect(JSON.stringify(first.content)).toContain(
          fixture.malformed === "launch" ? "unexpected shape" : "orchestration_error",
        );
        expect((yield* records).subagents).toEqual([]);
        const original = yield* admission;
        expect(original).toEqual([
          { attemptId: expect.any(String), recorded: null, refused: null },
        ]);
        const lookup = yield* sender.call("delegate_task", request);
        expect(lookup.isError, JSON.stringify(lookup.content)).toBe(true);
        expect(JSON.stringify(lookup.content)).toContain(
          fixture.malformed === "lookup" ? "unexpected shape" : "502",
        );
        expect((yield* records).subagents).toEqual([]);
        expect(yield* admission).toEqual(original);
        accepted = yield* sender.call("delegate_task", request);
        expect(calls).toEqual([...launched, "ec_thread_launch_lookup", "ec_thread_launch_lookup"]);
        expect(yield* admission).toEqual([{ ...original[0], recorded: 1 }]);
      }
      expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
      expect(accepted.structuredContent).toMatchObject({
        remoteChild: { environmentId: box.environmentId, threadId: child.threadId },
      });
      expect((yield* records).subagents).toMatchObject([{ remoteChild: child }]);
    }),
  ),
);

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](ec-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  "structured plan",
  "escaped plan",
  "report before an acknowledgement",
  "corrected plan",
  "plan followed by an acknowledgement",
  "earlier owned plan",
  "untagged continuation",
  "completion wake",
  "different task",
  "unowned history",
] as const)("persists the linked run's canonical summary (%s)", (scenario) => {
  const wireBytes: number[] = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const timelineEntry = (
        runId: RunId,
        type: TimelineEntry["type"],
        text: string,
      ): TimelineEntry => ({
        id: TurnItemId.make(`item:${text.slice(0, 16)}`),
        runId,
        type,
        text,
      });
      const summary =
        scenario === "escaped plan"
          ? "Serialization budget sample\n" + "\u0001".repeat(12_000)
          : scenario === "structured plan" || scenario === "earlier owned plan"
            ? `## Plan\n${"Test the fallback, then switch to the new configuration.\n".repeat(90)}Verify the result.`
            : "The fallback caused the regression. The updated configuration fixes the issue, and both scoped tests now pass.";
      const silent =
        scenario === "earlier owned plan" ||
        scenario === "untagged continuation" ||
        scenario === "completion wake" ||
        scenario === "different task" ||
        scenario === "unowned history";
      if (scenario === "escaped plan") {
        yield* Ref.set(thread.reportRuns, [
          ...Array.from({ length: 49 }, (_, ordinal) => ({
            id: RunId.make("run:older:" + ordinal),
            ordinal: ordinal + 1,
          })),
          { id: boxRunId, ordinal: 50 },
        ]);
      }
      const plan = timelineEntry(boxQueuedRunId, "proposed_plan", summary);
      if (silent) {
        const owner = scenario === "earlier owned plan" ? NodeId.make("task:owned") : undefined;
        const monitor = RunId.make("run:monitor");
        yield* Ref.set(thread.reportRuns, [
          { id: boxQueuedRunId, ordinal: 1, delegatedTaskId: owner },
          { id: monitor, ordinal: 2, delegatedTaskId: owner },
          {
            id: boxRunId,
            ordinal: 3,
            delegatedTaskId: scenario === "different task" ? NodeId.make("task:other") : owner,
            ...(scenario === "untagged continuation"
              ? { manualContinuationOfRunId: boxQueuedRunId }
              : {}),
          },
          { id: boxLaterRunId, ordinal: 4, delegatedTaskId: owner },
        ]);
        const notice = (runId: RunId): OrchestrationV2ConversationMessage => ({
          id: MessageId.make(`notice:${runId}`),
          runId,
          threadId: ThreadId.make("thread:box"),
          nodeId: null,
          role: "user",
          text: "Work updated.",
          streaming: false,
          attachments: [],
          createdBy: "system",
          creationSource: "server",
          createdAt: DateTime.makeUnsafe(0),
          updatedAt: DateTime.makeUnsafe(0),
        });
        yield* Ref.set(thread.reportMessages, [
          {
            ...notice(monitor),
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Updated." },
          },
          ...(scenario === "completion wake"
            ? [
                {
                  ...notice(boxRunId),
                  delegatedCompletion: { parentRunId: boxQueuedRunId, generation: 1, taskIds: [] },
                },
              ]
            : []),
        ]);
        yield* Ref.set(thread.timeline, [
          plan,
          timelineEntry(monitor, "assistant_message", "Monitor update."),
          timelineEntry(boxLaterRunId, "assistant_message", "Unrelated later run."),
        ]);
      } else {
        yield* Ref.set(thread.timeline, [
          timelineEntry(boxRunId, "assistant_message", "I will inspect the configuration first."),
          ...(scenario === "corrected plan"
            ? [timelineEntry(boxRunId, "proposed_plan", "Use the original configuration.")]
            : []),
          ...(scenario === "plan followed by an acknowledgement"
            ? [timelineEntry(boxRunId, "proposed_plan", summary)]
            : []),
          timelineEntry(boxRunId, "user_input_request", "Confirm the scope"),
          ...(scenario === "structured plan" || scenario === "escaped plan"
            ? [timelineEntry(boxRunId, "proposed_plan", summary)]
            : [
                ...(scenario === "plan followed by an acknowledgement"
                  ? []
                  : [timelineEntry(boxRunId, "assistant_message", summary)]),
                timelineEntry(boxRunId, "assistant_message", "Done."),
              ]),
          timelineEntry(boxLaterRunId, "assistant_message", "Unrelated later run."),
        ]);
      }
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      const report = yield* a.forwarding.readThread(parentScope, box.environmentId, {
        threadId: delegated.remoteChild.threadId,
        resultRunId: boxRunId,
        maxCharsPerItem: 20,
      });
      const owned = scenario !== "unowned history" && scenario !== "different task";
      const expected = owned ? summary : "Child task completed without an assistant result.";
      expect(report).toMatchObject({
        runResult: {
          text: expected.slice(0, 20),
          turnItemId: owned ? `item:${summary.slice(0, 16)}` : null,
          nextTextOffset: 20,
        },
      });
      if (scenario === "escaped plan" || scenario === "earlier owned plan") {
        const reads = yield* Ref.get(thread.reportBodyReads);
        const page = yield* a.forwarding.readThread(parentScope, box.environmentId, {
          threadId: delegated.remoteChild.threadId,
          resultRunId: boxRunId,
          ...(scenario === "earlier owned plan" ? { textOffset: 20 } : {}),
          runLimit: 50,
          maxCharsPerItem: scenario === "escaped plan" ? 20_000 : 400,
        });
        if (scenario === "escaped plan") {
          expect(page.runResult?.nextTextOffset).toBeGreaterThan(0);
          expect(wireBytes.at(-1)).toBeLessThanOrEqual(30_000);
          yield* a.forwarding.readThread(parentScope, box.environmentId, {
            threadId: delegated.remoteChild.threadId,
            view: "activity",
            runLimit: 50,
            maxCharsPerItem: 20_000,
          });
          expect(wireBytes.at(-1)).toBeLessThanOrEqual(30_000);
          const continuation = yield* a.forwarding.readThread(parentScope, box.environmentId, {
            threadId: delegated.remoteChild.threadId,
            view: "activity",
            afterPosition: 1,
            maxCharsPerItem: 20_000,
          });
          expect(wireBytes.at(-1)).toBeLessThanOrEqual(30_000);
          const item = continuation.items[0]!;
          expect(item.nextTextOffset).toBeGreaterThan(0);
          const refill = yield* a.forwarding.readThread(parentScope, box.environmentId, {
            threadId: delegated.remoteChild.threadId,
            itemId: item.itemId,
            textOffset: item.nextTextOffset!,
            maxCharsPerItem: 20_000,
          });
          expect(wireBytes.at(-1)).toBeLessThanOrEqual(30_000);
          expect(refill.items[0]?.nextTextOffset).toBeGreaterThan(item.nextTextOffset!);
        } else {
          expect(page.runResult?.text).toBe(expected.slice(20, 420));
          const next = yield* a.forwarding.readThread(parentScope, box.environmentId, {
            threadId: delegated.remoteChild.threadId,
            resultRunId: boxRunId,
            textOffset: 420,
            maxCharsPerItem: 400,
          });
          expect(next.runResult?.text).toBe(expected.slice(420, 820));
          expect(yield* Ref.get(thread.reportBodyReads)).toBe(reads);
        }
      }
      yield* Deferred.succeed(thread.finished, undefined);

      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: expected,
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      if (Buffer.byteLength(expected, "utf8") <= 640) {
        expect(status.structuredContent).toMatchObject({ status: "completed", summary: expected });
      } else {
        const compactSummary = (status.structuredContent as { summary: string | null }).summary;
        expect(status.structuredContent).toMatchObject({ status: "completed" });
        expect(compactSummary).toContain(
          "[Excerpt. For more, call task_status with includeFullTranscript: true.]",
        );
        expect(compactSummary).toContain(expected.slice(0, 24));
        expect(compactSummary?.endsWith(expected.slice(-18))).toBe(true);
        const fullStatus = yield* a.call("task_status", {
          taskId: delegated.taskId,
          includeFullTranscript: true,
        });
        expect(fullStatus.structuredContent).toMatchObject({ status: "completed" });
        const fullSummary = (fullStatus.structuredContent as { summary: string | null }).summary;
        if (scenario === "escaped plan") {
          expect(fullSummary).toContain("ec_thread_read");
        } else {
          expect(fullSummary).toBe(expected);
        }
      }
    }),
  ).pipe(
    Effect.provide(NodeHttpServer.layerTest),
    Effect.updateService(FetchHttpClient.Fetch, (nativeFetch) => async (input, init) => {
      const response = await nativeFetch(input, init);
      if (
        scenario === "escaped plan" &&
        init?.body instanceof Uint8Array &&
        new TextDecoder().decode(init.body).includes('"ec_thread_read"')
      ) {
        wireBytes.push((await response.clone().arrayBuffer()).byteLength);
      }
      return response;
    }),
  );
});

it.effect.each(["no active parent run", "a newer run owned by another provider"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "with the beta off here, a task already running there still ends, and no new one starts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refused = yield* a.call("delegate_task", {
          task: "Run the linter on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "lint-on-box",
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          PeerForwarding.linkedEnvironmentsOff.message,
        );
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });

      const planner = yield* a.call("delegate_task", {
        task: "Plan the work on the box.",
        role: "planner",
        interactionMode: "default",
        target: { environmentId: box.environmentId },
        clientRequestId: "planner",
      });
      expect(planner.isError, JSON.stringify(planner.content)).toBe(false);
      expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
        runtimeMode: "auto-accept-edits",
        interactionMode: "plan",
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
        boxClaude.instanceId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses worktree isolation for a task there before launching anything", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "auto");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        isolation: "worktree",
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("isolation");
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        taskPrompt({
          role: "review",
          teammateId: "reviewer",
          resolvedSpecialistRole: "reviewer",
          task: "Review the diff.",
        }),
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([null, "Working before the provider failed."])(
  "reports the failed remote run's error instead of its earlier reply (%s)",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalSummary: null,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "ignores later-run errors and reads the failed run's full error (ownError=%s)",
  (ownError) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, null);
        const error = `Provider failed: ${"detail ".repeat(10_000)}end of error.`;
        if (ownError) yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.laterReply, "A later user run answered.");
        yield* Ref.set(thread.laterError, "Another run's provider error.");
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: ownError
            ? error
            : "(The thread in the linked environment ended without a reply.)",
        });
        expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch, expectRefills } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - 1 - (read.afterPosition ?? -1);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          if (scenario === "cancel-refill") {
            expect(reads.find((read) => read.itemId !== undefined)).toMatchObject({
              itemId: "selected",
              textOffset: 1,
            });
          } else {
            expectRefills("selected", result);
          }
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an older peer's aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch, expectRefills } = captureThreadReads(yield* FetchHttpClient.Fetch, true);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        expect(reads.every((read) => read.resultRunId === undefined)).toBe(true);
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor((timeline.length - 1) / 100) * 100 - 1;
        expect(pages.at(0)?.afterPosition).toBeUndefined();
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        if (scenario === "long") expectRefills("selected", result);
        else expect(reads.every((read) => read.itemId === undefined)).toBe(true);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("keeps a successful remote reply despite an error item in the run's activity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Recovered and completed the task.");
      yield* Ref.set(thread.error, "A recoverable tool error.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered and completed the task.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the task's result is read still stops its thread there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run ends there, and while the follower reads its reply,
      // the parent here is stopped: more work may follow that run there.
      yield* Ref.set(thread.holdRead, true);
      yield* Ref.set(thread.reply, "Done there.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.readStarted);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-mid-read"),
      });
      yield* Deferred.succeed(thread.releaseRead, undefined);

      // The Stop's result stands, and the thread there is still stopped.
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stop the box refuses because the parent was lowered ends instead of retrying", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The parent is lowered below the full-access thread there, then stopped.
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower:laptop-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-lowered"),
      });

      // The box refuses that stop; the follower records it as settled and
      // stops, so nothing retries it, now or after a restart.
      const settled = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              stored.event.payload.remoteChild?.stoppedThere === true,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(settled)).toBe(true);
      expect(yield* Ref.get(thread.stops)).toEqual([]);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["a still-running wait", "a failed attempt"] as const)(
  "defects separated by %s do not add up to giving up",
  (between) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        const defect = Effect.die(new Error("A follow attempt hit a bug."));
        const script = [
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
        ];
        // Past the script, the run there has ended, so the next attempt completes the task.
        const beforeFollow = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
          Effect.flatMap(
            (count) =>
              script[count] ??
              Ref.set(thread.reply, "All green.").pipe(
                Effect.andThen(Ref.set(thread.status, "completed")),
              ),
          ),
        );
        // Each wait there answers at once that its run is still running.
        yield* Deferred.succeed(thread.finished, undefined);
        const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        const delegated = yield* delegateToBox(a);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All green.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("a follower that keeps hitting defects leaves a stop it owes owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      // Follow attempts hit a defect only once the task has its result.
      const broken = yield* Ref.make(false);
      const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const beforeFollow = Ref.get(broken).pipe(
        Effect.flatMap((isBroken) =>
          isBroken
            ? Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
                Effect.andThen(Effect.die(new Error("A follow attempt hit a bug."))),
              )
            : Effect.void,
        ),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* Ref.set(broken, true);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      // The Stop owes one stop there, which every attempt to send fails on.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-defective-follower"),
      });
      const owedAgain = a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              (stored.event.payload.remoteChild?.stopCount ?? 0) > 1,
          ),
          Stream.runHead,
          Effect.flatMap((owed) =>
            Option.isSome(owed) ? Effect.succeed("owed another stop" as const) : Effect.never,
          ),
        );
      const ended = yield* Deferred.await(follower).pipe(
        Effect.flatMap(Fiber.await),
        Effect.as("follower ended" as const),
        Effect.raceFirst(owedAgain),
      );
      expect(ended).toBe("follower ended");
      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(subagents[0]).toMatchObject({
        status: "completed",
        result: "All green.",
        remoteChild: { stoppedThere: false, stopCount: 1 },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("ec_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { order: "sent", queuedFirst: false },
  // Concurrent sends may be recorded here in the opposite order they run there.
  { order: "recorded out of order", queuedFirst: true },
])(
  "a follow-up there ends with its own reply, not one queued behind it ($order)",
  ({ queuedFirst }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const sendFollowUp = a.call("ec_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        const sendQueued = a.call("ec_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const [first, second] = queuedFirst
          ? [sendQueued, sendFollowUp]
          : [sendFollowUp, sendQueued];
        const firstSent = yield* first;
        yield* TestClock.adjust("1 second");
        const secondSent = yield* second;
        const [followUp, queued] = queuedFirst ? [secondSent, firstSent] : [firstSent, secondSent];
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;
        expect((queued.structuredContent as { taskId?: NodeId }).taskId).toBeDefined();

        // The thread there settles on the queued run, after the follow-up's own run ended.
        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Ref.set(thread.queuedReply, "The flaky suite passes.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    restarted: "follow-up",
    of: boxLaterRunId,
    laterReply: "Running the slow suite…",
    restartReply: "The slow suite passes too.",
    queuedReply: "The flaky suite passes.",
  },
  {
    restarted: "queued",
    of: boxQueuedRunId,
    laterReply: "The slow suite passes too.",
    restartReply: "The flaky suite passes.",
    queuedReply: "Running the flaky suite…",
  },
])(
  "a follow-up there ends with its own reply when the $restarted run is restarted",
  ({ of, laterReply, restartReply, queuedReply }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const followUp = yield* a.call("ec_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        yield* a.call("ec_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;

        // The thread there settles on the queued run, after one of the two was restarted.
        yield* Ref.set(thread.laterReply, laterReply);
        yield* Ref.set(thread.queuedReply, queuedReply);
        yield* Ref.set(thread.restart, { of, reply: restartReply });
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("ec_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a delayed Stop acknowledgement leaves a newer Stop owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      yield* Ref.set(thread.holdFirstStop, true);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-first"),
      });
      yield* Deferred.await(thread.stopStarted);
      // Work starts after the first Stop landed there, but before its acknowledgement returns.
      const sent = yield* a.call("ec_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Run another check.",
      });
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-second"),
      });
      const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(
        pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
      ).toMatchObject({ stoppedThere: false, stopCount: 2 });
      yield* Deferred.succeed(thread.releaseStop, undefined);
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({
        status: "completed",
        result: "All green.",
      });
      // The follow-up the work became is stopped there too, as its own task.
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(3);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a Stop on a task that has its result reaches there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop records the Stop, then goes away before its follower sends it.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(before, task.taskId);
          yield* before.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:laptop-parent-before-restart"),
          });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      const after = yield* makeLaptop(database, offers, linking);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: delegated.taskId },
      ]);
      yield* after.remote.start();
      expect(yield* stoppedThere(after, delegated.taskId)).toMatchObject({ status: "completed" });
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there has no run ends with its last reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // As a task recorded before its run was kept, whose thread there is idle.
      yield* Ref.set(thread.runless, true);
      yield* Ref.set(thread.reply, "Done before it was followed.");

      const delegated = yield* delegateToBox(a);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Done before it was followed.",
      });
      // One look, not a loop.
      expect(yield* Ref.get(thread.waitedFor)).toEqual([undefined]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a local task runs in this thread's project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run it here.",
        target: { projectId: "project:elsewhere" },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("invalid_request");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("forwards remote tier and default role tokenBudget to RemoteDelegation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      };
      const defaultForwarded = yield* Ref.make<
        Array<Parameters<RemoteDelegation.RemoteDelegation["Service"]["delegate"]>[1]>
      >([]);
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
        onDelegate: (input) => Ref.update(defaultForwarded, (items) => [...items, input]),
      });
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const defaultCases = [
        {
          role: "implementation",
          tier: "routine",
          expectedBudget: { soft: 200_000, hard: 250_000 },
        },
        {
          role: "implementation",
          tier: "complex",
          expectedBudget: { soft: 200_000, hard: 250_000 },
        },
        {
          role: "review",
          tier: "routine",
          expectedBudget: { soft: 200_000, hard: 250_000 },
        },
        {
          role: "review",
          tier: "complex",
          expectedBudget: { soft: 200_000, hard: 250_000 },
        },
        {
          role: "planner",
          tier: "routine",
          expectedBudget: { soft: 200_000, hard: 250_000 },
        },
        {
          role: "planner",
          tier: "complex",
          expectedBudget: { soft: 200_000, hard: 250_000 },
        },
        {
          role: "general",
          tier: "routine",
          expectedBudget: { soft: 200_000, hard: 250_000 },
        },
      ] as const;

      for (const [index, entry] of defaultCases.entries()) {
        const res = yield* a.call("delegate_task", {
          role: entry.role,
          tier: entry.tier,
          task: `Remote default budget ${index}`,
          target,
          mode: "async",
          clientRequestId: `remote-default-budget-${index}`,
        });
        expect(res.isError, JSON.stringify(res.content)).toBe(false);
      }

      const seenDefaults = yield* Ref.get(defaultForwarded);
      expect(seenDefaults).toHaveLength(defaultCases.length);
      for (const [index, entry] of defaultCases.entries()) {
        expect(seenDefaults[index]?.tier).toBe(entry.tier);
        expect(seenDefaults[index]?.tokenBudget).toEqual(entry.expectedBudget);
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "forwards remote tokenBudget priority chain (explicit > settings > Usage Saver) to RemoteDelegation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const target = {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        };
        const prioForwarded = yield* Ref.make<
          Array<Parameters<RemoteDelegation.RemoteDelegation["Service"]["delegate"]>[1]>
        >([]);
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
          onDelegate: (input) => Ref.update(prioForwarded, (items) => [...items, input]),
        });
        yield* a.settings.updateSettings({
          subagentTokenBudgets: {
            coder: { soft: 20_000, hard: 40_000 },
          },
          usageSaver: {
            mode: "efficiency-first",
            preserveVerificationQuality: false,
          },
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const prioCalls = [
          {
            args: { role: "implementation", tier: "routine", tokenBudget: {} },
            expectedBudget: {},
          },
          {
            args: {
              role: "implementation",
              tier: "routine",
              tokenBudget: { soft: 3_000, hard: 7_000 },
            },
            expectedBudget: { soft: 3_000, hard: 7_000 },
          },
          {
            args: { role: "implementation", tier: "routine" },
            expectedBudget: { soft: 20_000, hard: 40_000 },
          },
          {
            args: { role: "review", tier: "complex" },
            expectedBudget: { soft: 48_000, hard: 80_000 },
          },
        ] as const;

        for (const [index, entry] of prioCalls.entries()) {
          const res = yield* a.call("delegate_task", {
            ...entry.args,
            task: `Remote priority budget ${index}`,
            target,
            mode: "async",
            clientRequestId: `remote-prio-budget-${index}`,
          });
          expect(res.isError, JSON.stringify(res.content)).toBe(false);
        }

        const seenPrio = yield* Ref.get(prioForwarded);
        expect(seenPrio).toHaveLength(prioCalls.length);
        for (const [index, entry] of prioCalls.entries()) {
          expect(seenPrio[index]?.tokenBudget).toEqual(entry.expectedBudget);
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "enforces explicit OpenAI account selection on remote delegation, blocks ambiguous/inherited/disabled native targets with zero launches, and preserves explicit accounts and replay",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const openAiDriver = ProviderDriverKind.make("openai");
        const boxOpenAiA: ServerProvider = {
          ...boxClaude,
          instanceId: ProviderInstanceId.make("openai-box-a"),
          driver: openAiDriver,
          models: [
            { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null },
          ],
        };
        const boxOpenAiB: ServerProvider = {
          ...boxClaude,
          instanceId: ProviderInstanceId.make("openai-box-b"),
          driver: openAiDriver,
          models: [
            { slug: "gpt-6.2-mini", name: "GPT-6.2 Mini", isCustom: false, capabilities: null },
          ],
        };
        const boxOpenAiDisabled: ServerProvider = {
          ...boxOpenAiA,
          instanceId: ProviderInstanceId.make("openai-box-disabled"),
          enabled: false,
          status: "disabled",
        };
        // Destination maps the parent's inherited "codex" ID to billed OpenAI.
        const boxInheritedMappedToOpenAi: ServerProvider = {
          ...boxOpenAiA,
          instanceId,
          driver: openAiDriver,
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
        };

        const thread = yield* makeBoxThread;
        const launchCount = yield* Ref.make(0);
        yield* Ref.set(
          thread.afterLaunch,
          Ref.update(launchCount, (count) => count + 1),
        );
        const peer = yield* serveBox(thread, Effect.void, [
          boxClaude,
          boxOpenAiA,
          boxOpenAiB,
          boxOpenAiDisabled,
          boxInheritedMappedToOpenAi,
        ]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const { calls, fetch } = captureLaunchCalls(yield* FetchHttpClient.Fetch);
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
        yield* a.settings.updateSettings({
          agentRoles: DEFAULT_AGENT_ROLES.map((role) =>
            role.id === "coder"
              ? {
                  ...role,
                  fallbackModelSelection: {
                    instanceId: boxOpenAiB.instanceId,
                    model: "gpt-6.2-mini",
                  },
                }
              : role,
          ),
          agentRoleAssignments: {
            coder: { instanceId: boxOpenAiA.instanceId, model: "gpt-6.2-sol" },
          },
          providerInstances: {
            [boxOpenAiA.instanceId]: { driver: openAiDriver, enabled: true, config: {} },
            [boxOpenAiB.instanceId]: { driver: openAiDriver, enabled: true, config: {} },
          },
        });
        yield* linkTo(a.links, peer, "full-access");
        yield* seedParent(a);

        // 1) Driver-only OpenAI target is rejected with zero launches.
        const driverOnly = yield* a.call("delegate_task", {
          task: "Ambiguous remote OpenAI driver-only request.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            driverKind: "openai",
            model: "gpt-6.2-sol",
          },
          clientRequestId: "remote-openai-driver-only",
        });
        expect(driverOnly.isError).toBe(true);
        expect(JSON.stringify(driverOnly.content)).toContain("invalid_request");

        // 2) No-driver inherited ID that resolves to OpenAI on destination is rejected with zero launches.
        const inheritedOpenAi = yield* a.call("delegate_task", {
          task: "Inherited ID mapped to OpenAI on destination.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
          },
          clientRequestId: "remote-openai-inherited",
        });
        expect(inheritedOpenAi.isError).toBe(true);
        expect(JSON.stringify(inheritedOpenAi.content)).toContain("invalid_request");

        // 3) Disabled explicit named OpenAI target fails before launch with zero launches.
        const disabledExplicit = yield* a.call("delegate_task", {
          task: "Disabled named OpenAI target.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            providerInstanceId: boxOpenAiDisabled.instanceId,
            model: "gpt-6.2-sol",
          },
          clientRequestId: "remote-openai-disabled",
        });
        expect(disabledExplicit.isError).toBe(true);
        expect(JSON.stringify(disabledExplicit.content)).toContain("provider_unavailable");

        // 4) Driver-only role fallback across distinct OpenAI accounts (A -> B) is rejected with zero launches.
        const crossAccountFallback = yield* a.call("delegate_task", {
          role: "implementation",
          task: "Driver-only cross-account fallback.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            driverKind: "openai",
            model: "gpt-6.2-mini",
          },
          clientRequestId: "remote-openai-cross-account-fallback",
        });
        expect(crossAccountFallback.isError).toBe(true);
        expect(JSON.stringify(crossAccountFallback.content)).toContain("invalid_request");

        // 4b) Built-in "codex" aliased to OpenAI rejects mismatched driverKind and cross-billing model inheritance.
        const aliasedDriverMismatch = yield* a.call("delegate_task", {
          task: "Built-in codex aliased to OpenAI with stale driverKind codex.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            providerInstanceId: instanceId,
            driverKind: "codex",
            model: "gpt-5.4",
          },
          clientRequestId: "remote-openai-alias-driver-mismatch",
        });
        expect(aliasedDriverMismatch.isError).toBe(true);
        expect(JSON.stringify(aliasedDriverMismatch.content)).toContain("invalid_request");

        const aliasedNoModel = yield* a.call("delegate_task", {
          task: "Built-in codex aliased to OpenAI without explicit model.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            providerInstanceId: instanceId,
          },
          clientRequestId: "remote-openai-alias-no-model",
        });
        expect(aliasedNoModel.isError).toBe(true);
        expect(JSON.stringify(aliasedNoModel.content)).toContain("target_required");

        // Zero child launches across all refusals.
        expect(calls).toEqual([]);
        expect(yield* Ref.get(launchCount)).toBe(0);

        // 5) Explicit matching named OpenAI target succeeds and replay does not double-launch.
        const explicitRequest = {
          role: "implementation" as const,
          task: "Explicit named OpenAI target.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            providerInstanceId: boxOpenAiB.instanceId,
            model: "gpt-6.2-mini",
          },
          clientRequestId: "remote-openai-explicit-b",
        };
        const explicitLaunch = yield* a.call("delegate_task", explicitRequest);
        expect(explicitLaunch.isError, JSON.stringify(explicitLaunch.content)).toBe(false);
        expect(yield* Ref.get(launchCount)).toBe(1);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
          instanceId: boxOpenAiB.instanceId,
          model: "gpt-6.2-mini",
        });
        const replayed = yield* a.call("delegate_task", explicitRequest);
        expect(replayed.isError, JSON.stringify(replayed.content)).toBe(false);
        expect(replayed.structuredContent).toEqual(explicitLaunch.structuredContent);
        expect(yield* Ref.get(launchCount)).toBe(1);

        // 6) Non-OpenAI driver-only routing (claudeAgent) continues to work unchanged.
        const nonOpenAi = yield* a.call("delegate_task", {
          task: "Non-OpenAI driver-only check.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            driverKind: "claudeAgent",
            model: "claude-sonnet-4-6",
          },
          clientRequestId: "remote-non-openai-claude",
        });
        expect(nonOpenAi.isError, JSON.stringify(nonOpenAi.content)).toBe(false);
        expect(yield* Ref.get(launchCount)).toBe(2);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "enforces local inherited OpenAI metadata when providerThreads is absent and checks remote built-in ID aliases to OpenAI",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const openAiDriver = ProviderDriverKind.make("openai");
        const localOnlyOpenAiId = ProviderInstanceId.make("openai-local-only");
        // Destination aliases built-in "codex" to a disabled native OpenAI instance and omits openai-local-only.
        const boxCodexDisabledOpenAi: ServerProvider = {
          ...boxClaude,
          instanceId,
          driver: openAiDriver,
          enabled: false,
          status: "disabled",
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
        };
        const thread = yield* makeBoxThread;
        const launchCount = yield* Ref.make(0);
        yield* Ref.set(
          thread.afterLaunch,
          Ref.update(launchCount, (count) => count + 1),
        );
        const peer = yield* serveBox(thread, Effect.void, [boxClaude, boxCodexDisabledOpenAi]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const { calls, fetch } = captureLaunchCalls(yield* FetchHttpClient.Fetch);
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
        yield* a.settings.updateSettings({
          providerInstances: {
            [localOnlyOpenAiId]: { driver: openAiDriver, enabled: true, config: {} },
          },
        });
        yield* linkTo(a.links, peer, "full-access");
        // Parent uses openai-local-only with no providerThreads row (missing inherited driver metadata).
        yield* seedParent(
          a,
          { instanceId: localOnlyOpenAiId, model: "gpt-6.2-sol" },
          { omitProviderThread: true },
        );
        const localOpenAiScope: McpInvocationContext.McpInvocationScope = {
          ...parentScope,
          thread: {
            ...parentScope.thread!,
            providerInstanceId: localOnlyOpenAiId,
          },
        };

        // 1) Missing providerThreads metadata must still detect local OpenAI from ServerSettings and refuse implicit inheritance.
        const missingMetaInherited = yield* a.call(
          "delegate_task",
          {
            task: "Implicit inheritance from local-only OpenAI parent.",
            target: {
              environmentId: box.environmentId,
              projectId: boxProject,
            },
            clientRequestId: "remote-openai-missing-inherited-meta",
          },
          localOpenAiScope,
        );
        expect(missingMetaInherited.isError).toBe(true);
        expect(JSON.stringify(missingMetaInherited.content)).toContain("invalid_request");

        // 2) Built-in ID "codex" aliased to disabled OpenAI on destination must not bypass capability check even with explicit model.
        const disabledAlias = yield* a.call(
          "delegate_task",
          {
            task: "Built-in codex aliased to disabled OpenAI.",
            target: {
              environmentId: box.environmentId,
              projectId: boxProject,
              providerInstanceId: instanceId,
              model: "gpt-5.4",
            },
            clientRequestId: "remote-openai-builtin-alias-disabled",
          },
          localOpenAiScope,
        );
        expect(disabledAlias.isError).toBe(true);
        expect(JSON.stringify(disabledAlias.content)).toContain("provider_unavailable");

        expect(calls).toEqual([]);
        expect(yield* Ref.get(launchCount)).toBe(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
