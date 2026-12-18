import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthTerminalReadScope,
  DeviceId,
  DeviceOperationError,
  EnvironmentId,
  GuestShareId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeMode,
  ThreadId,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { ChildProcessSpawner } from "effect/process";

import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as SurfaceView from "../surface/SurfaceViewService.ts";
import { TerminalManager } from "../terminal/Manager.ts";

import * as DeviceService from "../device/DeviceService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSettings from "../serverSettings.ts";
import { MCP_TOOL_EXPOSURE_HEADER } from "@egresscode/provider-core/server/mcpSession";
import { runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";
import { callerInlineCapBytes } from "./acpCallers.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { CodexLessonTurn, LESSON_CREATION_RECEIPT } from "./lessonCreationReceipt.ts";
import { applyLessonRemove, parseLessonsDocument } from "./projectLessonStorage.ts";
import {
  MAX_BATCH_READ_LINES,
  MAX_BATCH_READ_SLICES,
  MAX_READ_LINES,
} from "./toolkits/workspace/limits.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { taskPrompt } from "./delegatedTaskModes.ts";
import { LessonToolkit } from "./toolkits/lesson/tools.ts";
import * as LessonHandlers from "./toolkits/lesson/handlers.ts";
import { WorkspaceNativePathIdentity } from "./toolkits/workspace/handlers.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { BuildHintToolkit } from "./toolkits/buildHint/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ReviewToolkit } from "./toolkits/review/tools.ts";
import * as ScratchpadHandlers from "./toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";
import { teamScratchpadScope } from "../teamScratchpadStore.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorkspaceToolkit } from "./toolkits/workspace/tools.ts";

const UNIVERSAL_READ_CAP_BYTES = callerInlineCapBytes({ providerInstanceId: undefined });

/** Asserts a byte-capped `rN` fixture page and returns its last delivered line. */
const expectCappedReadPage = (
  text: string,
  file: string,
  startLine: number,
  requestedEndLine: number,
  totalLines: number,
): number => {
  expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThanOrEqual(UNIVERSAL_READ_CAP_BYTES);
  const header = text.split("\n", 1)[0] ?? "";
  const match = new RegExp(
    `^${file.replaceAll(".", "\\.")} L${startLine}-(\\d+)/${totalLines} \\(text, \\d+B, truncated, next_start_line=(\\d+)\\)$`,
  ).exec(header);
  expect(match, header).not.toBeNull();
  const endLine = Number(match![1]);
  expect(endLine).toBeGreaterThanOrEqual(startLine);
  expect(endLine).toBeLessThan(requestedEndLine);
  expect(Number(match![2])).toBe(endLine + 1);
  const rows = text.split("\n").filter((line) => /^\d+\| /.test(line));
  expect(rows).toEqual(
    Array.from(
      { length: endLine - startLine + 1 },
      (_, i) => `${startLine + i}| r${startLine + i}`,
    ),
  );
  return endLine;
};

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const layerTest = McpHttpServer.layerPreviewToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-http-server-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
it.effect.each(["clear", "switch", "guest share", "linked origin"] as const)(
  "discards terminal output if sharing changes during readTail (%s)",
  (change) =>
    Effect.gen(function* () {
      let guestShare: OrchestrationV2AppThread["guestShare"];
      let linkOrigin: OrchestrationV2AppThread["linkOrigin"];
      const surface = yield* SurfaceView.make({
        environmentId,
        findThread: () =>
          Effect.succeed({
            projectId: ProjectId.make("surface-project"),
            archivedAt: null,
            deletedAt: null,
            guestShare,
            linkOrigin,
          }),
        isThreadDevice: () => Effect.succeed(false),
      });
      const connection = { connectionId: "surface-owner", scopes: [AuthTerminalReadScope] };
      const claim = yield* surface.report(connection, {
        threadId,
        action: "claim",
        expectedGeneration: null,
        view: { state: "open", active: { kind: "preview", tabId: alternateTabId } },
      });
      if (claim.status !== "accepted") throw new Error("Expected a sharing lease");
      const { generation } = claim;
      const terminal = { kind: "terminal", terminalId: "active-pane", outputShared: true } as const;
      const report = (
        sequence: number,
        active: {
          readonly kind: "terminal";
          readonly terminalId: string;
          readonly outputShared: boolean;
        },
      ) =>
        surface.report(connection, {
          threadId,
          action: "update",
          generation,
          sequence,
          view: { state: "open", active },
        });

      let duringRead = Effect.void;
      const toolkit = McpHttpServer.layerSurfaceToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.succeed(SurfaceView.SurfaceViewService, surface)),
        Layer.provide(
          Layer.mock(TerminalManager)({
            readTail: (input) =>
              Effect.suspend(() => {
                expect(input).toEqual({ threadId, terminalId: "active-pane", lines: 5 });
                return duringRead.pipe(
                  Effect.as(Option.some({ text: "pane output", truncated: false })),
                );
              }),
          }),
        ),
      );
      const services = yield* Layer.build(toolkit);
      const caller = { ...invocation, capabilities: new Set(["orchestration"] as const) };
      const call = (name: string, args: object = {}, scope: typeof caller = caller) =>
        Context.get(services, McpServer.McpServer)
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.map((result) => result.structuredContent),
          );

      expect(yield* call("surface_status")).toEqual({ state: "open", active: { kind: "preview" } });
      yield* report(1, terminal);
      expect(yield* call("surface_status")).toEqual({
        state: "open",
        active: { ...terminal, outputShared: false },
      });
      const readArgs = { terminalId: "active-pane", lines: 5 };
      expect(yield* call("terminal_read", readArgs)).toEqual({ state: "unavailable" });
      yield* report(2, terminal);
      expect(yield* call("surface_status")).toEqual({ state: "open", active: terminal });
      expect(yield* call("terminal_read", { terminalId: "other-pane" })).toEqual({
        state: "unavailable",
      });
      expect(yield* call("terminal_read", readArgs)).toEqual({
        state: "ok",
        terminalId: "active-pane",
        text: "pane output",
        truncated: false,
      });

      const child = {
        ...caller,
        thread: { ...caller.thread, threadId: ThreadId.make("child-without-lease") },
      };
      expect(yield* call("surface_status", {}, child)).toEqual({ state: "unavailable" });
      expect(yield* call("terminal_read", readArgs, child)).toEqual({ state: "unavailable" });

      switch (change) {
        case "clear":
          duringRead = surface.clear(connection, { threadId, generation }).pipe(Effect.asVoid);
          break;
        case "switch":
          duringRead = report(3, { ...terminal, terminalId: "other-pane" }).pipe(Effect.asVoid);
          break;
        case "guest share":
          duringRead = Effect.sync(() => {
            guestShare = {
              id: GuestShareId.make("surface-guest"),
              host: "guest.example",
              createdAt: "2026-01-01T00:00:00.000Z",
              expiresAt: "2099-01-01T00:00:00.000Z",
              guestName: null,
              messages: [],
            };
          });
          break;
        case "linked origin":
          duringRead = Effect.sync(() => {
            linkOrigin = { sessionId: "linked-session", label: "Linked environment" };
          });
          break;
      }
      expect(yield* call("terminal_read", readArgs)).toEqual({ state: "unavailable" });
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

const layerPullRequestsTest = McpHttpServer.layerPullRequestsToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
      Layer.mock(PullRequestService.PullRequestService)({}),
      Layer.mock(GitManager.GitManager)({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

const snapshotResult = {
  url: "http://example.test/",
  title: "Example",
  loading: false,
  visibleText: "Example",
  interactiveElements: [],
  accessibilityTree: {},
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: {
    mimeType: "image/png",
    data: Buffer.from("png").toString("base64"),
    width: 10,
    height: 5,
  },
};

const serveSnapshots = (clientId: string, result: unknown) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const inputs: Array<unknown> = [];
    const events = yield* broker.connect({ clientId, environmentId });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      inputs.push(event.request.input);
      return broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    return inputs;
  });

/** Records every span and the order spans start and end in, by span ID. */
const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const order: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      order.push(`start ${span.spanId}`);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        order.push(`end ${span.spanId}`);
      };
      return span;
    },
  });
  return { tracer, spans, order };
};

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const callSnapshot = (args: Record<string, unknown>) => callTool("preview_snapshot", args);

it.effect.each([
  { input: {}, open: false, message: "No device is open in this thread. Call device_open first." },
  {
    input: { deviceId: "missing" },
    open: false,
    message: "Device missing is not open in this thread. Call device_open first.",
  },
  {
    input: {},
    open: true,
    message:
      "Device screenshot failed: Could not communicate with device support. Try refreshing devices.",
  },
  {
    input: {},
    open: true,
    rejected: true,
    message:
      "Device screenshot failed: The device hub could not complete the request. Call device_list to check the device state, and device_open if it needs to be reopened.",
  },
])(
  "preserves actionable screenshot failure text: $message",
  ({ input, open, message, ...options }) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const traced = recordSpans();
      const result = yield* server.callTool({ name: "device_screenshot", arguments: input }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...invocation,
          capabilities: new Set(["device"] as const),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.withTracer(traced.tracer),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: message }]);
      expect(result.structuredContent).toMatchObject({
        error: { message, operation: "screenshot" },
      });
      expect(JSON.stringify(result)).not.toContain("private hub output");
      // The tool's span names it, never its arguments.
      expect(
        traced.spans
          .filter((span) => span.name.startsWith("mcp.tool."))
          .map((span) => Object.fromEntries(span.attributes)),
      ).toEqual([
        { "rpc.system": "mcp", "rpc.method": "tools/call", "mcp.tool.name": "device_screenshot" },
      ]);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(DeviceService.DeviceService)({
              locateSession: () => Effect.succeedNone,
              sessionsForThread: () =>
                Effect.succeed(
                  open
                    ? [
                        {
                          threadId,
                          hostId: "local",
                          deviceId: DeviceId.make("phone"),
                          platform: "ios",
                          openedAt: "2026-10-23T00:00:00Z",
                        },
                      ]
                    : [],
                ),
              screenshot: () =>
                Effect.fail(
                  new DeviceOperationError({
                    operation: "screenshot",
                    reason:
                      "rejected" in options && options.rejected ? "hub_rejected" : "request_failed",
                    cause: new Error("private hub output"),
                  }),
                ),
            }),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ec-device-mcp-test-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("rejects a metadata-only response when the screenshot is saved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* serveSnapshots("mcp-missing-pixels", {
        ...snapshotResult,
        screenshot: { width: 10, height: 5 },
      });
      const result = yield* callSnapshot({ save: true });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: expect.stringContaining("did not contain requested PNG pixels") },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

const layerRecordingTools = (calls: Array<unknown>) => {
  const RecordingToolkit = Toolkit.make(
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.ec_thread_list,
    OrchestratorToolkit.tools.ec_thread_read,
    OrchestratorToolkit.tools.ec_thread_wait,
    ProjectToolkit.tools.ec_project_list,
    ProjectToolkit.tools.ec_project_update,
    ThreadToolkit.tools.ec_queue,
    ThreadToolkit.tools.ec_thread_transfer,
    PreviewControlsToolkit.tools.ec_preview_list,
    ProjectToolkit.tools.ec_thread_launch,
  );
  const record = McpToolAccess.reads((params: unknown) =>
    Effect.sync(() => calls.push(params)).pipe(
      Effect.andThen(
        Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_found", message: "Recorded." })),
      ),
    ),
  );
  return McpHttpServer.toolkitRegistration(
    RecordingToolkit,
    McpToolAccess.toLayer(RecordingToolkit, {
      delegate_task: record,
      ec_thread_list: record,
      ec_thread_read: record,
      ec_thread_wait: record,
      ec_project_list: record,
      ec_project_update: record,
      ec_queue: record,
      ec_thread_transfer: record,
      ec_preview_list: record,
      ec_thread_launch: record,
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(PreviewManager.PreviewManager)({}),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-http-server-test-" }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect.each([{}, { includeImage: false }])(
  "returns bounded structural preview snapshot failures %#",
  (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        const events = yield* broker.connect({
          clientId: "mcp-failure-client",
          environmentId,
        });
        yield* Stream.runForEach(events, (event) =>
          event.type === "connected"
            ? Effect.void
            : broker.respond({
                clientId: "mcp-failure-client",
                connectionId: event.connectionId,
                requestId: event.request.requestId,
                ok: false,
                error: {
                  _tag: "PreviewAutomationExecutionError",
                  message: "sensitive renderer failure",
                  detail: { consoleOutput: "sensitive browser output" },
                },
              }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const snapshot = yield* server
          .callTool({ name: "preview_snapshot", arguments: input })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

        const message = "Preview automation snapshot failed on client mcp-failure-client.";
        expect(snapshot.isError).toBe(true);
        expect(snapshot.content).toEqual([
          { type: "text", text: `Preview snapshot failed: ${message}` },
        ]);
        expect(snapshot.structuredContent).toEqual({
          error: {
            _tag: "PreviewAutomationExecutionError",
            operation: "snapshot",
            failureCount: 1,
            message,
          },
        });
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { mode: "default", input: {}, images: false },
  { mode: "explicit image", input: { includeImage: true }, images: true },
  { mode: "text only", input: { includeImage: false }, images: false },
])("returns fresh $mode snapshots on repeated MCP calls", ({ input, images }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const page = {
        url: "http://example.test/",
        loading: false,
        visibleText: "Save your changes",
        interactiveElements: [
          {
            tag: "button",
            role: "button",
            name: "Save",
            selector: "#save",
            x: 0,
            y: 0,
            width: 20,
            height: 10,
          },
        ],
        accessibilityTree: { role: "document", name: "Example" },
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      };
      const screenshot = { mimeType: "image/png", width: 1, height: 1 };
      let requests = 0;
      const events = yield* broker.connect({ clientId: "mcp-image-option-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests += 1;
        expect(event.request).toMatchObject({
          operation: "snapshot",
          tabId: alternateTabId,
          threadId,
        });
        expect(event.request.input).toEqual(
          images && requests !== 7 ? {} : { pixelsRequired: false },
        );
        return broker.respond({
          clientId: "mcp-image-option-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...page,
            title: `Snapshot ${requests}`,
            screenshot:
              images || requests === 7 ? { ...screenshot, data: png } : { width: 1, height: 1 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      for (const call of [1, 2, 3, 4, 5, 6]) {
        const snapshot = yield* server
          .callTool({
            name: "preview_snapshot",
            arguments: { ...input, tabId: alternateTabId },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        const metadata = { ...page, title: `Snapshot ${call}`, screenshot };
        const { accessibilityTree: _tree, ...boundedMetadata } = metadata;
        expect(snapshot.isError).toBe(false);
        expect(snapshot.structuredContent).toEqual({
          ...boundedMetadata,
          omitted: ["accessibilityTree (use interactiveElements locators or preview_evaluate)"],
        });
        const [identity, text, ...rest] = snapshot.content;
        expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
          url: page.url,
        });
        expect(text?.type === "text" ? decodeJsonText(text.text) : null).toEqual(boundedMetadata);
        expect(rest).toEqual([
          {
            type: "text",
            text: "Snapshot text was bounded. Omitted: accessibilityTree (use interactiveElements locators or preview_evaluate).",
          },
          ...(images
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: new Uint8Array(Buffer.from(png, "base64")),
                },
              ]
            : []),
        ]);
      }

      const nextDefault = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(nextDefault.content.map((content) => content.type)).toEqual(["text", "text", "text"]);
      expect(nextDefault.structuredContent).toMatchObject({ title: "Snapshot 7", screenshot });
      expect(nextDefault.structuredContent).not.toHaveProperty("accessibilityTree");
      expect(requests).toBe(7);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("saves the uncapped screenshot while the agent sees the capped one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const capped =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const full =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR4nGNgYGBgYAAAAAYAAXKCmeoAAAAASUVORK5CYII=";
      const events = yield* broker.connect({ clientId: "mcp-save-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        expect(event.request.input).toEqual({ fullScreenshot: true });
        return broker.respond({
          clientId: "mcp-save-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...snapshotResult,
            screenshot: { mimeType: "image/png", data: capped, width: 1, height: 1 },
            fullScreenshot: { data: full, width: 2, height: 2 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const snapshot = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId, save: true, includeImage: true },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const { screenshotPath } = snapshot.structuredContent as { readonly screenshotPath: string };
      const saved = yield* (yield* FileSystem.FileSystem).readFile(screenshotPath);

      expect(Buffer.from(saved).toString("base64")).toBe(full);
      expect(snapshot.structuredContent).not.toHaveProperty("fullScreenshot");
      expect(snapshot.content.at(-1)).toEqual({
        type: "image",
        mimeType: "image/png",
        data: new Uint8Array(Buffer.from(capped, "base64")),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("names the screenshot destination when saving it fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* (yield* FileSystem.FileSystem).writeFileString(config.browserArtifactsDir, "occupied");
      const inputs = yield* serveSnapshots("mcp-save-failure-client", snapshotResult);

      const snapshot = yield* callSnapshot({ tabId: alternateTabId, save: true });
      const text = snapshot.content[0]?.type === "text" ? snapshot.content[0].text : "";

      expect(inputs).toEqual([{ fullScreenshot: true }]);
      expect(snapshot.isError).toBe(true);
      expect(text).toMatch(/^Preview snapshot failed: Could not save preview screenshot to /);
      expect(text).toContain(config.browserArtifactsDir);
      expect(snapshot.structuredContent).toMatchObject({
        error: { _tag: "PreviewScreenshotSaveError", message: text.slice(25) },
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("refuses preview tools to a client outside a thread before they run", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const readOnly = {
      ...invocation,
      thread: undefined,
      requestNamespace: "client:session-1",
      client: { sessionId: "session-1", label: "Claude Code", access: "read-only" as const },
    };
    const click = yield* server
      .callTool({ name: "preview_act", arguments: { action: "click", locator: "text=Send" } })
      .pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, readOnly),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(click.message).toContain("Tool 'preview_act' not found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("advertises the compact input schema for every registered tool", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tools: Record<string, Tool.Any> = PreviewToolkit.tools;

    expect(server.tools.length).toBe(Object.keys(tools).length);
    for (const { tool } of server.tools) {
      expect(tool.inputSchema, tool.name).toEqual(advertisedJsonSchema(tools[tool.name]!));
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("checks each preview_act action against that action's own input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-act-client", {});

      const missingKey = yield* callTool("preview_act", { action: "press" });
      expect(missingKey.isError).toBe(true);
      expect(inputs).toEqual([]);

      const click = yield* callTool("preview_act", {
        action: "click",
        locator: "text=Send",
        key: "Enter",
      });
      expect(click.isError).toBe(false);
      expect(inputs[0]).toEqual({ locator: "text=Send" });

      yield* callTool("preview_act", { action: "type", selector: "#name", text: "Ada" });
      expect(inputs.at(-2)).toEqual({ selector: "#name", text: "Ada" });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("rejects a hand-registered tool's undeclared argument before asking the browser", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-excess-argument-client", snapshotResult);

      const snapshot = yield* callSnapshot({ includeImages: true });

      expect(inputs).toEqual([]);
      expect(snapshot.isError).toBe(true);
      expect(snapshot.content).toEqual([
        { type: "text", text: expect.stringContaining('Unknown argument "includeImages"') },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("decodes null optional arguments the way it decodes omitted ones", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const thread = { threadId: "thread-null-arguments" };
    yield* callTool("ec_thread_read", thread);
    yield* callTool("ec_thread_read", { ...thread, afterPosition: null, view: null });
    yield* callTool("delegate_task", { task: "Inspect", target: {} });
    yield* callTool("delegate_task", { task: "Inspect", title: null, target: { model: null } });
    yield* callTool("ec_project_update", { projectId: "project-1", projectIcon: null });

    expect(calls).toHaveLength(5);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[3]).toEqual(calls[2]);
    expect(calls[4]).toStrictEqual({ projectId: "project-1", projectIcon: null });
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("decodes a JSON-stringified delegate target as the same object", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const task = "Inspect";
    const target = {
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      options: { reasoningEffort: "medium" },
    };
    yield* callTool("delegate_task", { task, target });
    yield* callTool("delegate_task", { task, target: JSON.stringify(target) });

    for (const invalidTarget of ["{model:", '{"model":42}']) {
      const error = yield* Effect.flip(callTool("delegate_task", { task, target: invalidTarget }));
      expect(error).toBeInstanceOf(McpSchema.InvalidParams);
      expect(error.message.split("\n").length).toBeLessThanOrEqual(2);
      expect(error.message).toContain("target");
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      task,
      target: {
        ...target,
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    });
    expect(calls[1]).toEqual(calls[0]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("reports the field required by the selected thread fork branch", () =>
  Effect.gen(function* () {
    const invalid = yield* Effect.flip(
      callTool("ec_thread_transfer", {
        action: "fork",
        sourcePoint: { type: "run", runId: 42 },
      }),
    );
    expect(invalid).toBeInstanceOf(McpSchema.InvalidParams);
    expect(invalid.message).toContain("sourcePoint.runId must be a string (got number)");
    expect(invalid.message).not.toContain("checkpointId");
    expect(invalid.message.split("\n").length).toBeLessThanOrEqual(2);
  }).pipe(Effect.provide(layerRecordingTools([]))),
);

it.effect("rejects arguments a tool does not declare instead of dropping them", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const launch = yield* Effect.flip(
      callTool("ec_thread_launch", { title: "Repro", scratch: true, prompt: "say hi" }),
    );
    const wait = yield* Effect.flip(
      callTool("ec_thread_wait", { threadId: "thread-excess-arguments", timeout: 5_000 }),
    );

    expect(calls).toEqual([]);
    expect(launch.message).toContain('Unknown argument "prompt"');
    expect(wait.message).toContain('Unknown argument "timeout"');
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("accepts a nested key the merged advertised schema shows", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    yield* Effect.exit(
      callTool("ec_thread_launch", {
        title: "Root",
        projectId: "project-1",
        message: "say hi",
        workspaceStrategy: { type: "root", baseRef: "main" },
      }),
    );

    expect(calls).toHaveLength(1);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect(
  "clamps ec_thread_read page sizes above their maximum instead of rejecting the call",
  () => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      const thread = { threadId: "thread-clamped-arguments" };
      // Codex never shows the model these bounds, so an over-large page must still read.
      yield* callTool("ec_thread_read", {
        ...thread,
        limit: 150,
        runLimit: 80,
        maxCharsPerItem: 60_000,
      });
      yield* callTool("ec_thread_read", {
        ...thread,
        limit: 100,
        runLimit: 50,
        maxCharsPerItem: 20_000,
      });
      yield* callTool("ec_thread_read", { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 });

      expect(calls).toEqual([
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it.effect.each(["limit", "runLimit", "maxCharsPerItem"])(
  "still rejects a ec_thread_read %s below its minimum",
  (field) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      // Zero is a different request than one item, so it fails rather than answering another question.
      const rejected = yield* callTool("ec_thread_read", {
        threadId: "thread-below-minimum",
        [field]: 0,
      }).pipe(Effect.flip);

      expect(String(rejected)).toContain(`${field} must be an integer >= 1`);
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

const clampedListLimits = [
  { tool: "ec_thread_list", input: { allProjects: true }, maximum: 100 },
  { tool: "ec_project_list", input: {}, maximum: 100 },
  { tool: "ec_queue", input: { action: "list" }, maximum: 100 },
  { tool: "ec_preview_list", input: {}, maximum: 50 },
];

it.effect.each(clampedListLimits)(
  "clamps a $tool limit above its maximum instead of rejecting the call",
  ({ tool, input, maximum }) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      yield* callTool(tool, { ...input, limit: maximum * 2 });
      yield* callTool(tool, { ...input, limit: 7 });

      expect(calls).toEqual([
        { ...input, limit: maximum },
        { ...input, limit: 7 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it("keeps cross-tool routing out of the delegate_task description", () => {
  const description = OrchestratorToolkit.tools.delegate_task.description ?? "";
  expect(description).toContain("Start one child agent with only `task`");
  // Review rounds, follow-ups, and polling are routed in the system text.
  expect(description).not.toContain("ec_thread_send");
  expect(description).not.toContain("Do not poll");
  expect(description).not.toContain("Prefer native");
});

it("exposes compact telemetry fields on delegate_task, task_status, and ec_thread_read success schemas", () => {
  for (const tool of [
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.task_status,
  ]) {
    const fields = Object.keys(tool.successSchema.fields);
    expect(fields).toEqual(expect.arrayContaining(["durationMs", "activeDurationMs", "usage"]));
  }
  const threadDetailFields = Object.keys(
    OrchestratorToolkit.tools.ec_thread_read.successSchema.fields.thread.fields,
  );
  expect(threadDetailFields).toEqual(
    expect.arrayContaining(["durationMs", "activeDurationMs", "usage"]),
  );
});

it.effect(
  "registers the pull request toolkit and surfaces a missing capability as a tool error",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "link_pull_request",
          "unlink_pull_request",
          "list_thread_pull_requests",
        ]),
      );
      const linkTool = server.tools.find(({ tool }) => tool.name === "link_pull_request");
      expect(linkTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(linkTool?.tool.annotations?.openWorldHint).toBe(false);
      expect(linkTool?.tool.description).toContain("Link a PR to this thread");
      expect(linkTool?.tool.description).toContain("settles the thread on merge");

      const denied = yield* server
        .callTool({ name: "list_thread_pull_requests", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(denied.isError).toBe(true);
      expect(denied.content).toEqual([
        { type: "text", text: "MCP credential does not grant the pull-requests capability." },
      ]);
    }).pipe(Effect.provide(layerPullRequestsTest)),
);

it.effect("bounds large ARIA trees without dropping every server locator", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 2_000 },
        (_, index) => `- button "删除 ${index}" [ref=ec-snapshot-e${index}]`,
      ).join("\n");
      const visibleText = Array.from({ length: 700 }, (_, index) => `Row ${index} value`).join(
        "\n",
      );
      yield* serveSnapshots("mcp-large-server-refs", {
        ...snapshotResult,
        visibleText,
        accessibilityTree,
      });
      const result = yield* callSnapshot({ includeImage: false });
      expect(result.isError).toBe(false);
      const metadata = result.structuredContent as {
        accessibilityTree: string;
        visibleText: string;
      };
      expect(metadata.visibleText.slice(0, 1_000)).toBe(visibleText.slice(0, 1_000));
      expect(metadata.accessibilityTree).toContain("[ref=ec-snapshot-e0]");
      expect(metadata.accessibilityTree.length).toBeLessThan(accessibilityTree.length);
      const body = result.content[1];
      expect(Buffer.byteLength(body?.type === "text" ? body.text : "", "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the snapshot text under the agent's output ceiling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const pageText = "/Users/theo/Code/project\nClaude, Codex · 79 threads\n".repeat(600);
      const element = (name: string, index: number) => ({
        tag: "div",
        role: "presentation",
        name,
        selector: `div:nth-of-type(${index})`,
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      });
      const oversized = {
        ...snapshotResult,
        visibleText: pageText,
        interactiveElements: [
          element(pageText, 1),
          element(pageText, 2),
          element(pageText, 3),
          element("Continue", 4),
        ],
        accessibilityTree: { nodes: Array.from({ length: 2_000 }, (_, i) => ({ nodeId: `${i}` })) },
        consoleEntries: Array.from({ length: 100 }, (_, i) => ({
          level: "log",
          text: `entry ${i}`,
          timestamp: "t",
        })),
      };
      yield* serveSnapshots("mcp-bounded-client", oversized);

      const snapshot = yield* callSnapshot({ includeImage: false });

      expect(snapshot.isError).toBe(false);
      const [identity, text, notice] = snapshot.content;
      expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
        url: oversized.url,
      });
      expect(text?.type).toBe("text");
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly accessibilityTree?: unknown;
        readonly visibleText: string;
        readonly interactiveElements: ReadonlyArray<{ readonly name: string }>;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.accessibilityTree).toBeUndefined();
      expect(parsed.visibleText.length).toBeLessThanOrEqual(8_001);
      expect(parsed.interactiveElements).toHaveLength(4);
      expect(parsed.interactiveElements[0]?.name.length).toBeLessThanOrEqual(201);
      expect(parsed.interactiveElements[3]?.name).toBe("Continue");
      expect(parsed.consoleEntries).toHaveLength(40);
      expect(parsed.consoleEntries[0]?.text).toBe("entry 60");
      expect(notice?.type === "text" ? notice.text : "").toContain("accessibilityTree");
      expect(notice?.type === "text" ? notice.text : "").toContain("60 older console entries");
      expect(snapshot.structuredContent).toEqual({
        ...parsed,
        omitted: expect.arrayContaining(["60 older console entries"]),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

// regression: #10501 keep preview snapshots usable by the agent
it.effect("bounds the snapshot text even when nothing but logs and the title are large", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const oversized = {
        ...snapshotResult,
        title: `t${"😀".repeat(35_000)}`,
        interactiveElements: [],
        consoleEntries: [{ level: "log", text: `x${"😀".repeat(35_000)}`, timestamp: "t" }],
      };
      yield* serveSnapshots("mcp-bounded-logs-client", oversized);

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, text] = snapshot.content;
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly title: string;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.title.isWellFormed()).toBe(true);
      expect(parsed.title.length).toBe(2_048);
      expect(parsed.consoleEntries[0]?.text.isWellFormed()).toBe(true);
      expect(parsed.consoleEntries[0]?.text.length).toBe(500);
      const notice = snapshot.content[2];
      const noticeText = notice?.type === "text" ? notice.text : "";
      expect(noticeText).toContain("url or title after 2048 characters");
      expect(noticeText).toContain("console entries text after 500 characters");
    }),
  ).pipe(Effect.provide(layerTest)),
);

// regression: #13558 preview snapshots overflowed the agent's tool output
it.effect("bounds page text made of wide characters before dropping locators", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* serveSnapshots("mcp-wide-text-client", {
        ...snapshotResult,
        visibleText: "界".repeat(9_000),
        interactiveElements: Array.from({ length: 20 }, (_, i) => ({
          tag: "button",
          role: "button",
          name: `Button ${i}`,
          selector: `#button-${i}`,
          x: 0,
          y: 0,
          width: 10,
          height: 10,
        })),
      });

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, text, notice] = snapshot.content;
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly visibleText: string;
        readonly interactiveElements: ReadonlyArray<unknown>;
      };
      expect(parsed.visibleText).toMatch(/^界+…$/);
      expect(parsed.interactiveElements).toHaveLength(20);
      expect(notice?.type === "text" ? notice.text : "").toContain(
        "visibleText after 4000 characters",
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("terminates HTTP MCP sessions with DELETE", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "providerTokenWithoutDots";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layerServer = McpHttpServer.layerMcpTransport(Layer.empty).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const sessionId = initializeResponse.headers["mcp-session-id"];
      expect(initializeResponse.status).toBe(200);
      expect(sessionId).not.toBeNull();

      const missingSessionResponse = yield* httpClient.del("/mcp");
      expect(missingSessionResponse.status).toBe(400);

      const unknownSessionResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": "unknown-session" },
      });
      expect(unknownSessionResponse.status).toBe(404);

      const terminateResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": sessionId! },
      });
      expect(terminateResponse.status).toBe(204);

      const reusedSessionResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId!,
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}`,
          "application/json",
        ),
      });
      expect(reusedSessionResponse.status).toBe(404);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("answers 2026-07-28 discovery and keeps 2025-06-18 as the initialize fallback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "providerTokenWithoutDots";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports success.",
          success: Schema.Struct({ ok: Schema.Boolean }),
        }),
      );
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const discoverResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "server/discover",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"mcp-test","version":"1.0.0"}}}}`,
          "application/json",
        ),
      });
      expect(discoverResponse.status).toBe(200);
      const discovered = (yield* discoverResponse.json) as {
        result: { supportedVersions: ReadonlyArray<string> };
      };
      expect(discovered.result.supportedVersions).toEqual(
        expect.arrayContaining(["2026-07-28", "2025-06-18"]),
      );

      const toolsResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "tools/list",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
              },
            },
          }),
          "application/json",
        ),
      });
      expect(toolsResponse.status).toBe(200);
      const tools = (yield* toolsResponse.json) as {
        error?: unknown;
        result: { tools: ReadonlyArray<{ name: string }> };
      };
      expect(tools.error).toBeUndefined();
      expect(tools.result.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "probe" })]),
      );

      // The Go MCP SDK sends this without request metadata, though 2026-07-28 does not define it.
      const rootsChanged = (
        client: HttpClient.HttpClient,
        message: object = {},
        headers: Record<string, string> = {},
      ) =>
        client.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-method": "notifications/roots/list_changed",
            "mcp-protocol-version": "2026-07-28",
            ...headers,
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/roots/list_changed",
              params: {},
              ...message,
            }),
            "application/json",
          ),
        });
      const acknowledged = yield* rootsChanged(httpClient);
      expect(acknowledged.status).toBe(202);
      expect(yield* acknowledged.text).toBe("");
      expect((yield* rootsChanged(yield* HttpClient.HttpClient)).status).toBe(401);
      expect((yield* rootsChanged(httpClient, { id: 7 })).status).toBe(400);
      expect((yield* rootsChanged(httpClient, {}, { origin: "https://example.com" })).status).toBe(
        403,
      );
      expect((yield* rootsChanged(httpClient, {}, { "mcp-method": "tools/list" })).status).toBe(
        400,
      );
      expect(
        (yield* rootsChanged(
          httpClient,
          {
            method: "notifications/cancelled",
            params: {
              _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
              requestId: 9,
            },
          },
          { "mcp-method": "notifications/cancelled" },
        )).status,
      ).toBe(202);
      expect(
        (yield* rootsChanged(
          httpClient,
          {
            method: "notifications/cancelled",
            params: {
              _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18" },
              requestId: 9,
            },
          },
          { "mcp-method": "notifications/cancelled" },
        )).status,
      ).toBe(400);
      expect(
        (yield* httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-method": "notifications/roots/list_changed",
            "mcp-protocol-version": "2026-07-28",
          },
          body: HttpBody.text(
            JSON.stringify([
              {
                jsonrpc: "2.0",
                method: "notifications/roots/list_changed",
                params: {},
              },
            ]),
            "application/json",
          ),
        })).status,
      ).toBe(400);

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2099-01-01","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initializeResponse.status).toBe(200);
      const initialized = (yield* initializeResponse.json) as {
        result: { protocolVersion: string };
      };
      expect(initialized.result.protocolVersion).toBe("2025-06-18");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("admits provider and OAuth client credentials and points only clients at OAuth", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const providerToken = "providerTokenWithoutDots";
      const clientToken = "client-payload.client-signature";
      const providerScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration", "device", "preview"]),
        issuedAt: 1,
      };
      const clientScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const seen: Array<McpInvocationContext.McpInvocationScope> = [];
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports the caller.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() =>
              McpInvocationContext.McpInvocationContext.pipe(
                Effect.tap((scope) => Effect.sync(() => seen.push(scope))),
                Effect.as({ ok: true }),
              ),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                token === providerToken
                  ? (providerScope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${clientToken}` ? clientScope : undefined,
              ),
          }),
        ),
        Layer.provide(ServerHttp.layerBrowserApiCors),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-origin-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const traced = recordSpans();
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
        Effect.withTracer(traced.tracer),
      );
      const httpClient = yield* HttpClient.HttpClient;
      const call = (token: string | undefined) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          if (initialize.status !== 200) return initialize;
          return yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probe","arguments":{}}}`,
              "application/json",
            ),
          });
        });

      expect((yield* call(providerToken)).status).toBe(200);
      // The tool gets its own span, without its arguments, which starts once authentication has ended.
      const toolSpan = traced.spans.find((span) => span.name === "mcp.tool.probe");
      expect(Object.fromEntries(toolSpan?.attributes ?? [])).toEqual({
        "rpc.system": "mcp",
        "rpc.method": "tools/call",
        "mcp.tool.name": "probe",
      });
      const authSpan = traced.spans.find(
        (span) =>
          span.name === "McpHttpServer.authenticateRequest" && span.traceId === toolSpan?.traceId,
      );
      expect(authSpan).toBeDefined();
      expect(traced.order.slice(0, traced.order.indexOf(`start ${toolSpan?.spanId}`))).toContain(
        `end ${authSpan?.spanId}`,
      );
      expect((yield* call(clientToken)).status).toBe(200);
      expect(seen.map((scope) => scope.requestNamespace)).toEqual([
        "provider-session",
        "client:session-1",
      ]);

      expect(seen[0]?.capabilities).toEqual(new Set(["orchestration", "preview"]));
      const missing = yield* call(undefined);
      expect(missing.status).toBe(401);
      expect(missing.headers["www-authenticate"]).toMatch(
        /^Bearer resource_metadata="http:\/\/[^"]+\/\.well-known\/oauth-protected-resource\/mcp"$/,
      );

      const expiredClient = yield* call("stale-payload.stale-signature");
      expect(expiredClient.headers["www-authenticate"]).toContain("resource_metadata=");
      expect(expiredClient.headers["www-authenticate"]).toContain('error="invalid_token"');

      const spansBeforeRejection = traced.spans.length;
      const deadProvider = yield* call("deadProviderToken");
      expect(deadProvider.status).toBe(401);
      expect(deadProvider.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
      // A rejected credential is recorded on the auth span, and nothing is handled.
      const rejectedSpans = traced.spans.slice(spansBeforeRejection);
      expect(
        rejectedSpans
          .filter((span) => span.name === "McpHttpServer.authenticateRequest")
          .map((span) => span.events.map(([name]) => name)),
      ).toEqual([[expect.stringContaining("unknown_or_expired_token")]]);
      expect(
        rejectedSpans.filter(
          (span) => span.name.startsWith("mcp.tool.") || span.name.startsWith("McpServer."),
        ),
      ).toEqual([]);

      // A present, disallowed Origin is refused with 403 before credentials or CORS answer.
      const foreignOrigin = (method: "POST" | "OPTIONS", token: string | undefined) =>
        httpClient.execute(
          HttpClientRequest.make(method)("/mcp", {
            headers: {
              origin: "https://untrusted.invalid",
              accept: "application/json, text/event-stream",
              "access-control-request-method": "POST",
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            },
            ...(method === "POST"
              ? {
                  body: HttpBody.text(
                    `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                    "application/json",
                  ),
                }
              : {}),
          }),
        );
      expect((yield* foreignOrigin("POST", providerToken)).status).toBe(403);
      expect((yield* foreignOrigin("POST", undefined)).status).toBe(403);
      expect((yield* foreignOrigin("OPTIONS", undefined)).status).toBe(403);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("accepts case-insensitive MCP bearer schemes and diagnoses rejected credentials", () => {
  const messages: Array<unknown> = [];
  const logger = Logger.make(({ message }) => messages.push(message));
  const layerAuth = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-auth-header-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.scoped(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const providerToken = issued.config.authorizationHeader.slice("Bearer ".length);
      const oauth = yield* auth.issueMcpClientSession({
        label: "MCP header test",
        access: "read-only",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      yield* HttpRouter.serve(
        McpHttpServer.layerMcpTransport(Layer.empty).pipe(
          Layer.provide(McpOAuth.layerMcpClientAuthenticator),
          Layer.provide(ServerSettings.layerTest()),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const initialize = (authorization?: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-header-test","version":"1.0.0"}}}`,
            "application/json",
          ),
        });

      for (const scheme of ["Bearer", "bearer", "bEaReR"]) {
        for (const [kind, token] of [
          ["provider", providerToken],
          ["OAuth", oauth.token],
        ]) {
          const response = yield* initialize(`${scheme} ${token}`);
          expect.soft(response.status, `${kind} ${scheme}`).toBe(200);
        }
      }
      messages.length = 0;
      for (const [authorization, reason] of [
        [undefined, "missing_authorization_header"],
        [`Basic ${providerToken}`, "unsupported_scheme"],
        ["Bearer", "missing_bearer_token"],
        ["bEaReR ", "missing_bearer_token"],
        [`bearer ${providerToken.toUpperCase()}`, "unknown_or_expired_token"],
        [`bEaReR ${oauth.token.toUpperCase()}`, "unknown_or_expired_token"],
      ] as const) {
        const response = yield* initialize(authorization);
        expect(response.status).toBe(401);
        expect
          .soft(messages.at(-1))
          .toEqual(["rejected MCP request with an unusable credential", { reason }]);
        const body = yield* response.text;
        expect(body).not.toContain(providerToken);
        expect(body).not.toContain(oauth.token);
        expect(JSON.stringify(response.headers)).not.toContain(providerToken);
        expect(JSON.stringify(response.headers)).not.toContain(oauth.token);
      }
      yield* registry.revokeThread(threadId);
      yield* auth.revokeSession(oauth.sessionId);
      for (const token of [providerToken, oauth.token]) {
        expect((yield* initialize(`bearer ${token}`)).status).toBe(401);
      }
      expect(JSON.stringify(messages)).not.toContain(providerToken);
      expect(JSON.stringify(messages)).not.toContain(oauth.token);
      expect(JSON.stringify(messages)).not.toContain(providerToken.toUpperCase());
      expect(JSON.stringify(messages)).not.toContain(oauth.token.toUpperCase());
    }),
  ).pipe(
    Effect.provide(
      layerAuth.pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    ),
  );
});

it.effect("gives outside clients an upload URL on the origin their request reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "outsideClientToken";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: `client:${token}`,
        thread: undefined,
        client: { sessionId: token, label: "Hosted agent", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerAttachmentToolkit,
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        // Signs in the way an OAuth client such as a hosted ChatGPT app does.
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${token}` ? scope : undefined,
              ),
          }),
        ),
        Layer.provide(
          AssetSigner.layer.pipe(
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-upload-" })),
            Layer.provideMerge(DocumentText.layer),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const prepareUpload = (proxyHeaders: Record<string, string>) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...proxyHeaders,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  name: "ec_attachment_prepare_upload",
                  arguments: {
                    upload: {
                      type: "image",
                      name: "shot.png",
                      mimeType: "image/png",
                      sizeBytes: 6,
                    },
                  },
                },
              }),
              "application/json",
            ),
          });
          const body = (yield* response.json) as {
            result: { structuredContent: { uploadUrl: string } };
          };
          return body.result.structuredContent;
        });

      const direct = yield* prepareUpload({});
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      expect(new URL(direct.uploadUrl).origin).toBe(`http://127.0.0.1:${address.port}`);

      const proxied = yield* prepareUpload({ "x-forwarded-proto": "https" });
      expect(new URL(proxied.uploadUrl).protocol).toBe("https:");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("hides tools for links and refuses another environment while the beta is off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "linksToken";
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make("thread-links"),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const LinksToolkit = Toolkit.make(
        Tool.make("links", {
          description: "Lists links.",
          success: Schema.Struct({ links: Schema.Number }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
        Tool.make("where", {
          description: "Says where it ran.",
          parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
          success: Schema.Struct({ ranIn: Schema.String }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
      );
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          LinksToolkit,
          McpToolAccess.toLayer(LinksToolkit, {
            links: McpToolAccess.reads(() => Effect.succeed({ links: 0 })),
            where: McpToolAccess.reads(() => Effect.succeed({ ranIn: "here" })),
          }),
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) => Effect.succeed(presented === token ? scope : undefined),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const rpc = (method: string, params: object) =>
        httpClient
          .post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((response) => response.json));
      const listed = () =>
        rpc("tools/list", {}).pipe(
          Effect.map((body) =>
            (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools.map(
              (tool) => tool.name,
            ),
          ),
        );
      const ranIn = (where: EnvironmentId) =>
        rpc("tools/call", { name: "where", arguments: { environmentId: where } }).pipe(
          Effect.map(
            (body) =>
              (
                body as {
                  result: {
                    isError?: boolean;
                    structuredContent?: unknown;
                    content: ReadonlyArray<{ text: string }>;
                  };
                }
              ).result,
          ),
        );
      const elsewhere = EnvironmentId.make("environment-elsewhere");

      expect(yield* listed()).toEqual(["where"]);
      expect(yield* ranIn(elsewhere)).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("Linked environments is off on this machine") }],
      });
      expect((yield* ranIn(environmentId)).structuredContent).toEqual({ ranIn: "here" });

      yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
      expect(yield* listed()).toEqual(["links", "where"]);
      // On, the call goes on to the forwarding, which this server lacks.
      expect(yield* ranIn(elsewhere)).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("cannot reach linked environments") }],
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "lists watch tools only to threads that are not delegated children, and forge tools only where the project has a forge",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopeFor = (
          token: string,
          subagent: boolean,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: ThreadId.make(`thread-${token}`),
            providerSessionId: token,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent,
          },
          client: undefined,
          capabilities: new Set(["pull-requests"]),
          issuedAt: 1,
        });
        const scopes = new Map([
          ["parentToken", scopeFor("parentToken", false)],
          ["childToken", scopeFor("childToken", true)],
          ["noForgeToken", scopeFor("noForgeToken", false)],
        ]);
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerPullRequestsToolkit,
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService.PullRequestService)({
                servesProject: (projectId) => Effect.succeed(projectId !== "project-noForgeToken"),
              }),
              Layer.mock(GitManager.GitManager)({}),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    projectId: ProjectId.make(threadId.replace("thread-", "project-")),
                  } as never),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const listedTools = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const listed = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
                "application/json",
              ),
            });
            const body = (yield* listed.json) as {
              readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
            };
            return body.result.tools.map((tool) => tool.name);
          });

        const parentTools = yield* listedTools("parentToken");
        const childTools = yield* listedTools("childToken");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "link_pull_request",
            "watch_pull_request",
            "unwatch_pull_request",
          ]),
        );
        expect(childTools).toContain("link_pull_request");
        expect(childTools).not.toContain("watch_pull_request");
        expect(childTools).not.toContain("unwatch_pull_request");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "pull_request_read",
            "pull_request_review",
            "pull_request_merge",
            "ci_logs",
            "ci_rerun",
          ]),
        );
        const noForgeTools = yield* listedTools("noForgeToken");
        expect(noForgeTools).toEqual(
          expect.arrayContaining(["link_pull_request", "watch_pull_request"]),
        );
        expect(
          noForgeTools.filter((name) => name.startsWith("pull_request_") || name.startsWith("ci_")),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["guest share", "linked origin"] as const)(
  "hides previously discovered surface tools when a thread gains a %s",
  (restriction) =>
    Effect.scoped(
      Effect.gen(function* () {
        let restricted = false;
        const scope = { ...invocation, capabilities: new Set(["orchestration"] as const) };
        const surface = yield* SurfaceView.make({
          environmentId,
          findThread: () =>
            Effect.sync(() => ({
              projectId: ProjectId.make("surface-project"),
              archivedAt: null,
              deletedAt: null,
              ...(restricted && restriction === "guest share"
                ? {
                    guestShare: {
                      id: GuestShareId.make("surface-guest"),
                      host: "guest.example",
                      createdAt: "2026-01-01T00:00:00.000Z",
                      expiresAt: "2099-01-01T00:00:00.000Z",
                      guestName: null,
                      messages: [],
                    },
                  }
                : {}),
              ...(restricted && restriction === "linked origin"
                ? { linkOrigin: { sessionId: "linked-session", label: "Linked environment" } }
                : {}),
            })),
          isThreadDevice: () => Effect.succeed(false),
        });
        const connection = { connectionId: "surface-owner", scopes: [AuthTerminalReadScope] };
        const view = {
          state: "open",
          active: { kind: "terminal", terminalId: "pane", outputShared: true },
        } as const;
        const claim = yield* surface.report(connection, {
          threadId,
          action: "claim",
          expectedGeneration: null,
          view,
        });
        if (claim.status !== "accepted") throw new Error("Expected a sharing lease");
        yield* surface.report(connection, {
          threadId,
          action: "update",
          generation: claim.generation,
          sequence: 1,
          view,
        });
        const routes = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(McpHttpServer.layerSurfaceToolkit, McpHttpServer.layerToolSearch),
        ).pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-surface-revocation-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(Layer.succeed(SurfaceView.SurfaceViewService, surface)),
          Layer.provide(
            Layer.mock(TerminalManager)({
              readTail: () => Effect.succeedSome({ text: "pane output", truncated: false }),
            }),
          ),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(token === "surface-token" ? scope : undefined),
            }),
          ),
        );
        yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: "Bearer surface-token",
          [MCP_TOOL_EXPOSURE_HEADER]: "deferred",
        };
        const initialize = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: client.initializePayload,
            }),
            "application/json",
          ),
        });
        const rpc = (method: string, params: object) =>
          httpClient
            .post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": client.protocolVersion,
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            })
            .pipe(Effect.flatMap((response) => response.text));
        const call = (name: string, args = {}) => rpc("tools/call", { name, arguments: args });
        const search = call("tool_search", { query: "surface_status terminal_read" });
        const list = rpc("tools/list", {});
        const names = ["surface_status", "terminal_read"];
        const initialSearch = yield* search;
        const initialList = yield* list;
        for (const name of names) {
          expect(initialSearch).toContain(`"name":"${name}"`);
          expect(initialList).toContain(`"name":"${name}"`);
        }
        expect(yield* call("surface_status")).toContain('"state":"open"');
        expect(yield* call("terminal_read")).toContain("pane output");

        restricted = true;
        const restrictedSearch = yield* search;
        const restrictedList = yield* list;
        for (const name of names) {
          expect(restrictedSearch).not.toContain(`"name":"${name}"`);
          expect(restrictedList).not.toContain(`"name":"${name}"`);
          expect(yield* call(name)).toContain('"state":"unavailable"');
        }
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.effect("revokes Device discovery and calls for an existing provider credential", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "stale-device-credential";
      const threadId = ThreadId.make("thread-live-device");
      const projectId = ProjectId.make("project-live-device");
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "session-live-device",
        thread: {
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "session-live-device",
        },
        client: undefined,
        capabilities: new Set(["device", "orchestration", "preview"]),
        issuedAt: 1,
      };
      const settingsContext = yield* Layer.build(
        ServerSettings.layerTest({
          enableDeviceSupport: true,
          enableAgentDeviceAccess: true,
        }),
      );
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const routes = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(McpHttpServer.layerDeviceToolkit, McpHttpServer.layerToolSearch),
      ).pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-device-revocation-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed({ projectId } as never),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome({ id: projectId } as never),
          }),
        ),
        Layer.provide(
          Layer.mock(DeviceService.DeviceService)({
            sessionsForThread: () => Effect.succeed([]),
          }),
        ),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) => Effect.succeed(presented === token ? scope : undefined),
          }),
        ),
      );
      yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        [MCP_TOOL_EXPOSURE_HEADER]: "deferred",
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"device-test","version":"1.0.0"}}}',
          "application/json",
        ),
      });
      const rpc = (method: string, params: object) =>
        httpClient
          .post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((response) => response.text));
      const call = (name: string, args = {}) => rpc("tools/call", { name, arguments: args });
      expect(
        yield* call("tool_search", { query: "device_list device_open device_screenshot" }),
      ).toContain("device_list");
      expect(yield* rpc("tools/list", {})).toContain("device_list");
      expect(yield* call("device_screenshot")).toContain("No device is open in this thread");

      const expectHidden = Effect.gen(function* () {
        expect(yield* rpc("tools/list", {})).not.toContain('"name":"device_');
        const search = yield* call("tool_search", {
          query: "device_list device_open device_screenshot",
        });
        expect(search).not.toContain('"name":"device_');
        expect(search).not.toContain("notifications/tools/list_changed");
        for (const name of ["device_list", "device_open", "device_screenshot", "device_close"]) {
          expect(yield* call(name)).toContain("Agent device access is turned off");
        }
      });
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: false } },
      });
      yield* expectHidden;
      yield* settings.updateSettings({
        enableAgentDeviceAccess: false,
        projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
      });
      expect(yield* rpc("tools/list", {})).toContain("device_open");
      expect(yield* call("device_screenshot")).toContain("No device is open in this thread");

      yield* settings.updateSettings({ enableDeviceSupport: false });
      yield* expectHidden;
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tool_search applies every EnabledWhen gate that tools/list applies", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (
        token: string,
        subagent: boolean,
      ): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("codex"),
          subagent,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const scopes = new Map([
        ["leadToken", scopeFor("leadToken", false)],
        ["noForgeToken", scopeFor("noForgeToken", false)],
        ["childToken", scopeFor("childToken", true)],
        ["statelessToken", scopeFor("statelessToken", false)],
      ]);
      const probe = (name: string, description: string) =>
        Tool.make(name, {
          description,
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const GatedToolkit = Toolkit.make(
        probe("links_probe", "Quokka links probe.").annotate(
          McpSchema.EnabledWhen,
          McpInvocationContext.hiddenWhileLinksOff,
        ),
        probe("forge_probe", "Wombat forge probe.").annotate(
          McpSchema.EnabledWhen,
          McpInvocationContext.hiddenWithoutForge,
        ),
        probe("child_probe", "Numbat child probe.").annotate(
          McpSchema.EnabledWhen,
          McpInvocationContext.hiddenFromSubagents,
        ),
        probe("outside_probe", "Zebracorn outside probe.").annotate(
          McpSchema.EnabledWhen,
          McpInvocationContext.hiddenFromThreads,
        ),
        probe("profile_probe", "Dingo profile probe.").annotate(
          McpSchema.EnabledWhen,
          (profile) => profile.protocolVersion === "2026-07-28",
        ),
        probe("plain_probe", "Bilby plain probe."),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({}));
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            GatedToolkit,
            McpToolAccess.toLayer(GatedToolkit, {
              links_probe: reads,
              forge_probe: reads,
              child_probe: reads,
              outside_probe: reads,
              profile_probe: reads,
              plain_probe: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            McpToolAccessTestkit.liveThreadsLayer,
            Layer.mock(PullRequestService.PullRequestService)({
              servesProject: (projectId) => Effect.succeed(projectId !== "project-noForgeToken"),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  projectId: ProjectId.make(threadId.replace("thread-", "project-")),
                } as never),
            }),
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const replyOf = (text: string) =>
        text
          .split("\n")
          .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
          .map(
            (line) =>
              JSON.parse(line.replace(/^data: /u, "")) as {
                readonly id?: number;
                readonly result: {
                  readonly structuredContent: { readonly tools: ReadonlyArray<{ name: string }> };
                };
              },
          )
          .find((message) => message.id === 2)!.result;
      const found = (text: string) =>
        replyOf(text).structuredContent.tools.map((listed) => listed.name);
      const session = (token: string) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            [MCP_TOOL_EXPOSURE_HEADER]: "deferred",
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpcText = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(Effect.flatMap((response) => response.text));
          return {
            search: (query: string) =>
              rpcText("tools/call", { name: "tool_search", arguments: { query } }),
          };
        });
      // A gate keeps a tool out of search, so nothing loads and no list_changed goes out.
      const expectHidden = (text: string) => {
        expect(found(text)).toEqual([]);
        expect(text).not.toContain("notifications/tools/list_changed");
      };
      const expectFound = (text: string, name: string) => {
        expect(found(text)).toEqual([name]);
        expect(text).toContain("notifications/tools/list_changed");
      };

      const lead = yield* session("leadToken");
      expectHidden(yield* lead.search("quokka"));
      expectHidden(yield* lead.search("zebracorn"));
      expectHidden(yield* lead.search("dingo"));
      yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
      expectFound(yield* lead.search("quokka"), "links_probe");
      expectFound(yield* lead.search("wombat"), "forge_probe");
      expectFound(yield* lead.search("numbat"), "child_probe");

      const noForge = yield* session("noForgeToken");
      expectHidden(yield* noForge.search("wombat"));
      expectFound(yield* noForge.search("bilby"), "plain_probe");

      const child = yield* session("childToken");
      expectHidden(yield* child.search("numbat"));
      // The child's lineage does admit an ungated tool, so only the gate hid the probe.
      expectFound(yield* child.search("bilby"), "plain_probe");

      // 2026-07-28 requests carry McpRequestContext without McpServerClient.
      const meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
      };
      const stateless = (method: string, params: object, name: string) =>
        httpClient
          .post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: "Bearer statelessToken",
              [MCP_TOOL_EXPOSURE_HEADER]: "deferred",
              "mcp-protocol-version": "2026-07-28",
              "mcp-method": method,
              "mcp-name": name,
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params: { ...params, _meta: meta } }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((response) => response.text));
      expect(
        found(
          yield* stateless(
            "tools/call",
            { name: "tool_search", arguments: { query: "dingo" } },
            "tool_search",
          ),
        ),
      ).toEqual(["profile_probe"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "narrows an OAuth client's modes to the EC-Mode-Limit it sends, and never widens them",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const clientToken = "client-payload.client-signature";
        const clientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:linked",
          thread: undefined,
          client: { sessionId: "linked", label: "Egress Code · laptop", access: "auto" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        // Starts a thread at the modes the gate hands it, so the outcome is those modes.
        const StartsToolkit = Toolkit.make(
          Tool.make("starts", {
            description: "Reports the modes a started thread would run with.",
            parameters: Schema.Struct({
              runtimeMode: Schema.optional(RuntimeMode),
              interactionMode: Schema.optional(ProviderInteractionMode),
            }),
            success: Schema.Struct({ modes: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
            dependencies: [
              McpInvocationContext.McpInvocationContext,
              ThreadManagementService.ThreadManagementService,
            ],
          }),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            StartsToolkit,
            McpToolAccess.toLayer(StartsToolkit, {
              starts: McpToolAccess.startsThreads(
                (input) => input,
                (_, modes) =>
                  Effect.succeed({ modes: `${modes.runtimeMode}/${modes.interactionMode}` }),
                "stamped",
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: () => Effect.undefined,
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === `Bearer ${clientToken}`
                    ? clientScope
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const decodeOutcome = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              result: Schema.Struct({
                content: Schema.Array(Schema.Struct({ text: Schema.String })),
              }),
            }),
          ),
        );
        const decodeText = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Union([
              Schema.Struct({ modes: Schema.String }),
              Schema.Struct({ code: Schema.String }),
            ]),
          ),
        );
        /** Starts a thread as the client, with `limit` as EC-Mode-Limit; the HTTP status or the outcome. */
        const start = (limit: string | undefined, args: Record<string, string> = {}) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${clientToken}`,
              ...(limit === undefined ? {} : { "ec-mode-limit": limit }),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            if (initialize.status !== 200) return initialize.status;
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name: "starts", arguments: args },
                }),
                "application/json",
              ),
            });
            const body = yield* decodeOutcome(yield* response.text);
            const outcome = yield* decodeText(
              body.result.content.map((part) => part.text).join(""),
            );
            return "code" in outcome ? outcome.code : outcome.modes;
          });

        // Approved for auto: without the header the client keeps its ceiling.
        expect(yield* start(undefined)).toBe("auto/default");
        // The header narrows both modes, and asking above it is refused.
        expect(yield* start("approval-required/plan")).toBe("approval-required/plan");
        expect(yield* start("approval-required/plan", { runtimeMode: "auto" })).toBe(
          "runtime_mode_escalation_denied",
        );
        expect(yield* start("auto-accept-edits/plan", { interactionMode: "default" })).toBe(
          "interaction_mode_escalation_denied",
        );
        // A broader header changes nothing: the approved ceiling still holds.
        expect(yield* start("full-access/default")).toBe("auto/default");
        expect(yield* start("full-access/default", { runtimeMode: "full-access" })).toBe(
          "runtime_mode_escalation_denied",
        );
        // A malformed header is refused before anything runs.
        expect(yield* start("auto")).toBe(400);
        expect(yield* start("auto/default/extra")).toBe(400);
        expect(yield* start("root/default")).toBe(400);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists tools by delegated role and deferred exposure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("copilot"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const scopes = new Map([
        ["deferringToken", scopeFor("deferringToken")],
        ["otherToken", scopeFor("otherToken")],
        ["inspectorToken", scopeFor("inspectorToken")],
        ["plannerToken", scopeFor("plannerToken")],
        ["plannerHeaderlessToken", scopeFor("plannerHeaderlessToken")],
        ["reviewerToken", scopeFor("reviewerToken")],
        ["reviewerHeaderlessToken", scopeFor("reviewerHeaderlessToken")],
        ["reviewerBridgeToken", scopeFor("reviewerBridgeToken")],
        ["performanceToken", scopeFor("performanceToken")],
        ["performanceUnderReviewerToken", scopeFor("performanceUnderReviewerToken")],
        ["reviewerUnderPerformanceToken", scopeFor("reviewerUnderPerformanceToken")],
        ["coderToken", scopeFor("coderToken")],
        ["coderHeaderlessToken", scopeFor("coderHeaderlessToken")],
        ["plainChildToken", scopeFor("plainChildToken")],
        // liveThreadShell runs on codex, so this root owns an active run.
        [
          "activeRootToken",
          {
            ...scopeFor("activeRootToken"),
            thread: {
              ...scopeFor("activeRootToken").thread,
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          },
        ],
        ["unknownRoleToken", scopeFor("unknownRoleToken")],
      ]);
      const parentId = ThreadId.make("thread-parent");
      const survey = "Survey the workspace.";
      const plannerPrompt = taskPrompt({ role: "planner", task: survey });
      const reviewerPrompt = taskPrompt({ role: "review", task: survey });
      const coderPrompt = taskPrompt({ role: "implementation", task: survey });
      const performancePrompt = taskPrompt({
        role: "implementation",
        title: "Performance Inspector",
        task: survey,
      });
      const delegatedTask = (token: string, prompt: string, parent = parentId) => ({
        child: ThreadId.make(`thread-${token}`),
        parent,
        prompt,
      });
      const delegatedTasks = [
        delegatedTask("inspectorToken", taskPrompt({ role: "inspector", task: survey })),
        delegatedTask("plannerToken", plannerPrompt),
        delegatedTask("plannerHeaderlessToken", plannerPrompt),
        delegatedTask("reviewerToken", reviewerPrompt),
        delegatedTask("reviewerHeaderlessToken", reviewerPrompt),
        delegatedTask("reviewerBridgeToken", reviewerPrompt),
        delegatedTask("performanceToken", performancePrompt),
        delegatedTask(
          "performanceUnderReviewerToken",
          performancePrompt,
          ThreadId.make("thread-reviewerToken"),
        ),
        delegatedTask(
          "reviewerUnderPerformanceToken",
          reviewerPrompt,
          ThreadId.make("thread-performanceToken"),
        ),
        delegatedTask("coderToken", coderPrompt),
        delegatedTask("coderHeaderlessToken", coderPrompt),
        delegatedTask("plainChildToken", taskPrompt({ task: survey })),
      ];
      const lineageReads: ThreadId[] = [];
      const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
        getThreadRecords: (id, _fields, filter) =>
          Effect.sync(() => {
            lineageReads.push(id);
            const shell = McpToolAccessTestkit.liveThreadShell(id);
            const parent =
              delegatedTasks.find(({ child }) => child === id)?.parent ??
              (id === "thread-unknownRoleToken" ? parentId : undefined);
            const projection = McpToolAccessTestkit.idleThreadProjection(
              parent === undefined
                ? shell
                : {
                    ...shell,
                    lineage: {
                      rootThreadId: parentId,
                      parentThreadId: parent,
                      relationshipToParent: "subagent",
                    },
                  },
            );
            return {
              ...projection,
              subagents: delegatedTasks.flatMap(({ child, parent, prompt }) =>
                id === parent && filter?.subagentChildThreadIds?.includes(child)
                  ? [{ childThreadId: child, prompt } as OrchestrationV2Subagent]
                  : [],
              ),
            };
          }),
      });
      const inspectorTools = [
        "ec_lesson_read",
        "ec_lesson_search",
        "ec_scratchpad",
        "ec_ws_map",
        "ec_ws_read",
        "ec_ws_recent",
        "ec_ws_search",
        "ec_ws_symbols",
      ];
      const tool = <Name extends string>(name: Name, description = name as string) =>
        Tool.make(name, {
          description,
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const conditionalTool = <Name extends string>(name: Name, description = name as string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({
            action: Schema.optionalKey(Schema.String),
            kind: Schema.optionalKey(Schema.String),
            path: Schema.optionalKey(Schema.String),
          }),
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const verifyDiffDescription = ReviewToolkit.tools.ec_verify_diff.description;
      const OptionalToolkit = Toolkit.make(
        tool("ec_lesson_read"),
        tool("ec_lesson_search"),
        conditionalTool("ec_scratchpad"),
        tool("ec_ws_map"),
        tool("ec_ws_read"),
        tool("ec_ws_recent"),
        Tool.make("ec_ws_replace", {
          description: "ec_ws_replace",
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [
            McpInvocationContext.McpInvocationContext,
            ThreadManagementService.ThreadManagementService,
          ],
        }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
        tool("ec_ws_search"),
        tool("ec_ws_symbols"),
        tool("ec_diff", "Shows workspace git diff."),
        tool("ec_verify_diff", verifyDiffDescription),
        tool("ec_candidate_evidence").annotate(
          McpSchema.EnabledWhen,
          McpInvocationContext.hiddenFromOutsideClients,
        ),
        tool("ec_verify", "Runs scoped workspace verification."),
        tool("ec_thread_read"),
        tool("ec_thread_search", "Searches threads."),
        conditionalTool("ec_build_hint", "Checks workspace build hints."),
        conditionalTool("component_workbench", "Renders an inline HTML workbench."),
        tool("delegate_task", "Delegates a task."),
        tool("preview_open", "Opens a browser preview."),
        tool("schedule_task", "Schedules a task."),
        tool("outside_probe", "Zebracorn outside client probe.").annotate(
          McpSchema.EnabledWhen,
          McpInvocationContext.hiddenFromThreads,
        ),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({}));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            OptionalToolkit,
            McpToolAccess.toLayer(OptionalToolkit, {
              ec_lesson_read: reads,
              ec_lesson_search: reads,
              ec_scratchpad: reads,
              ec_ws_map: reads,
              ec_ws_read: reads,
              ec_ws_recent: reads,
              ec_ws_replace: McpToolAccess.actsAsCaller(() => Effect.succeed({})),
              ec_ws_search: reads,
              ec_ws_symbols: reads,
              ec_diff: reads,
              ec_verify_diff: reads,
              ec_candidate_evidence: reads,
              ec_verify: reads,
              ec_thread_read: reads,
              ec_thread_search: reads,
              ec_build_hint: reads,
              component_workbench: reads,
              delegate_task: reads,
              preview_open: reads,
              schedule_task: reads,
              outside_probe: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(threadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer outsideToken"
                  ? {
                      ...scopeFor("outsideToken"),
                      thread: undefined,
                      client: { sessionId: "outside", label: "Outside client", access: "auto" },
                    }
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, deferred: boolean) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(deferred ? { [MCP_TOOL_EXPOSURE_HEADER]: "deferred" } : {}),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpcText = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(Effect.flatMap((response) => response.text));
          const rpc = (method: string, params: object) =>
            rpcText(method, params).pipe(
              // tool_search answers over SSE, after its list_changed notification.
              Effect.map((text): unknown =>
                text
                  .split("\n")
                  .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                  .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                  .find((message) => message.id === 2),
              ),
            );
          return {
            searchText: (query: string) =>
              rpcText("tools/call", { name: "tool_search", arguments: { query } }),
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                  .map((listed) => listed.name)
                  .sort(),
              ),
            ),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map((body) => (body as { result: { structuredContent?: unknown } }).result),
              ),
          };
        });

      const deferring = yield* session("deferringToken", true);
      const other = yield* session("otherToken", false);
      const orchestratorCore = [
        "delegate_task",
        "ec_diff",
        "ec_scratchpad",
        "ec_verify",
        "ec_verify_diff",
        "ec_ws_read",
        "ec_ws_replace",
        "ec_ws_search",
      ].sort();
      const rootSearchable = [
        "ec_build_hint",
        "ec_candidate_evidence",
        "ec_lesson_read",
        "ec_lesson_search",
      ];
      // Resolved root sessions list tool_search with or without the deferred header.
      const directDeferred = [...orchestratorCore, "tool_search"].sort();
      const plannerCore = [
        "delegate_task",
        "ec_build_hint",
        ...inspectorTools.filter((name) => name !== "ec_ws_recent"),
      ].sort();
      const plannerDeferred = [...plannerCore, "tool_search"].sort();
      const reviewerCore = [
        ...inspectorTools.filter(
          (name) => name !== "ec_scratchpad" && name !== "ec_ws_map" && name !== "ec_ws_recent",
        ),
        "ec_build_hint",
        "ec_diff",
        "ec_verify",
        "ec_verify_diff",
        "ec_candidate_evidence",
      ].sort();
      const reviewerDeferred = [
        ...reviewerCore.filter((name) => name !== "ec_candidate_evidence"),
        "tool_search",
      ].sort();
      const coderCore = [
        ...inspectorTools.filter((name) => name !== "ec_ws_map" && name !== "ec_ws_recent"),
        "ec_ws_replace",
        "ec_build_hint",
        "ec_diff",
        "ec_verify",
        "ec_verify_diff",
      ].sort();
      const coderDeferred = [
        ...coderCore.filter((name) => name !== "ec_build_hint"),
        "tool_search",
      ].sort();
      const fullEager = [
        ...inspectorTools,
        "component_workbench",
        "delegate_task",
        "ec_build_hint",
        "ec_diff",
        "ec_thread_read",
        "ec_thread_search",
        "ec_verify",
        "ec_verify_diff",
        "outside_probe",
        "preview_open",
        "schedule_task",
      ].sort();
      expect(yield* other.listed, "fresh eager root lists tool_search").toEqual(directDeferred);
      expect(yield* deferring.listed).toEqual(directDeferred);
      // Unlisted tools stay callable.
      expect((yield* deferring.call("schedule_task", {})).structuredContent).toEqual({});
      for (const root of [deferring, other]) {
        for (const name of ["ec_ws_read", "ec_ws_search"]) {
          expect((yield* root.call(name, {})).structuredContent, `root ${name}`).toEqual({});
        }
        // Authorized for root: the idle fixture thread fails liveness, not capability.
        expect(yield* root.call("ec_ws_replace", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("parent_not_active") }],
        });
      }

      expect(
        (yield* deferring.call("tool_search", { query: "browser" })).structuredContent,
      ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
      expect(yield* deferring.listed).toEqual([...directDeferred, "preview_open"].sort());
      // Loads belong to the searching provider session only.
      expect(yield* other.listed).toEqual(directDeferred);

      // An EnabledWhen-hidden tool is neither found nor loaded, so no list_changed goes out.
      const hiddenSearch = yield* deferring.searchText("zebracorn outside_probe");
      expect(hiddenSearch).not.toContain("notifications/tools/list_changed");
      expect(hiddenSearch).not.toContain("outside_probe");
      expect(
        (yield* deferring.call("tool_search", { query: "zebracorn" })).structuredContent,
      ).toEqual({ tools: [] });
      expect(yield* deferring.listed).toEqual([...directDeferred, "preview_open"].sort());
      expect(yield* deferring.searchText("workbench")).toContain(
        "notifications/tools/list_changed",
      );
      expect(yield* deferring.listed).toEqual(
        [...directDeferred, "component_workbench", "preview_open"].sort(),
      );

      for (const deferred of [false, true]) {
        const inspector = yield* session("inspectorToken", deferred);
        const readsBeforeList = lineageReads.length;
        expect(yield* inspector.listed).toEqual(inspectorTools);
        expect(lineageReads.slice(readsBeforeList)).toEqual([
          ThreadId.make("thread-inspectorToken"),
          parentId,
        ]);
        expect((yield* inspector.call("ec_diff", {})).structuredContent).toEqual({});
        expect(yield* inspector.call("ec_ws_replace", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* inspector.call("ec_verify", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* inspector.call("schedule_task", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });

        const planner = yield* session(
          deferred ? "plannerToken" : "plannerHeaderlessToken",
          deferred,
        );
        expect(yield* planner.listed).toEqual(plannerDeferred);
        expect((yield* planner.call("ec_thread_read", {})).structuredContent).toEqual({});
        expect((yield* planner.call("ec_thread_search", {})).structuredContent).toEqual({});
        expect((yield* planner.call("ec_diff", {})).structuredContent).toEqual({});
        expect(yield* planner.call("ec_verify", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* planner.call("ec_ws_replace", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        if (deferred) {
          yield* planner.call("tool_search", { query: "workbench" });
          expect(yield* planner.listed).toEqual([...plannerDeferred, "component_workbench"].sort());
          yield* planner.call("tool_search", { query: "ec_diff" });
          expect(yield* planner.listed).toEqual(
            [...plannerDeferred, "component_workbench", "ec_diff"].sort(),
          );
          yield* planner.call("tool_search", {
            query: "eccode.preview_open mcp__eccode__ec_verify",
          });
          expect(yield* planner.listed).toEqual(
            [...plannerDeferred, "component_workbench", "ec_diff"].sort(),
          );
        }

        const reviewer = yield* session(
          deferred ? "reviewerToken" : "reviewerHeaderlessToken",
          deferred,
        );
        const reviewerListed = yield* reviewer.listed;
        expect(reviewerListed).toEqual(reviewerDeferred);
        expect((yield* reviewer.call("ec_verify", {})).structuredContent).toEqual({});
        expect(
          (yield* reviewer.call("ec_build_hint", { action: "check" })).structuredContent,
        ).toEqual({});
        expect((yield* reviewer.call("ec_thread_read", {})).structuredContent).toEqual({});
        expect(yield* reviewer.call("delegate_task", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* reviewer.call("ec_ws_replace", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* reviewer.call("schedule_task", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* reviewer.call("ec_scratchpad", { action: "read" })).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* reviewer.call("ec_scratchpad", { action: "append" })).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        expect(yield* reviewer.call("ec_thread_search", {})).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
        });
        for (const listedTool of reviewerListed) {
          if (listedTool === "tool_search") continue;
          expect(
            McpToolAccess.isToolListedForDelegatedRole("reviewer", listedTool),
            `reviewer listed ${listedTool}`,
          ).toBe(true);
          const args = listedTool === "ec_checklist" ? { action: "read" } : {};
          expect(
            (yield* reviewer.call(listedTool, args)).structuredContent,
            `reviewer tools/call ${listedTool}`,
          ).toEqual({});
        }
        if (deferred) {
          const search = yield* reviewer.call("tool_search", {
            query: "browser workbench ec_thread_search",
          });
          expect(search.structuredContent).toEqual({
            tools: [
              { name: "component_workbench", description: "Renders an inline HTML workbench." },
            ],
          });
          expect(yield* reviewer.listed).toEqual(
            [...reviewerDeferred, "component_workbench"].sort(),
          );
          expect(yield* reviewer.call("preview_open", {})).toMatchObject({
            isError: true,
            content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
          });
          expect(
            (yield* reviewer.call("component_workbench", { kind: "html" })).structuredContent,
          ).toEqual({});
          expect(yield* reviewer.call("component_workbench", {})).toMatchObject({
            isError: true,
            content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
          });
          expect(yield* reviewer.call("component_workbench", { kind: "component" })).toMatchObject({
            isError: true,
            content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
          });
        }

        const coder = yield* session(deferred ? "coderToken" : "coderHeaderlessToken", deferred);
        expect(yield* coder.listed).toEqual(coderDeferred);
        expect((yield* coder.call("ec_thread_read", {})).structuredContent).toEqual({});
        expect((yield* coder.call("ec_thread_search", {})).structuredContent).toEqual({});
        expect((yield* coder.call("schedule_task", {})).structuredContent).toEqual({});
        if (deferred) {
          const verification = yield* coder.call("tool_search", { query: "typecheck" });
          expect(verification.structuredContent).toEqual({
            tools: [{ name: "ec_verify_diff", description: verifyDiffDescription }],
          });
          yield* coder.call("tool_search", { query: "browser workbench recent" });
          expect(yield* coder.listed).toEqual(
            [...coderDeferred, "component_workbench", "ec_ws_recent", "preview_open"].sort(),
          );
        }

        const outside = yield* session("outsideToken", deferred);
        expect(yield* outside.listed).toEqual(fullEager);
      }

      const restrictedTools = new Set(["ec_verify", "ec_verify_diff", "ec_scratchpad"]);
      const discoveryQuery = "ec_diff ec_verify ec_verify_diff ec_scratchpad ec_ws_read";
      const nestedCatalogs = [];
      for (const token of ["performanceUnderReviewerToken", "reviewerUnderPerformanceToken"]) {
        const eager = yield* session(token, false);
        const deferred = yield* session(token, true);
        const initial = yield* deferred.listed;
        const searched = yield* deferred.call("tool_search", { query: discoveryQuery });
        const afterSearch = yield* deferred.listed;
        const { tools: searchResults } = searched.structuredContent as {
          tools: ReadonlyArray<{ name: string }>;
        };
        nestedCatalogs.push({
          token,
          missingSchemas: searchResults
            .map(({ name }) => name)
            .filter((name) => !afterSearch.includes(name)),
          eager: (yield* eager.listed).filter((name) => restrictedTools.has(name)),
          initial: initial.filter((name) => restrictedTools.has(name)),
          searched: searched.structuredContent,
          afterSearch: afterSearch.filter((name) => restrictedTools.has(name)),
        });
      }
      expect(nestedCatalogs).toEqual(
        ["performanceUnderReviewerToken", "reviewerUnderPerformanceToken"].map((token) => ({
          token,
          missingSchemas: [],
          eager: [],
          initial: [],
          searched: { tools: [{ name: "ec_ws_read", description: "ec_ws_read" }] },
          afterSearch: [],
        })),
      );
      for (const deferred of [false, true]) {
        const performance = yield* session("performanceToken", deferred);
        expect(yield* performance.listed).toEqual(inspectorTools);
        if (deferred) {
          const search = yield* performance.call("tool_search", {
            query: "ec_scratchpad ec_verify ec_verify_diff",
          });
          expect(search.structuredContent).toEqual({
            tools: [{ name: "ec_scratchpad", description: "ec_scratchpad" }],
          });
        }
      }

      // AcpMcpStdioBridge relays the reviewer deferred tools/list (including tool_search, ec_verify & ec_build_hint)
      // and authorizes tools/call identically to direct HTTP.
      const bridgeMessages = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "acp-reviewer-probe", version: "1.0.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "ec_verify", arguments: {} },
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "ec_build_hint", arguments: { action: "check" } },
        },
      ];
      const bridgeOutput: string[] = [];
      const bridgeInput = {
        async *[Symbol.asyncIterator]() {
          for (const msg of bridgeMessages) {
            yield `${JSON.stringify(msg)}\n`;
          }
        },
      } as unknown as NodeJS.ReadableStream;
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      yield* runAcpMcpStdioBridge({
        endpoint: `http://127.0.0.1:${address.port}/mcp`,
        authorization: "Bearer reviewerBridgeToken",
        input: bridgeInput,
        output: { write: (chunk) => bridgeOutput.push(chunk) },
      });
      const parsedBridge = bridgeOutput
        .join("")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { id?: number; result?: unknown });
      const bridgeListResult = parsedBridge.find((entry) => entry.id === 2)?.result as {
        tools: ReadonlyArray<{ name: string }>;
      };
      expect(bridgeListResult.tools.map((entry) => entry.name).sort()).toEqual(reviewerDeferred);
      expect(parsedBridge.find((entry) => entry.id === 3)?.result).toMatchObject({
        structuredContent: {},
      });
      expect(parsedBridge.find((entry) => entry.id === 4)?.result).toMatchObject({
        structuredContent: {},
      });

      // Moved root tools stay callable unlisted, and a search lists them in that session only.
      for (const deferred of [false, true]) {
        const root = yield* session(deferred ? "deferringToken" : "otherToken", deferred);
        for (const name of rootSearchable) {
          const args = name === "ec_build_hint" ? { action: "check" } : {};
          expect((yield* root.call(name, args)).structuredContent, name).toEqual({});
        }
      }
      const eagerRoot = yield* session("otherToken", false);
      const rootSearch = yield* eagerRoot.call("tool_search", {
        query: rootSearchable.join(" "),
      });
      expect(
        (rootSearch.structuredContent as { tools: ReadonlyArray<{ name: string }> }).tools
          .map(({ name }) => name)
          .sort(),
      ).toEqual(rootSearchable);
      expect(yield* eagerRoot.listed).toEqual([...directDeferred, ...rootSearchable].sort());
      expect(yield* (yield* session("otherToken", true)).listed).toEqual(
        [...directDeferred, ...rootSearchable].sort(),
      );
      expect(yield* deferring.listed).toEqual(
        [...directDeferred, "component_workbench", "preview_open"].sort(),
      );

      const deferredWorkspaceTools = ["ec_build_hint", "ec_ws_symbols"];
      const qualifiedSearch = yield* deferring.call("tool_search", {
        query: "mcp__eccode__ec_build_hint eccode.ec_ws_symbols",
      });
      expect(
        (qualifiedSearch.structuredContent as { tools: ReadonlyArray<{ name: string }> }).tools
          .map(({ name }) => name)
          .sort(),
      ).toEqual(deferredWorkspaceTools);
      expect(yield* deferring.listed).toEqual(
        [
          ...directDeferred,
          "component_workbench",
          "preview_open",
          ...deferredWorkspaceTools,
        ].sort(),
      );
      expect(yield* eagerRoot.listed).not.toContain("ec_ws_symbols");
      expect(
        (yield* deferring.call("ec_build_hint", { action: "check" })).structuredContent,
      ).toEqual({});
      expect((yield* deferring.call("ec_ws_symbols", {})).structuredContent).toEqual({});

      for (const deferred of [false, true]) {
        const activeRoot = yield* session("activeRootToken", deferred);
        expect(yield* activeRoot.listed).toContain("ec_ws_replace");
        expect((yield* activeRoot.call("ec_ws_replace", {})).structuredContent).toEqual({});
      }

      // A delegated child without a typed role keeps the eager root core and no tool_search.
      const plainChild = yield* session("plainChildToken", false);
      expect(yield* plainChild.listed).toEqual(orchestratorCore);
      yield* plainChild.call("tool_search", { query: rootSearchable.join(" ") });
      expect(yield* plainChild.listed).toEqual(orchestratorCore);

      const unresolved = yield* session("unknownRoleToken", false);
      expect(yield* unresolved.listed).toEqual(
        inspectorTools.filter((tool) => tool !== "ec_scratchpad"),
      );
      const unresolvedSearch = yield* unresolved.call("tool_search", { query: discoveryQuery });
      expect(unresolvedSearch.structuredContent).toEqual({
        tools: [{ name: "ec_ws_read", description: "ec_ws_read" }],
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("restores headerless tool_search discovery across HTTP and stdio bridge sessions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (
        token: string,
        providerSessionId: string | null = token,
      ): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: (providerSessionId ?? undefined) as string,
          providerInstanceId: ProviderInstanceId.make("copilot"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const scopes = new Map<string, McpInvocationContext.McpThreadInvocationScope>([
        ["rootToken", scopeFor("rootToken")],
        ["inspectorToken", scopeFor("inspectorToken")],
        ["performanceToken", scopeFor("performanceToken")],
        ["designerToken", scopeFor("designerToken")],
        ["plainChildToken", scopeFor("plainChildToken")],
        ["unknownRoleToken", scopeFor("unknownRoleToken")],
        ["plannerHeaderless", scopeFor("plannerHeaderless")],
        ["plannerDeferred", scopeFor("plannerDeferred")],
        ["plannerPeer", scopeFor("plannerPeer")],
        ["plannerNoSession", scopeFor("plannerNoSession", null)],
        ["plannerBridge", scopeFor("plannerBridge")],
        ["reviewerHeaderless", scopeFor("reviewerHeaderless")],
        ["reviewerDeferred", scopeFor("reviewerDeferred")],
        ["reviewerPeer", scopeFor("reviewerPeer")],
        ["reviewerNoSession", scopeFor("reviewerNoSession", null)],
        ["reviewerBridge", scopeFor("reviewerBridge")],
        ["coderHeaderless", scopeFor("coderHeaderless")],
        ["coderDeferred", scopeFor("coderDeferred")],
        ["coderPeer", scopeFor("coderPeer")],
        ["coderNoSession", scopeFor("coderNoSession", null)],
        ["coderBridge", scopeFor("coderBridge")],
        ["coderUnderPlanner", scopeFor("coderUnderPlanner")],
        ["plannerUnderReviewer", scopeFor("plannerUnderReviewer")],
        ["performanceUnderReviewer", scopeFor("performanceUnderReviewer")],
        ["reviewerUnderPerformance", scopeFor("reviewerUnderPerformance")],
      ]);
      const parentId = ThreadId.make("thread-parent");
      const survey = "Survey the workspace.";
      const plannerPrompt = taskPrompt({ role: "planner", task: survey });
      const reviewerPrompt = taskPrompt({ role: "review", task: survey });
      const coderPrompt = taskPrompt({ role: "implementation", task: survey });
      const performancePrompt = taskPrompt({
        role: "implementation",
        title: "Performance Inspector",
        task: survey,
      });
      const delegatedTask = (token: string, prompt: string, parent = parentId) => ({
        child: ThreadId.make(`thread-${token}`),
        parent,
        prompt,
      });
      const delegatedTasks = [
        delegatedTask("inspectorToken", taskPrompt({ role: "inspector", task: survey })),
        delegatedTask("performanceToken", performancePrompt),
        delegatedTask("designerToken", taskPrompt({ role: "design", task: survey })),
        delegatedTask("plainChildToken", taskPrompt({ task: survey })),
        delegatedTask("plannerHeaderless", plannerPrompt),
        delegatedTask("plannerDeferred", plannerPrompt),
        delegatedTask("plannerPeer", plannerPrompt),
        delegatedTask("plannerNoSession", plannerPrompt),
        delegatedTask("plannerBridge", plannerPrompt),
        delegatedTask("reviewerHeaderless", reviewerPrompt),
        delegatedTask("reviewerDeferred", reviewerPrompt),
        delegatedTask("reviewerPeer", reviewerPrompt),
        delegatedTask("reviewerNoSession", reviewerPrompt),
        delegatedTask("reviewerBridge", reviewerPrompt),
        delegatedTask("coderHeaderless", coderPrompt),
        delegatedTask("coderDeferred", coderPrompt),
        delegatedTask("coderPeer", coderPrompt),
        delegatedTask("coderNoSession", coderPrompt),
        delegatedTask("coderBridge", coderPrompt),
        delegatedTask("coderUnderPlanner", coderPrompt, ThreadId.make("thread-plannerHeaderless")),
        delegatedTask(
          "plannerUnderReviewer",
          plannerPrompt,
          ThreadId.make("thread-reviewerHeaderless"),
        ),
        delegatedTask(
          "performanceUnderReviewer",
          performancePrompt,
          ThreadId.make("thread-reviewerHeaderless"),
        ),
        delegatedTask(
          "reviewerUnderPerformance",
          reviewerPrompt,
          ThreadId.make("thread-performanceToken"),
        ),
      ];
      const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
        getThreadRecords: (id, _fields, filter) =>
          Effect.sync(() => {
            const shell = McpToolAccessTestkit.liveThreadShell(id);
            const parent =
              delegatedTasks.find(({ child }) => child === id)?.parent ??
              (id === "thread-unknownRoleToken" ? parentId : undefined);
            const projection = McpToolAccessTestkit.idleThreadProjection(
              parent === undefined
                ? shell
                : {
                    ...shell,
                    lineage: {
                      rootThreadId: parentId,
                      parentThreadId: parent,
                      relationshipToParent: "subagent",
                    },
                  },
            );
            return {
              ...projection,
              subagents: delegatedTasks.flatMap(({ child, parent, prompt }) =>
                id === parent && filter?.subagentChildThreadIds?.includes(child)
                  ? [{ childThreadId: child, prompt } as OrchestrationV2Subagent]
                  : [],
              ),
            };
          }),
      });
      const inspectorTools = [
        "ec_lesson_read",
        "ec_lesson_search",
        "ec_scratchpad",
        "ec_ws_map",
        "ec_ws_read",
        "ec_ws_recent",
        "ec_ws_search",
        "ec_ws_symbols",
      ];
      const tool = <Name extends string>(name: Name, description = name as string) =>
        Tool.make(name, {
          description,
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const conditionalTool = <Name extends string>(name: Name, description = name as string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({
            action: Schema.optionalKey(Schema.String),
            kind: Schema.optionalKey(Schema.String),
            path: Schema.optionalKey(Schema.String),
          }),
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const DiscoveryToolkit = Toolkit.make(
        tool("ec_lesson_read"),
        tool("ec_lesson_search"),
        conditionalTool("ec_scratchpad"),
        tool("ec_ws_map"),
        tool("ec_ws_read"),
        tool("ec_ws_recent", "Lists recently modified workspace files."),
        Tool.make("ec_ws_replace", {
          description: "ec_ws_replace",
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [
            McpInvocationContext.McpInvocationContext,
            ThreadManagementService.ThreadManagementService,
          ],
        }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
        tool("ec_ws_search"),
        tool("ec_ws_symbols"),
        tool("ec_diff", "Shows workspace git diff."),
        tool("ec_verify_diff", "Verifies git diff."),
        tool("ec_candidate_evidence").annotate(
          McpSchema.EnabledWhen,
          McpInvocationContext.hiddenFromOutsideClients,
        ),
        tool("ec_verify", "Runs scoped workspace verification."),
        tool("ec_thread_read"),
        tool("ec_thread_search", "Searches threads."),
        conditionalTool("ec_build_hint", "Checks workspace build hints."),
        conditionalTool("component_workbench", "Renders an inline HTML workbench."),
        tool("delegate_task", "Delegates a task."),
        tool("preview_open", "Opens a browser preview."),
        tool("schedule_task", "Schedules a task."),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({}));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            DiscoveryToolkit,
            McpToolAccess.toLayer(DiscoveryToolkit, {
              ec_lesson_read: reads,
              ec_lesson_search: reads,
              ec_scratchpad: reads,
              ec_ws_map: reads,
              ec_ws_read: reads,
              ec_ws_recent: reads,
              ec_ws_replace: McpToolAccess.actsAsCaller(() => Effect.succeed({})),
              ec_ws_search: reads,
              ec_ws_symbols: reads,
              ec_diff: reads,
              ec_verify_diff: reads,
              ec_candidate_evidence: reads,
              ec_verify: reads,
              ec_thread_read: reads,
              ec_thread_search: reads,
              ec_build_hint: reads,
              component_workbench: reads,
              delegate_task: reads,
              preview_open: reads,
              schedule_task: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(threadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer outsideToken"
                  ? {
                      ...scopeFor("outsideToken"),
                      thread: undefined,
                      client: { sessionId: "outside", label: "Outside client", access: "auto" },
                    }
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, deferred: boolean) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(deferred ? { [MCP_TOOL_EXPOSURE_HEADER]: "deferred" } : {}),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpcText = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(Effect.flatMap((response) => response.text));
          const rpc = (method: string, params: object) =>
            rpcText(method, params).pipe(
              Effect.map((text): unknown =>
                text
                  .split("\n")
                  .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                  .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                  .find((message) => message.id === 2),
              ),
            );
          return {
            searchText: (query: string) =>
              rpcText("tools/call", { name: "tool_search", arguments: { query } }),
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                  .map((listed) => listed.name)
                  .sort(),
              ),
            ),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map((body) => (body as { result: { structuredContent?: unknown } }).result),
              ),
          };
        });

      const orchestratorCore = [
        "delegate_task",
        "ec_diff",
        "ec_scratchpad",
        "ec_verify",
        "ec_verify_diff",
        "ec_ws_read",
        "ec_ws_replace",
        "ec_ws_search",
      ].sort();
      const plannerCore = [
        "delegate_task",
        "ec_build_hint",
        ...inspectorTools.filter((name) => name !== "ec_ws_recent"),
      ].sort();
      const plannerDeferred = [...plannerCore, "tool_search"].sort();
      const reviewerCore = [
        ...inspectorTools.filter(
          (name) => name !== "ec_scratchpad" && name !== "ec_ws_map" && name !== "ec_ws_recent",
        ),
        "ec_build_hint",
        "ec_diff",
        "ec_verify",
        "ec_verify_diff",
        "ec_candidate_evidence",
      ].sort();
      const reviewerDeferred = [
        ...reviewerCore.filter((name) => name !== "ec_candidate_evidence"),
        "tool_search",
      ].sort();
      const coderCore = [
        ...inspectorTools.filter((name) => name !== "ec_ws_map" && name !== "ec_ws_recent"),
        "ec_ws_replace",
        "ec_build_hint",
        "ec_diff",
        "ec_verify",
        "ec_verify_diff",
      ].sort();
      const coderDeferred = [
        ...coderCore.filter((name) => name !== "ec_build_hint"),
        "tool_search",
      ].sort();

      // Headerless and deferred HTTP sessions for Planner, Reviewer, and Coder:
      // initial list has tool_search -> search ec_ws_recent emits list_changed -> re-list -> call
      // -> distinct providerSessionId stays isolated -> same providerSessionId reuses loaded tools.
      for (const roleCase of [
        {
          role: "planner",
          headerlessToken: "plannerHeaderless",
          deferredToken: "plannerDeferred",
          peerToken: "plannerPeer",
          noSessionToken: "plannerNoSession",
          expectedCore: plannerCore,
          expectedDeferred: plannerDeferred,
          allowedUnlisted: { name: "ec_diff", args: {} },
          deniedQuery: "eccode.preview_open mcp__eccode__ec_verify",
          deniedCalls: [
            { name: "ec_verify", args: {} },
            { name: "ec_ws_replace", args: {} },
          ],
        },
        {
          role: "reviewer",
          headerlessToken: "reviewerHeaderless",
          deferredToken: "reviewerDeferred",
          peerToken: "reviewerPeer",
          noSessionToken: "reviewerNoSession",
          expectedCore: reviewerCore,
          expectedDeferred: reviewerDeferred,
          allowedUnlisted: { name: "ec_candidate_evidence", args: {} },
          deniedQuery: "preview_open ec_scratchpad ec_thread_search delegate_task",
          deniedCalls: [
            { name: "ec_scratchpad", args: { action: "read" } },
            { name: "ec_thread_search", args: {} },
            { name: "ec_ws_replace", args: {} },
            { name: "delegate_task", args: {} },
          ],
        },
        {
          role: "coder",
          headerlessToken: "coderHeaderless",
          deferredToken: "coderDeferred",
          peerToken: "coderPeer",
          noSessionToken: "coderNoSession",
          expectedCore: coderCore,
          expectedDeferred: coderDeferred,
          allowedUnlisted: { name: "ec_build_hint", args: { action: "check" } },
          deniedQuery: undefined,
          deniedCalls: [] as ReadonlyArray<{ readonly name: string; readonly args: object }>,
        },
      ]) {
        for (const deferred of [false, true]) {
          const token = deferred ? roleCase.deferredToken : roleCase.headerlessToken;
          const client = yield* session(token, deferred);
          const peer = yield* session(roleCase.peerToken, deferred);
          expect(yield* client.listed, `${roleCase.role} initial deferred=${deferred}`).toEqual(
            roleCase.expectedDeferred,
          );
          expect(
            (yield* client.call(roleCase.allowedUnlisted.name, roleCase.allowedUnlisted.args))
              .structuredContent,
            `${roleCase.role} unlisted direct call`,
          ).toEqual({});
          for (const denied of roleCase.deniedCalls) {
            expect(
              yield* client.call(denied.name, denied.args),
              `${roleCase.role} direct denial ${denied.name}`,
            ).toMatchObject({
              isError: true,
              content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
            });
          }
          const searchSse = yield* client.searchText("ec_ws_recent");
          expect(searchSse, `${roleCase.role} list_changed`).toContain(
            "notifications/tools/list_changed",
          );
          expect(searchSse, `${roleCase.role} search result`).toContain("ec_ws_recent");
          const expectedLoaded = [...roleCase.expectedDeferred, "ec_ws_recent"].sort();
          expect(yield* client.listed, `${roleCase.role} re-list`).toEqual(expectedLoaded);
          expect(
            (yield* client.call("ec_ws_recent", {})).structuredContent,
            `${roleCase.role} call ec_ws_recent`,
          ).toEqual({});
          expect(yield* peer.listed, `${roleCase.role} peer isolation`).toEqual(
            roleCase.expectedDeferred,
          );
          expect(
            yield* (yield* session(token, !deferred)).listed,
            `${roleCase.role} shared providerSessionId reuse`,
          ).toEqual(expectedLoaded);
          if (roleCase.deniedQuery !== undefined) {
            const deniedSearch = yield* client.searchText(roleCase.deniedQuery);
            expect(deniedSearch, `${roleCase.role} denied search no list_changed`).not.toContain(
              "notifications/tools/list_changed",
            );
            expect(yield* client.listed, `${roleCase.role} unchanged after denied search`).toEqual(
              expectedLoaded,
            );
          }
        }
        // Missing providerSessionId falls back to eager role core without tool_search.
        expect(
          yield* (yield* session(roleCase.noSessionToken, false)).listed,
          `${roleCase.role} missing providerSessionId`,
        ).toEqual(roleCase.expectedCore);
      }

      // Headerless nested lineages intersect all ancestors in list, search, and calls.
      const coderUnderPlanner = yield* session("coderUnderPlanner", false);
      expect(yield* coderUnderPlanner.listed).toEqual(plannerDeferred);
      expect(yield* coderUnderPlanner.searchText("ec_ws_recent")).toContain(
        "notifications/tools/list_changed",
      );
      expect(yield* coderUnderPlanner.listed).toEqual([...plannerDeferred, "ec_ws_recent"].sort());
      expect((yield* coderUnderPlanner.call("ec_ws_recent", {})).structuredContent).toEqual({});
      expect(yield* coderUnderPlanner.searchText("ec_verify ec_ws_replace")).not.toContain(
        "notifications/tools/list_changed",
      );
      expect(yield* coderUnderPlanner.call("ec_verify", {})).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
      });
      expect(yield* coderUnderPlanner.call("ec_ws_replace", {})).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
      });

      const plannerUnderReviewer = yield* session("plannerUnderReviewer", false);
      const plannerReviewerIntersection = plannerDeferred.filter((name) =>
        reviewerDeferred.includes(name),
      );
      expect(yield* plannerUnderReviewer.listed).toEqual(plannerReviewerIntersection);
      expect(yield* plannerUnderReviewer.searchText("ec_ws_recent")).toContain(
        "notifications/tools/list_changed",
      );
      expect(yield* plannerUnderReviewer.listed).toEqual(
        [...plannerReviewerIntersection, "ec_ws_recent"].sort(),
      );
      expect((yield* plannerUnderReviewer.call("ec_ws_recent", {})).structuredContent).toEqual({});
      expect(
        yield* plannerUnderReviewer.searchText("delegate_task ec_scratchpad ec_verify"),
      ).not.toContain("notifications/tools/list_changed");

      for (const token of ["performanceUnderReviewer", "reviewerUnderPerformance"]) {
        expect(yield* (yield* session(token, false)).listed).not.toContain("tool_search");
        expect(yield* (yield* session(token, true)).listed).not.toContain("tool_search");
      }

      // Inspector, restricted specialist, Designer, untyped child, unresolved lineage, outside client, and root stay intact.
      expect(yield* (yield* session("inspectorToken", false)).listed).toEqual(inspectorTools);
      expect(yield* (yield* session("performanceToken", false)).listed).toEqual(inspectorTools);
      const designerListed = yield* (yield* session("designerToken", false)).listed;
      expect(designerListed).not.toContain("tool_search");
      expect(designerListed).toContain("preview_open");
      const plainChild = yield* session("plainChildToken", false);
      expect(yield* plainChild.listed).toEqual(orchestratorCore);
      yield* plainChild.call("tool_search", { query: "ec_ws_recent" });
      expect(yield* plainChild.listed).toEqual(orchestratorCore);
      expect(yield* (yield* session("unknownRoleToken", false)).listed).toEqual(
        inspectorTools.filter((name) => name !== "ec_scratchpad"),
      );
      expect(yield* (yield* session("outsideToken", false)).listed).not.toContain("tool_search");
      expect(yield* (yield* session("rootToken", false)).listed).toEqual(
        [...orchestratorCore, "tool_search"].sort(),
      );

      // AcpMcpStdioBridge omits the deferred header; exercise real TCP stdio-bridge traffic
      // (list -> search ec_ws_recent -> list_changed -> re-list -> call -> denial + isolation).
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      const runBridge = (
        token: string,
        steps: ReadonlyArray<{
          readonly id: number;
          readonly method: string;
          readonly params: object;
        }>,
      ) =>
        Effect.gen(function* () {
          const bridgeOutput: string[] = [];
          const waiters = new Map<number, () => void>();
          const waitFor = (id: number) =>
            new Promise<void>((resolve) => {
              waiters.set(id, resolve);
            });
          const bridgeInput = {
            async *[Symbol.asyncIterator]() {
              const initDone = waitFor(1);
              yield `${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                  clientInfo: { name: `acp-${token}-probe`, version: "1.0.0" },
                },
              })}\n`;
              await initDone;
              yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`;
              for (const step of steps) {
                const done = waitFor(step.id);
                yield `${JSON.stringify({ jsonrpc: "2.0", ...step })}\n`;
                await done;
              }
            },
          } as unknown as NodeJS.ReadableStream;
          yield* runAcpMcpStdioBridge({
            endpoint: `http://127.0.0.1:${address.port}/mcp`,
            authorization: `Bearer ${token}`,
            input: bridgeInput,
            output: {
              write: (chunk) => {
                bridgeOutput.push(chunk);
                for (const line of chunk.split("\n")) {
                  if (line.trim().length === 0) continue;
                  const parsed = JSON.parse(line) as { id?: number };
                  if (typeof parsed.id === "number") {
                    waiters.get(parsed.id)?.();
                    waiters.delete(parsed.id);
                  }
                }
              },
            },
          });
          return bridgeOutput
            .join("")
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => JSON.parse(line) as { id?: number; method?: string; result?: unknown });
        });

      for (const { token, expectedInitial, deniedTool, extraCalls } of [
        {
          token: "plannerBridge",
          expectedInitial: plannerDeferred,
          deniedTool: "ec_verify",
          extraCalls: [] as ReadonlyArray<{ readonly name: string; readonly args: object }>,
        },
        {
          token: "reviewerBridge",
          expectedInitial: reviewerDeferred,
          deniedTool: "ec_ws_replace",
          extraCalls: [
            { name: "ec_verify", args: {} },
            { name: "ec_build_hint", args: { action: "check" } },
          ],
        },
        {
          token: "coderBridge",
          expectedInitial: coderDeferred,
          deniedTool: undefined,
          extraCalls: [{ name: "ec_build_hint", args: { action: "check" } }],
        },
      ]) {
        const parsedBridge = yield* runBridge(token, [
          { id: 2, method: "tools/list", params: {} },
          {
            id: 3,
            method: "tools/call",
            params: { name: "tool_search", arguments: { query: "ec_ws_recent" } },
          },
          { id: 4, method: "tools/list", params: {} },
          { id: 5, method: "tools/call", params: { name: "ec_ws_recent", arguments: {} } },
          ...(deniedTool === undefined
            ? []
            : [{ id: 6, method: "tools/call", params: { name: deniedTool, arguments: {} } }]),
          ...extraCalls.map((entry, index) => ({
            id: 7 + index,
            method: "tools/call",
            params: { name: entry.name, arguments: entry.args },
          })),
        ]);
        const initialList = parsedBridge.find((entry) => entry.id === 2)?.result as {
          tools: ReadonlyArray<{ name: string }>;
        };
        expect(initialList.tools.map((entry) => entry.name).sort(), `${token} initial`).toEqual(
          expectedInitial,
        );
        expect(
          parsedBridge.find((entry) => entry.id === 3)?.result,
          `${token} search`,
        ).toMatchObject({
          structuredContent: {
            tools: [
              { name: "ec_ws_recent", description: "Lists recently modified workspace files." },
            ],
          },
        });
        expect(
          parsedBridge.some((entry) => entry.method === "notifications/tools/list_changed"),
          `${token} list_changed`,
        ).toBe(true);
        const refreshedList = parsedBridge.find((entry) => entry.id === 4)?.result as {
          tools: ReadonlyArray<{ name: string }>;
        };
        expect(refreshedList.tools.map((entry) => entry.name).sort(), `${token} refreshed`).toEqual(
          [...expectedInitial, "ec_ws_recent"].sort(),
        );
        expect(
          parsedBridge.find((entry) => entry.id === 5)?.result,
          `${token} recent`,
        ).toMatchObject({ structuredContent: {} });
        if (deniedTool !== undefined) {
          expect(
            parsedBridge.find((entry) => entry.id === 6)?.result,
            `${token} denied ${deniedTool}`,
          ).toMatchObject({
            isError: true,
            content: [{ type: "text", text: expect.stringContaining("capability_denied") }],
          });
        }
        for (const [index, entry] of extraCalls.entries()) {
          expect(
            parsedBridge.find((item) => item.id === 7 + index)?.result,
            `${token} extra ${entry.name}`,
          ).toMatchObject({ structuredContent: {} });
        }
      }
      expect(yield* (yield* session("plannerPeer", false)).listed).toEqual(plannerDeferred);
      expect(yield* (yield* session("reviewerPeer", false)).listed).toEqual(reviewerDeferred);
      expect(yield* (yield* session("coderPeer", false)).listed).toEqual(coderDeferred);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const makeWorkspaceProjectRecord = (id: ProjectId, workspaceRoot: string) => ({
  id,
  title: `Project ${id}`,
  workspaceRoot,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  faviconPath: null,
  autoPull: false,
  projectIcon: null,
  pinnedAt: null,
  archivedAt: null,
});

const makeWorkspaceSupportLayer = (input: {
  readonly projects: Readonly<Record<string, string>>;
  readonly threadProjects: Readonly<Record<string, ProjectId>>;
  readonly threadWorktrees?: Readonly<Record<string, string>>;
  readonly parentOf?: (id: ThreadId) => ThreadId | undefined;
  readonly lessonTurnRecords?: (id: ThreadId) => {
    readonly runs: readonly OrchestrationV2Run[];
    readonly providerTurns: readonly OrchestrationV2ProviderTurn[];
  };
  readonly lessonRuns?: (id: ThreadId) => ReadonlyArray<{
    ordinal: number;
    workspacePreparation: { type: "root"; root?: string };
    lessonRootBinding?: { projectId: ProjectId; root: string };
  }>;
  readonly getProjectById?: ProjectService.ProjectService["Service"]["getById"];
}) => {
  const threadShell = (id: ThreadId) => {
    const parent = input.parentOf?.(id);
    return {
      ...McpToolAccessTestkit.liveThreadShell(id),
      ...(parent && {
        lineage: {
          relationshipToParent: "subagent" as const,
          rootThreadId: parent,
          parentThreadId: parent,
        },
      }),
      worktreePath: input.threadWorktrees?.[id] ?? null,
      projectId: input.threadProjects[id] ?? ProjectId.make("project-ws-default"),
    };
  };
  const layerWorkspaceEntries = Layer.mock(WorkspaceEntries.WorkspaceEntries)({
    searchContents: (searchInput) =>
      Effect.fail(
        new WorkspaceEntries.WorkspaceEntriesReadDirectoryError({
          cwd: searchInput.cwd,
          partialPath: "",
          parentPath: searchInput.cwd,
          cause: "No indexed search backend in test",
        }),
      ),
  });
  const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspacePaths.layer,
        layerWorkspaceEntries,
        Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void }),
        ServerConfig.layerTest(process.cwd(), { prefix: "ec-mcp-ws-test-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  return Layer.mergeAll(
    layerWorkspaceEntries,
    layerWorkspaceFileSystem,
    Layer.succeed(
      VcsProcess.VcsProcess,
      VcsProcess.VcsProcess.of({
        run: () =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(128),
            stdout: "",
            stderr: "fatal: not a git repository",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
      }),
    ),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(threadShell(id)),
      getThreadRecords: (id) =>
        Effect.succeed({
          ...McpToolAccessTestkit.idleThreadProjection(threadShell(id)),
          ...input.lessonTurnRecords?.(id),
        }),
      getProjectThreadRecords: ({ threadId }) =>
        Effect.succeed({
          thread: null,
          runs: input.lessonRuns?.(threadId) ?? [],
          messages: [],
          turnItems: [],
          providerSessions: [],
          providerThreads: [],
          providerTurns: [],
          checkpoints: [],
          pendingRequests: [],
          subagents: [],
          transfers: [],
        } as never),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById:
        input.getProjectById ??
        ((id) => {
          const workspaceRoot = input.projects[id];
          return workspaceRoot === undefined
            ? Effect.succeedNone
            : Effect.succeedSome(makeWorkspaceProjectRecord(id, workspaceRoot));
        }),
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

it.effect(
  "registers ec_ws_* as raw plain text over both MCP protocols without disturbing standard toolkits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceA = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-ws-a-" });
        const workspaceB = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-ws-b-" });
        const regexSource = [
          'const title = "hello \\"world\\"";',
          'const pattern = /"([^"\\\\]|\\\\.)*"/g;',
        ].join("\n");
        yield* fs.writeFileString(path.join(workspaceA, "regex.ts"), `${regexSource}\n`);
        yield* fs.writeFileString(path.join(workspaceA, "only-a.txt"), "caller A secret\n");
        yield* fs.writeFileString(path.join(workspaceB, "only-b.txt"), "caller B secret\n");

        const projectA = ProjectId.make("project-ws-a");
        const projectB = ProjectId.make("project-ws-b");
        const threadA = ThreadId.make("thread-ws-a");
        const threadB = ThreadId.make("thread-ws-b");
        const readOnlyThread = ThreadId.make("thread-ws-ro");

        const scopeA: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "ws-caller-a",
          thread: {
            threadId: threadA,
            providerSessionId: "ws-caller-a",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const scopeB: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "ws-caller-b",
          thread: {
            threadId: threadB,
            providerSessionId: "ws-caller-b",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const readOnlyScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "ws-caller-ro",
          thread: {
            threadId: readOnlyThread,
            providerSessionId: "ws-caller-ro",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: { sessionId: "ro-session", label: "Read-only client", access: "read-only" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const outsideScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:outside-ro",
          thread: undefined,
          client: { sessionId: "outside-ro", label: "Outside client", access: "read-only" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const providerScopes = new Map<string, McpInvocationContext.McpThreadInvocationScope>([
          ["tokenA", scopeA],
          ["tokenB", scopeB],
          ["tokenReadOnly", readOnlyScope],
        ]);
        const outsideToken = "outside-payload.outside-sig";

        const ControlToolkit = Toolkit.make(
          Tool.make("control_probe", {
            description: "Standard JSON control tool.",
            success: Schema.Struct({ ok: Schema.Boolean, note: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
        );

        const analyticsQueue = yield* Queue.unbounded<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }>();
        const traced = recordSpans();

        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerWorkspaceToolkit,
            McpHttpServer.toolkitRegistration(
              ControlToolkit,
              McpToolAccess.toLayer(ControlToolkit, {
                control_probe: McpToolAccess.reads(() =>
                  Effect.succeed({ ok: true, note: "line1\nline2" }),
                ),
              }),
            ),
          ),
        ).pipe(
          Layer.provide(
            makeWorkspaceSupportLayer({
              projects: { [projectA]: workspaceA, [projectB]: workspaceB },
              threadProjects: {
                [threadA]: projectA,
                [threadB]: projectB,
                [readOnlyThread]: projectA,
              },
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(AnalyticsService.AnalyticsService)({
              record: (event, properties) =>
                Queue.offer(analyticsQueue, { event, properties }).pipe(Effect.asVoid),
            }),
          ),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(providerScopes.get(token)),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === `Bearer ${outsideToken}`
                    ? outsideScope
                    : undefined,
                ),
            }),
          ),
        );

        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
          Effect.withTracer(traced.tracer),
        );
        const httpClient = yield* HttpClient.HttpClient;

        type JsonRpcEnvelope = {
          readonly error?: { readonly code: number; readonly message: string };
          readonly result?: {
            readonly tools?: ReadonlyArray<{
              readonly name: string;
              readonly description?: string;
              readonly inputSchema: unknown;
              readonly outputSchema?: unknown;
              readonly annotations?: Record<string, unknown>;
            }>;
            readonly isError?: boolean;
            readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
            readonly structuredContent?: unknown;
          };
        };

        const rpcFor = (protocolVersion: "2025-06-18" | "2026-07-28", token: string) =>
          Effect.gen(function* () {
            const baseHeaders = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            let sessionId: string | undefined;
            if (protocolVersion === "2025-06-18") {
              const init = yield* httpClient.post("/mcp", {
                headers: baseHeaders,
                body: HttpBody.text(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion,
                      capabilities: {},
                      clientInfo: { name: "ws-mcp-test", version: "1.0.0" },
                    },
                  }),
                  "application/json",
                ),
              });
              expect(init.status).toBe(200);
              sessionId = init.headers["mcp-session-id"];
            }
            let nextId = 2;
            return (method: string, params: Record<string, unknown>) =>
              Effect.gen(function* () {
                const id = nextId++;
                const response = yield* httpClient.post("/mcp", {
                  headers: {
                    ...baseHeaders,
                    "mcp-protocol-version": protocolVersion,
                    ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
                    ...(protocolVersion === "2026-07-28"
                      ? {
                          "mcp-method": method,
                          ...(method === "tools/call" && typeof params.name === "string"
                            ? { "mcp-name": params.name }
                            : {}),
                        }
                      : {}),
                  },
                  body: HttpBody.text(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      method,
                      params:
                        protocolVersion === "2026-07-28"
                          ? {
                              ...params,
                              _meta: {
                                "io.modelcontextprotocol/protocolVersion": protocolVersion,
                                "io.modelcontextprotocol/clientCapabilities": {},
                                "io.modelcontextprotocol/clientInfo": {
                                  name: "ws-mcp-test",
                                  version: "1.0.0",
                                },
                              },
                            }
                          : params,
                    }),
                    "application/json",
                  ),
                });
                return {
                  status: response.status,
                  body: (yield* response.json) as JsonRpcEnvelope,
                };
              });
          });

        const expectedWsNames = Object.keys(WorkspaceToolkit.tools).sort();
        const expectedRegexOutput = [
          `regex.ts L1-2/2 (typescript, ${Buffer.byteLength(`${regexSource}\n`, "utf8")}B)`,
          '1| const title = "hello \\"world\\"";',
          '2| const pattern = /"([^"\\\\]|\\\\.)*"/g;',
        ].join("\n");

        for (const protocolVersion of ["2025-06-18", "2026-07-28"] as const) {
          const callA = yield* rpcFor(protocolVersion, "tokenA");

          // tools/list: all WorkspaceToolkit tools with exact advertised inputSchema, no outputSchema, intact annotations.
          const listedRes = yield* callA("tools/list", {});
          expect(listedRes.status).toBe(200);
          const listed = listedRes.body;
          expect(listed.error).toBeUndefined();
          const wsListed = (listed.result?.tools ?? []).filter((tool) =>
            Object.hasOwn(WorkspaceToolkit.tools, tool.name),
          );
          expect(wsListed.map((tool) => tool.name).sort()).toEqual(expectedWsNames);
          for (const descriptor of wsListed) {
            const sourceTool =
              WorkspaceToolkit.tools[descriptor.name as keyof typeof WorkspaceToolkit.tools];
            expect(JSON.stringify(descriptor.inputSchema)).toBe(
              JSON.stringify(advertisedJsonSchema(sourceTool)),
            );
            expect("outputSchema" in descriptor).toBe(false);
            expect(descriptor.annotations).toEqual({
              title: Context.getOrUndefined(sourceTool.annotations, Tool.Title),
              readOnlyHint: Context.get(sourceTool.annotations, Tool.Readonly),
              destructiveHint: Context.get(sourceTool.annotations, Tool.Destructive),
              idempotentHint: Context.get(sourceTool.annotations, Tool.Idempotent),
              openWorldHint: Context.get(sourceTool.annotations, Tool.OpenWorld),
            });
          }

          // Raw multiline + regex + quotes + backslashes text, no outer quotes, no \n escapes, no structuredContent.
          const readOkRes = yield* callA("tools/call", {
            name: "ec_ws_read",
            arguments:
              protocolVersion === "2026-07-28"
                ? { path: "regex.ts", force: true }
                : { path: "regex.ts" },
          });
          expect(readOkRes.status).toBe(200);
          const readOk = readOkRes.body;
          expect(readOk.error).toBeUndefined();
          expect(readOk.result?.isError).toBe(false);
          expect("structuredContent" in (readOk.result ?? {})).toBe(false);
          expect(readOk.result?.content).toEqual([{ type: "text", text: expectedRegexOutput }]);
          const rawText = readOk.result?.content?.[0]?.text ?? "";
          expect(rawText.startsWith('"')).toBe(false);
          expect(rawText.endsWith('"')).toBe(false);
          expect(rawText).not.toContain("\\n");
          expect(rawText).toContain('/"([^"\\\\]|\\\\.)*"/g');

          // Unadvertised camelCase/PascalCase aliases remain accepted at runtime (top-level and reads.items)
          // while unknown-argument errors list only canonical advertised keys.
          for (const args of [
            { path: "regex.ts", startLine: 1, endLine: 1, maxLines: 1, force: true },
            { path: "regex.ts", StartLine: 1, EndLine: 1, MaxLines: 1, force: true },
            { reads: [{ path: "regex.ts", startLine: 1, EndLine: 1, maxLines: 1, force: true }] },
          ]) {
            const aliasRes = yield* callA("tools/call", { name: "ec_ws_read", arguments: args });
            expect(aliasRes.status).toBe(200);
            expect(aliasRes.body.error).toBeUndefined();
            expect(aliasRes.body.result?.isError).toBe(false);
            expect(aliasRes.body.result?.content?.[0]?.text).toContain("1| ");
          }
          const unknownArgRes = yield* callA("tools/call", {
            name: "ec_ws_read",
            arguments: { path: "regex.ts", bogusArg: 1 },
          });
          expect(unknownArgRes.status).toBe(200);
          const unknownArgMsg =
            protocolVersion === "2025-06-18"
              ? (unknownArgRes.body.error?.message ?? "")
              : (unknownArgRes.body.result?.content?.[0]?.text ?? "");
          expect(unknownArgMsg).toContain('Unknown argument "bogusArg"');
          expect(unknownArgMsg).toContain("start_line");
          expect(unknownArgMsg).not.toContain("startLine");
          expect(unknownArgMsg).not.toContain("StartLine");

          // Declared OrchestratorMcpFailure: isError true, single plain block `<code>: <message>`, no JSON braces.
          const declaredFailureRes = yield* callA("tools/call", {
            name: "ec_ws_read",
            arguments: { path: "missing.ts" },
          });
          expect(declaredFailureRes.status).toBe(200);
          const declaredFailure = declaredFailureRes.body;
          expect(declaredFailure.error).toBeUndefined();
          expect(declaredFailure.result?.isError).toBe(true);
          expect("structuredContent" in (declaredFailure.result ?? {})).toBe(false);
          expect(declaredFailure.result?.content).toHaveLength(1);
          const failureText = declaredFailure.result?.content?.[0]?.text ?? "";
          expect(failureText).toMatch(/^invalid_request: /);
          expect(failureText.startsWith("{")).toBe(false);

          // Malformed input yields InvalidParams: JSON-RPC -32602 on 2025-06-18,
          // and InvalidToolInput CallToolResult (isError: true) per MCP 2026-07-28.
          for (const badArgs of [
            { path: "regex.ts", line: "not-a-number", old: "title", new: "name" },
            { path: "regex.ts", line: 0, old: "title", new: "name" },
            { path: "regex.ts", new: "name" },
          ]) {
            const badArgsRes = yield* callA("tools/call", {
              name: "ec_ws_replace",
              arguments: badArgs,
            });
            expect(badArgsRes.status).toBe(200);
            if (protocolVersion === "2025-06-18") {
              expect(badArgsRes.body.result).toBeUndefined();
              expect(badArgsRes.body.error?.code).toBe(-32602);
            } else {
              expect(badArgsRes.body.error).toBeUndefined();
              expect(badArgsRes.body.result?.isError).toBe(true);
              expect(badArgsRes.body.result?.content?.[0]?.text).toMatch(
                /^Invalid parameters for tool 'ec_ws_replace':/,
              );
            }
          }

          const limitFilePath = path.join(workspaceA, "limit.txt");
          const limitOriginal = `${"A".repeat(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_OLD_CHARS)}\n`;
          yield* fs.writeFileString(limitFilePath, limitOriginal);

          for (const overLimitArgs of [
            {
              path: "limit.txt",
              line: 1,
              old: "x".repeat(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_OLD_CHARS + 1),
              new: "ok",
            },
            {
              path: "limit.txt",
              line: 1,
              old: "A",
              new: "y".repeat(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_NEW_CHARS + 1),
            },
          ]) {
            const overLimitRes = yield* callA("tools/call", {
              name: "ec_ws_replace",
              arguments: overLimitArgs,
            });
            expect(overLimitRes.status).toBe(200);
            const overLimitMsg =
              protocolVersion === "2025-06-18"
                ? (overLimitRes.body.error?.message ?? "")
                : (overLimitRes.body.result?.content?.[0]?.text ?? "");
            if (protocolVersion === "2025-06-18") {
              expect(overLimitRes.body.result).toBeUndefined();
              expect(overLimitRes.body.error?.code).toBe(-32602);
            } else {
              expect(overLimitRes.body.error).toBeUndefined();
              expect(overLimitRes.body.result?.isError).toBe(true);
            }
            expect(overLimitMsg).toMatch(/^Invalid parameters for tool 'ec_ws_replace':/);
            expect(overLimitMsg).toContain(
              WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_OLD_CHARS.toLocaleString("en-US"),
            );
            expect(overLimitMsg).toContain(
              WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_NEW_CHARS.toLocaleString("en-US"),
            );
            expect(overLimitMsg).toContain("split larger edits into sequential hunks");
          }
          expect(yield* fs.readFileString(limitFilePath)).toBe(limitOriginal);

          const atLimitRes = yield* callA("tools/call", {
            name: "ec_ws_replace",
            arguments: {
              path: "limit.txt",
              line: 1,
              old: "A".repeat(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_OLD_CHARS),
              new: "B".repeat(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_NEW_CHARS),
            },
          });
          expect(atLimitRes.status).toBe(200);
          expect(atLimitRes.body.error).toBeUndefined();
          expect(atLimitRes.body.result?.isError).toBe(false);
          expect(atLimitRes.body.result?.content?.[0]?.text).toContain(
            "OK limit.txt (1 replacement, L1-1, +1 -1)",
          );
          expect(yield* fs.readFileString(limitFilePath)).toBe(
            `${"B".repeat(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_NEW_CHARS)}\n`,
          );

          // Multi-line old/new with omitted line and CRLF preservation over HTTP.
          const multiFilePath = path.join(workspaceA, "multiline.txt");
          yield* fs.writeFileString(multiFilePath, "header\r\nalpha\r\nbeta\r\nfooter\r\n");

          const multiOmittedLineRes = yield* callA("tools/call", {
            name: "ec_ws_replace",
            arguments: {
              path: "multiline.txt",
              old: "alpha\nbeta",
              new: "one\ntwo\nthree",
            },
          });
          expect(multiOmittedLineRes.status).toBe(200);
          expect(multiOmittedLineRes.body.error).toBeUndefined();
          expect(multiOmittedLineRes.body.result?.isError).toBe(false);
          expect("structuredContent" in (multiOmittedLineRes.body.result ?? {})).toBe(false);
          expect(multiOmittedLineRes.body.result?.content?.[0]?.text).toBe(
            [
              "OK multiline.txt (1 replacement, L2-3, +3 -2)",
              "- alpha",
              "- beta",
              "+ one",
              "+ two",
              "+ three",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(multiFilePath)).toBe(
            "header\r\none\r\ntwo\r\nthree\r\nfooter\r\n",
          );

          const multiAnchoredRes = yield* callA("tools/call", {
            name: "ec_ws_replace",
            arguments: {
              path: "multiline.txt",
              line: 2,
              old: "one\ntwo",
              new: "first\nsecond",
            },
          });
          expect(multiAnchoredRes.status).toBe(200);
          expect(multiAnchoredRes.body.error).toBeUndefined();
          expect(multiAnchoredRes.body.result?.isError).toBe(false);
          expect(multiAnchoredRes.body.result?.content?.[0]?.text).toBe(
            [
              "OK multiline.txt (1 replacement, L2-3, +2 -2)",
              "- one",
              "- two",
              "+ first",
              "+ second",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(multiFilePath)).toBe(
            "header\r\nfirst\r\nsecond\r\nthree\r\nfooter\r\n",
          );

          // Standard toolkit control still serializes JSON text + structuredContent.
          const controlRes = yield* callA("tools/call", {
            name: "control_probe",
            arguments: {},
          });
          expect(controlRes.status).toBe(200);
          const control = controlRes.body;
          expect(control.error).toBeUndefined();
          expect(control.result?.isError).toBe(false);
          expect(control.result?.structuredContent).toEqual({ ok: true, note: "line1\nline2" });
          expect(control.result?.content).toEqual([
            { type: "text", text: JSON.stringify({ ok: true, note: "line1\nline2" }) },
          ]);
        }

        // Two callers through one registry see their own workspaces.
        const callA = yield* rpcFor("2025-06-18", "tokenA");
        const callB = yield* rpcFor("2025-06-18", "tokenB");
        expect(
          (yield* callA("tools/call", { name: "ec_ws_read", arguments: { path: "only-a.txt" } }))
            .body.result?.content,
        ).toEqual([{ type: "text", text: "only-a.txt L1-1/1 (text, 16B)\n1| caller A secret" }]);
        expect(
          (yield* callB("tools/call", { name: "ec_ws_read", arguments: { path: "only-b.txt" } }))
            .body.result?.content,
        ).toEqual([{ type: "text", text: "only-b.txt L1-1/1 (text, 16B)\n1| caller B secret" }]);
        const crossRead = (yield* callB("tools/call", {
          name: "ec_ws_read",
          arguments: { path: "only-a.txt" },
        })).body;
        expect(crossRead.result?.isError).toBe(true);
        expect(crossRead.result?.content?.[0]?.text).toMatch(/^invalid_request: /);

        // Read-only client cannot call ec_ws_replace; file remains untouched.
        const callReadOnly = yield* rpcFor("2025-06-18", "tokenReadOnly");
        const deniedReplace = (yield* callReadOnly("tools/call", {
          name: "ec_ws_replace",
          arguments: { path: "only-a.txt", line: 1, old: "caller A secret", new: "mutated" },
        })).body;
        expect(deniedReplace.result?.isError).toBe(true);
        expect("structuredContent" in (deniedReplace.result ?? {})).toBe(false);
        expect(deniedReplace.result?.content).toEqual([
          {
            type: "text",
            text: "capability_denied: This tool changes the environment, and this MCP client was approved for read-only access.",
          },
        ]);
        expect(yield* fs.readFileString(path.join(workspaceA, "only-a.txt"))).toBe(
          "caller A secret\n",
        );

        // Outside client does not see ec_ws_* in tools/list (EnabledWhen: hiddenFromOutsideClients).
        const callOutside = yield* rpcFor("2025-06-18", outsideToken);
        const outsideList = (yield* callOutside("tools/list", {})).body;
        expect((outsideList.result?.tools ?? []).map((tool) => tool.name)).toEqual([
          "control_probe",
        ]);

        // Tool spans name each ec_ws_* call without raw arguments.
        const wsSpans = traced.spans.filter((span) => span.name.startsWith("mcp.tool.ec_ws_"));
        expect(wsSpans.length).toBeGreaterThan(0);
        for (const span of wsSpans) {
          const attrs = Object.fromEntries(span.attributes);
          expect(attrs["rpc.system"]).toBe("mcp");
          expect(attrs["rpc.method"]).toBe("tools/call");
          expect(attrs["mcp.tool.name"]).toBe(span.name.slice("mcp.tool.".length));
          expect(JSON.stringify(attrs)).not.toContain("regex.ts");
        }

        // Analytics records failed workspace calls (2 declared missing.ts + 2 unknownArg + 6 badArgs + 4 overLimit + 1 crossRead + 1 deniedReplace = 16) and skips successes.
        const recordedEvents = yield* Effect.forEach(Array.from({ length: 16 }), () =>
          Queue.take(analyticsQueue),
        );
        expect(recordedEvents.every((entry) => entry.event === "mcp.tool.invoked")).toBe(true);
        expect(recordedEvents.map((entry) => entry.properties?.tool).sort()).toEqual([
          "ec_ws_read",
          "ec_ws_read",
          "ec_ws_read",
          "ec_ws_read",
          "ec_ws_read",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
          "ec_ws_replace",
        ]);
        expect(recordedEvents.every((entry) => entry.properties?.outcome === "error")).toBe(true);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

const checkLessonRootSpelling = (
  aliasKind: "mapped" | "slash/dot" | "posix-suffix" | "posix-child" | "posix-registered-space",
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const mapped = aliasKind === "mapped";
      const posix = aliasKind.startsWith("posix-");
      const mappedRegistered = "C:\\lesson-fixture";
      const mappedState = "C:\\lesson-state";
      const registeredDirectory = mapped ? yield* fs.makeTempDirectoryScoped() : workspace;
      const stateDirectory = path.join(workspace, "state");
      const plainRoot = "/lesson\\project";
      const suffixRoot = `${plainRoot} `;
      const childRoot = `${plainRoot}/ `;
      const registered = mapped
        ? mappedRegistered
        : aliasKind === "posix-registered-space"
          ? suffixRoot
          : posix
            ? plainRoot
            : workspace;
      const alias = mapped
        ? "Z:\\lesson-fixture"
        : aliasKind === "posix-suffix"
          ? suffixRoot
          : aliasKind === "posix-child"
            ? childRoot
            : posix
              ? plainRoot
              : `${registered.replaceAll("\\", "/")}/.`;
      const unknown = "\\\\unconfigured.invalid\\lesson-fixture";
      const descendant = mapped ? alias + "\\unconfigured" : path.join(workspace, "unconfigured");
      const unconfiguredRoots = [unknown, descendant];
      if (posix) {
        unconfiguredRoots.push(
          aliasKind === "posix-child" ? suffixRoot : childRoot,
          plainRoot.replace("\\", "/"),
        );
      }
      const probes: string[] = [];
      const projectId = ProjectId.make("project-http-lessons");
      const seed = path.join(workspace, ".agents", "lessons.md");
      const seedText = "## 2026-11-10\n\n- [seed] Seed lesson.\n";
      yield* fs.makeDirectory(path.dirname(seed), { recursive: true });
      yield* fs.writeFileString(seed, seedText);
      const boundSeed = posix ? "Bound seed lesson." : "Seed lesson.";
      const registeredSeed = posix ? "Registered seed lesson." : "Seed lesson.";
      let lessonReads = 0;
      const virtualSeeds = new Map(
        posix
          ? [
              [`${alias}/.agents/lessons.md`, boundSeed],
              [`${registered}/.agents/lessons.md`, registeredSeed],
            ]
          : [],
      );
      const blocked = (value: string) =>
        unconfiguredRoots.includes(value) || value.includes("unconfigured.invalid");
      const guarded = (value: string) => {
        if (blocked(value)) {
          probes.push(value);
          throw new Error("Unexpected lesson root probe");
        }
        if (mapped) {
          // Keep Win32 names at the service boundary and host paths at the disk boundary.
          for (const [root, directory] of [
            [alias, workspace],
            [registered, registeredDirectory],
            [mappedState, stateDirectory],
          ] as const) {
            if (value === root) return directory;
            if (value.startsWith(root + "\\")) {
              return path.join(directory, ...value.slice(root.length + 1).split("\\"));
            }
          }
        }
        return !posix && value === alias ? workspace : value;
      };
      let writtenOverlay: string | undefined;
      const checkedFs = FileSystem.FileSystem.of({
        ...fs,
        realPath: (value) => {
          if (posix && (value === alias || value === registered || virtualSeeds.has(value))) {
            return Effect.succeed(value);
          }
          const diskPath = guarded(value);
          return mapped && diskPath !== value
            ? fs.realPath(diskPath).pipe(Effect.as(value))
            : fs.realPath(diskPath);
        },
        exists: (value) => fs.exists(guarded(value)),
        readLink: (value) => fs.readLink(guarded(value)),
        stat: (value) => fs.stat(guarded(value)),
        lstat: (value) => fs.lstat(guarded(value)),
        readDirectory: (value, options) => fs.readDirectory(guarded(value), options),
        open: (value, options) => fs.open(guarded(value), options),
        makeDirectory: (value, options) => fs.makeDirectory(guarded(value), options),
        makeTempFileScoped: (options) =>
          fs.makeTempFileScoped(
            options?.directory === undefined
              ? options
              : { ...options, directory: guarded(options.directory) },
          ),
        rename: (from, to) => {
          if (to.endsWith("lessons.md")) writtenOverlay = guarded(to);
          return fs.rename(guarded(from), guarded(to));
        },
        remove: (value, options) => fs.remove(guarded(value), options),
        writeFile: (value, data, options) => fs.writeFile(guarded(value), data, options),
        writeFileString: (value, data, options) =>
          fs.writeFileString(guarded(value), data, options),
        readFile: (value) => {
          if (value.endsWith("lessons.md")) lessonReads++;
          const lesson = virtualSeeds.get(value);
          return lesson === undefined
            ? fs.readFile(guarded(value))
            : Effect.succeed(new TextEncoder().encode(`## 2026-11-10\n\n- [seed] ${lesson}\n`));
        },
        readFileString: (value, encoding) => {
          if (value.endsWith("lessons.md")) lessonReads++;
          const lesson = virtualSeeds.get(value);
          return lesson === undefined
            ? fs.readFileString(guarded(value), encoding)
            : Effect.succeed(`## 2026-11-10\n\n- [seed] ${lesson}\n`);
        },
      });
      let ancestorOnly = false;
      const providerInstanceId = ProviderInstanceId.make("codex");
      const attemptId = RunAttemptId.make("lesson-author-attempt");
      let executedModel: string | undefined;
      const run: OrchestrationV2Run = {
        threadId,
        id: RunId.make("lesson-author-run"),
        ordinal: 1,
        status: "running",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "requested-model" },
        activeAttemptId: attemptId,
        providerThreadId: null,
        userMessageId: MessageId.make("lesson-author-message"),
        rootNodeId: null,
        requestedAt: DateTime.makeUnsafe("2026-11-10T00:00:00Z"),
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      let currentRun = run;
      const providerTurn = (
        ordinal: number,
        runAttemptId: RunAttemptId,
        model?: string,
      ): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`lesson-turn-${ordinal}`),
        providerThreadId: ProviderThreadId.make("lesson-provider-thread"),
        nodeId: NodeId.make("lesson-provider-node"),
        ordinal,
        runAttemptId,
        nativeTurnRef: null,
        status: "running",
        startedAt: null,
        completedAt: null,
        ...(model === undefined ? {} : { model }),
      });
      const registry = yield* McpSessionRegistry.__testing.make().pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
        } as ServerEnvironment.ServerEnvironment["Service"]),
        Effect.provide(NodeCrypto.layer),
      );
      const credential = yield* registry.issue({
        threadId,
        providerInstanceId,
        nativeLessonReceipts: true,
      });
      const unsupportedCredential = yield* registry.issue({ threadId, providerInstanceId });
      const ancestor = ThreadId.make("lesson-http-ancestor");
      let useProjectDefault = false;
      let proof: { projectId: ProjectId; root: string } | undefined = { projectId, root: alias };
      const support = makeWorkspaceSupportLayer({
        projects: { [projectId]: registered },
        threadProjects: { [threadId]: projectId, [ancestor]: projectId },
        parentOf: (id) => (ancestorOnly && id === threadId ? ancestor : undefined),
        ...(!posix && { threadWorktrees: { [threadId]: alias } }),
        lessonTurnRecords: (id) => ({
          runs: id === threadId ? [currentRun] : [],
          providerTurns: [
            providerTurn(1, attemptId, "executed-model"),
            providerTurn(2, RunAttemptId.make("lesson-next-attempt"), executedModel),
          ],
        }),
        lessonRuns: (id) =>
          ancestorOnly && id === threadId
            ? []
            : [
                {
                  ordinal: 1,
                  workspacePreparation: {
                    type: "root",
                    ...(!useProjectDefault && { root: alias }),
                  },
                  ...(proof && { lessonRootBinding: proof }),
                },
                {
                  ordinal: 2,
                  workspacePreparation: { type: "root", root: alias },
                  lessonRootBinding: { projectId, root: alias },
                },
              ],
      });
      const server = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(LessonToolkit, LessonHandlers.layer),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(WorkspaceNativePathIdentity, (value) => {
              guarded(value);
              if (mapped && (value === alias || value === registered)) return registered;
              return !posix && [alias, registered, workspace].includes(value)
                ? workspace
                : undefined;
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              list: () =>
                Effect.succeed([
                  {
                    ...makeWorkspaceProjectRecord(projectId, registered),
                    projectId,
                    hasCustomTitle: false,
                  },
                  ...(aliasKind === "posix-registered-space"
                    ? [
                        {
                          ...makeWorkspaceProjectRecord(
                            ProjectId.make("project-unspaced"),
                            plainRoot,
                          ),
                          projectId: ProjectId.make("project-unspaced"),
                          hasCustomTitle: false,
                        },
                      ]
                    : []),
                ]),
            }),
            ServerConfig.layerTest(
              mapped ? alias : workspace,
              mapped ? mappedState : { prefix: "ec-lesson-http-state-" },
            ),
            ServerSettings.layerTest(),
            Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry),
          ).pipe(
            Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, checkedFs)),
            Layer.provideMerge(support),
          ),
        ),
      );
      yield* HttpRouter.serve(server, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
        Effect.provideService(FileSystem.FileSystem, checkedFs),
        Effect.provide(posix ? NodePath.layerPosix : mapped ? NodePath.layerWin32 : Layer.empty),
      );
      const client = yield* HttpClient.HttpClient;
      const call = Effect.fn("test.callLesson")(function* (
        name: string,
        args: Record<string, unknown>,
        authorization = credential.config.authorizationHeader,
      ) {
        const version = "2026-07-28";
        const response = yield* client.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization,
            "mcp-protocol-version": version,
            "mcp-method": "tools/call",
            "mcp-name": name,
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name,
                arguments: args,
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": version,
                  "io.modelcontextprotocol/clientCapabilities": {},
                  "io.modelcontextprotocol/clientInfo": { name: "lesson-test", version: "1" },
                },
              },
            }),
            "application/json",
          ),
        });
        expect(response.status).toBe(200);
        const body = (yield* response.json) as {
          result: {
            isError: boolean;
            content: { text: string }[];
            _meta?: Record<string, unknown>;
          };
        };
        return body.result;
      });
      for (const root of unconfiguredRoots) {
        for (const [name, args] of [
          ["ec_lesson_read", {}],
          ["ec_lesson_search", { query: "lesson" }],
          ["ec_lesson_add", { text: "Overlay lesson." }],
        ] as const) {
          const response = yield* call(name, { ...args, root });
          const label = `${name} with ${JSON.stringify(root)}`;
          expect.soft(response.isError, label).toBe(true);
          expect.soft(response.content[0]?.text, label).toContain("configured workspace root");
        }
      }
      expect(probes).toEqual([]);
      const unsupported = yield* call(
        "ec_lesson_add",
        { root: registered, text: "Lesson from a generic thread credential." },
        unsupportedCredential.config.authorizationHeader,
      );
      expect(unsupported.isError, unsupported.content[0]?.text).toBe(false);
      expect(unsupported._meta?.[LESSON_CREATION_RECEIPT]).toBeUndefined();
      const addLesson = Effect.fn("test.addLesson")(function* (text: string, model?: string) {
        const added = yield* call("ec_lesson_add", { root: registered, text, model });
        expect(added.isError, added.content[0]?.text).toBe(false);
        const decoded = decodeJsonText(added.content[0]!.text) as {
          lesson: { id: string };
          deduplicated: boolean;
        };
        expect(added.content[0]!.text).not.toContain(LESSON_CREATION_RECEIPT);
        expect(added.content[0]!.text).not.toContain("creationId");
        expect(added._meta?.[LESSON_CREATION_RECEIPT]).toEqual(
          decoded.deduplicated ? undefined : expect.any(String),
        );
        return { ...decoded, nativeResult: added };
      });
      const { lesson: explicit, nativeResult } = yield* addLesson("Overlay lesson.", "known-model");
      expect.soft(explicit).toMatchObject({ model: "known-model", providerInstanceId });

      // The same credential cannot tell whether a call belongs to this run or its predecessor.
      currentRun = {
        ...run,
        id: RunId.make("lesson-next-run"),
        ordinal: 2,
        activeAttemptId: RunAttemptId.make("lesson-next-attempt"),
        modelSelection: { instanceId: providerInstanceId, model: "next-requested-model" },
      };
      executedModel = "next-executed-model";
      const native = new CodexLessonTurn(
        { threadId, providerInstanceId, providerSessionId: credential.config.providerSessionId },
        "native-thread",
        "previous-turn",
        "previous-requested-model",
      );
      const completeItem = (result: typeof nativeResult) =>
        native.result("native-thread", "previous-turn", {
          type: "mcpToolCall",
          server: "eccode",
          tool: "ec_lesson_add",
          status: "completed",
          result,
        });
      expect(writtenOverlay).toBeDefined();
      const readOverlay = () => fs.readFileString(writtenOverlay!);
      yield* completeItem(nativeResult);
      expect(yield* readOverlay()).not.toContain("previous-requested-model");
      yield* native.complete("native-thread", "previous-turn", true);
      const storedExplicit = parseLessonsDocument(yield* readOverlay()).lessons.find(
        ({ entry }) => entry.id === explicit.id,
      );
      expect(storedExplicit?.extraMetadata).toMatchObject({
        model: "known-model",
        requestedModel: "previous-requested-model",
        providerInstanceId,
      });

      const stale = yield* addLesson("Keep a recreated lesson unattributed.");
      const beforeDelete = parseLessonsDocument(yield* readOverlay());
      const removed = beforeDelete.lessons.find(({ entry }) => entry.id === stale.lesson.id)!;
      yield* fs.writeFileString(writtenOverlay!, applyLessonRemove(beforeDelete, removed));
      const recreated = yield* addLesson("Keep a recreated lesson unattributed.");
      expect(recreated.lesson.id).toBe(stale.lesson.id);
      const beforeReplay = yield* readOverlay();
      yield* completeItem(stale.nativeResult);
      yield* completeItem(nativeResult);
      expect(yield* readOverlay()).toBe(beforeReplay);

      const { lesson: delayed } = yield* addLesson(
        "Do not attribute a delayed call to the next run.",
      );
      expect.soft(delayed).toMatchObject({ providerInstanceId });
      expect.soft(delayed).not.toHaveProperty("model");
      executedModel = undefined;
      const { lesson: unreported } = yield* addLesson("Do not use the requested snapshot.");
      expect.soft(unreported).toMatchObject({ providerInstanceId });
      expect.soft(unreported).not.toHaveProperty("model");

      const repeated = yield* addLesson("Overlay lesson.");
      expect.soft(repeated).toMatchObject({
        deduplicated: true,
        lesson: { model: "known-model", providerInstanceId },
      });
      currentRun = { ...currentRun, status: "completed" };
      const { lesson: finished } = yield* addLesson("Provider identity persists after completion.");
      expect.soft(finished).toMatchObject({ providerInstanceId });
      expect.soft(finished).not.toHaveProperty("model");

      for (const [query, expected] of [
        ["Overlay lesson.", { model: "known-model", occurrences: 2 }],
        ["Do not attribute a delayed call", {}],
        ["Do not use the requested snapshot", {}],
      ] as const) {
        const stored = yield* call("ec_lesson_search", { root: registered, query });
        const { lessons } = decodeJsonText(stored.content[0]!.text) as { lessons: unknown[] };
        expect(lessons).toHaveLength(1);
        expect.soft(lessons[0]).toMatchObject({ providerInstanceId, ...expected });
        if (!("model" in expected)) expect.soft(lessons[0]).not.toHaveProperty("model");
      }
      for (const invalid of [
        undefined,
        { projectId, root: unknown },
        { projectId: ProjectId.make("other"), root: alias },
      ]) {
        proof = invalid;
        const readsBefore = lessonReads;
        for (const [name, args] of [
          ["ec_lesson_read", {}],
          ["ec_lesson_search", { query: "lesson" }],
          ["ec_lesson_add", { text: "Bound-root write lesson." }],
        ] as const) {
          const rejected = yield* call(name, args);
          expect.soft(rejected.isError, name).toBe(true);
          expect.soft(rejected.content[0]?.text, name).toContain("configured workspace root");
        }
        expect(lessonReads).toBe(readsBefore);
      }
      proof = { projectId, root: alias };
      const denied = yield* call("ec_lesson_add", {
        text: "Bound-root write lesson.",
        ...(!posix && { root: alias }),
      });
      expect.soft(denied.isError, "add without root").toBe(true);
      expect
        .soft(denied.content[0]?.text, "add without root")
        .toContain(
          "Lesson writes require the calling project's exact, uniquely registered workspace root.",
        );
      for (const [name, args] of [
        ["ec_lesson_read", { includeAll: true }],
        ["ec_lesson_search", { query: "lesson" }],
      ] as const) {
        if (!posix) expect((yield* call(name, args)).isError).toBe(true);
        const fromAlias = yield* call(name, posix ? args : { ...args, root: alias });
        expect.soft(fromAlias.isError, `${name} without root`).toBe(false);
        expect.soft(fromAlias.content[0]?.text, `${name} without root`).toContain(boundSeed);
        expect
          .soft(fromAlias.content[0]?.text, `${name} without root`)
          .not.toContain("Overlay lesson.");
        const fromRegistered = yield* call(name, { ...args, root: registered });
        expect.soft(fromRegistered.isError, `${name} with registered root`).toBe(false);
        expect.soft(fromRegistered.content[0]?.text).toContain(registeredSeed);
        expect.soft(fromRegistered.content[0]?.text).toContain("Overlay lesson.");
        expect.soft(fromRegistered.content[0]?.text).not.toContain("Bound-root write lesson.");
      }
      if (posix) {
        ancestorOnly = true;
        for (const [name, args] of [
          ["ec_lesson_read", {}],
          ["ec_lesson_search", { query: "lesson" }],
          ["ec_lesson_add", { text: "Ancestor lesson." }],
        ] as const) {
          const rejected = yield* call(name, args);
          expect(rejected.isError).toBe(true);
          expect(rejected.content[0]?.text).toContain("configured workspace root");
        }
        ancestorOnly = false;
        useProjectDefault = true;
        proof = { projectId, root: registered };
        const addedByDefault = yield* call("ec_lesson_add", { text: "Registered default lesson." });
        expect(addedByDefault.isError, addedByDefault.content[0]?.text).toBe(false);
        for (const [name, args] of [
          ["ec_lesson_read", { includeAll: true }],
          ["ec_lesson_search", { query: "Registered default" }],
        ] as const) {
          expect((yield* call(name, args)).content[0]?.text).toContain(
            "Registered default lesson.",
          );
        }
      }
      expect(yield* fs.readFileString(seed)).toBe(seedText);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer)));

it.effect.each([
  "mapped",
  "slash/dot",
  "posix-suffix",
  "posix-child",
  "posix-registered-space",
] as const)("lesson HTTP authorizes %s root spelling", checkLessonRootSpelling);

it.effect("formats concise single-line parameter validation errors over HTTP", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-val-" });
      const projectId = ProjectId.make("project-mcp-val");
      const callerThread = ThreadId.make("thread-mcp-val");
      const callerScope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "mcp-val-caller",
        thread: {
          threadId: callerThread,
          providerSessionId: "mcp-val-caller",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.layerWorkspaceToolkit,
          McpHttpServer.toolkitRegistration(
            BuildHintToolkit,
            McpToolAccess.toLayer(BuildHintToolkit, {
              ec_build_hint: McpToolAccess.reads(() => Effect.succeed({ clear: true, hints: [] })),
            }),
          ),
        ),
      ).pipe(
        Layer.provide(
          makeWorkspaceSupportLayer({
            projects: { [projectId]: workspace },
            threadProjects: { [callerThread]: projectId },
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "valToken" ? callerScope : undefined),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;

      type ValidationEnvelope = {
        readonly error?: { readonly code: number; readonly message: string };
        readonly result?: {
          readonly isError?: boolean;
          readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
        };
      };

      const callInvalid = (
        protocolVersion: "2025-06-18" | "2026-07-28",
        sessionId: string | undefined,
        id: number,
        name: string,
        args: Record<string, unknown>,
      ) =>
        Effect.gen(function* () {
          const response = yield* httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: "Bearer valToken",
              "mcp-protocol-version": protocolVersion,
              ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
              ...(protocolVersion === "2026-07-28"
                ? { "mcp-method": "tools/call", "mcp-name": name }
                : {}),
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                method: "tools/call",
                params:
                  protocolVersion === "2026-07-28"
                    ? {
                        name,
                        arguments: args,
                        _meta: {
                          "io.modelcontextprotocol/protocolVersion": protocolVersion,
                          "io.modelcontextprotocol/clientCapabilities": {},
                          "io.modelcontextprotocol/clientInfo": {
                            name: "val-test",
                            version: "1.0",
                          },
                        },
                      }
                    : { name, arguments: args },
              }),
              "application/json",
            ),
          });
          expect(response.status).toBe(200);
          const body = (yield* response.json) as ValidationEnvelope;
          if (protocolVersion === "2025-06-18") {
            expect(body.result).toBeUndefined();
            expect(body.error?.code).toBe(-32602);
            return body.error?.message ?? "";
          }
          expect(body.error).toBeUndefined();
          expect(body.result?.isError).toBe(true);
          return body.result?.content?.[0]?.text ?? "";
        });

      for (const protocolVersion of ["2025-06-18", "2026-07-28"] as const) {
        let sessionId: string | undefined;
        if (protocolVersion === "2025-06-18") {
          const init = yield* httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: "Bearer valToken",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion,
                  capabilities: {},
                  clientInfo: { name: "val-test", version: "1.0" },
                },
              }),
              "application/json",
            ),
          });
          expect(init.status).toBe(200);
          sessionId = init.headers["mcp-session-id"];
        }

        const cases: ReadonlyArray<{
          readonly tool: string;
          readonly args: Record<string, unknown>;
          readonly expected: ReadonlyArray<string>;
          readonly forbidden: ReadonlyArray<string>;
        }> = [
          {
            tool: "ec_ws_search",
            args: { query: "foo", context_lines: 10 },
            expected: ["Invalid parameters for tool 'ec_ws_search':", "context_lines", "<= 5"],
            forbidden: ["inputSchema", "properties", "case_sensitive"],
          },
          {
            tool: "ec_ws_search",
            args: { query: "foo", glob: 50 },
            expected: [
              "Invalid parameters for tool 'ec_ws_search':",
              "glob",
              "must be a string",
              "got number",
            ],
            forbidden: ["inputSchema", "properties", "case_sensitive"],
          },
          {
            tool: "ec_ws_search",
            args: { query: "foo", cursor: true },
            expected: [
              "Invalid parameters for tool 'ec_ws_search':",
              "cursor",
              "must be a string",
              "got boolean",
            ],
            forbidden: ["inputSchema", "properties", "case_sensitive"],
          },
          {
            tool: "ec_ws_search",
            args: { query: "" },
            expected: [
              "Invalid parameters for tool 'ec_ws_search':",
              "query",
              "at least 1 character",
            ],
            forbidden: ["must be a string (got string)", "inputSchema"],
          },
          {
            tool: "ec_build_hint",
            args: { ttlMinutes: 0 },
            expected: [
              "Invalid parameters for tool 'ec_build_hint':",
              "ttlMinutes",
              "integer",
              ">= 1",
              "<= 1440",
            ],
            forbidden: ["inputSchema", "properties"],
          },
          {
            tool: "ec_build_hint",
            args: { ttlMinutes: 2000 },
            expected: [
              "Invalid parameters for tool 'ec_build_hint':",
              "ttlMinutes",
              "integer",
              ">= 1",
              "<= 1440",
            ],
            forbidden: ["inputSchema", "properties"],
          },
          {
            tool: "ec_build_hint",
            args: { files: [] },
            expected: ["Invalid parameters for tool 'ec_build_hint':", "files", "at least 1 item"],
            forbidden: ["must be an array (got array)", "inputSchema"],
          },
          {
            tool: "ec_build_hint",
            args: { files: ["   "] },
            expected: ["Invalid parameters for tool 'ec_build_hint':", "files.0", "non-blank"],
            forbidden: ["got undefined", "must be a string (got string)", "inputSchema"],
          },
          {
            tool: "ec_build_hint",
            args: { files: [123] },
            expected: [
              "Invalid parameters for tool 'ec_build_hint':",
              "files.0",
              "must be a string",
              "got number",
            ],
            forbidden: ["got undefined", "inputSchema"],
          },
        ];

        for (const [index, entry] of cases.entries()) {
          const message = yield* callInvalid(
            protocolVersion,
            sessionId,
            index + 2,
            entry.tool,
            entry.args,
          );
          expect(message.includes("\n"), `${protocolVersion} ${entry.tool}: ${message}`).toBe(
            false,
          );
          for (const token of entry.expected) {
            expect(message, `${protocolVersion} ${entry.tool}`).toContain(token);
          }
          for (const token of entry.forbidden) {
            expect(message, `${protocolVersion} ${entry.tool}`).not.toContain(token);
          }
        }
      }
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect(
  "sanitizes defects, propagates interruption, and honors per-request service overrides on ec_ws_*",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceDefault = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-ws-def-" });
        const workspaceOverride = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-ws-ovr-" });
        yield* fs.writeFileString(path.join(workspaceDefault, "note.txt"), "from registration\n");
        yield* fs.writeFileString(path.join(workspaceOverride, "note.txt"), "from override\n");

        const projectId = ProjectId.make("project-ws-edge");
        const edgeThread = ThreadId.make("thread-ws-edge");
        const edgeInvocation: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "ws-edge",
          thread: {
            threadId: edgeThread,
            providerSessionId: "ws-edge",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const started = yield* Deferred.make<void>();
        let mode: "normal" | "die" | "hang" = "normal";

        const edgeLayer = McpHttpServer.layerWorkspaceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(
            makeWorkspaceSupportLayer({
              projects: { [projectId]: workspaceDefault },
              threadProjects: { [edgeThread]: projectId },
              getProjectById: (id) => {
                if (mode === "die") {
                  return Effect.die(new Error("secret internal workspace crash"));
                }
                if (mode === "hang") {
                  return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
                }
                return Effect.succeedSome(makeWorkspaceProjectRecord(id, workspaceDefault));
              },
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
        );

        const serverContext = yield* Layer.build(edgeLayer);
        const server = Context.get(serverContext, McpServer.McpServer);

        const invokeRead = (overrideLayer?: Layer.Layer<ProjectService.ProjectService>) =>
          server
            .callTool({ name: "ec_ws_read", arguments: { path: "note.txt" } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, edgeInvocation),
              Effect.provideService(McpSchema.McpServerClient, client),
              overrideLayer === undefined ? (effect) => effect : Effect.provide(overrideLayer),
            );

        // Registration service works, and a per-request ProjectService override wins.
        const fromReg = yield* invokeRead();
        expect(fromReg.isError).toBe(false);
        expect(fromReg.content).toEqual([
          { type: "text", text: "note.txt L1-1/1 (text, 18B)\n1| from registration" },
        ]);

        const fromOverride = yield* invokeRead(
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) => Effect.succeedSome(makeWorkspaceProjectRecord(id, workspaceOverride)),
          }),
        );
        expect(fromOverride.isError).toBe(false);
        expect(fromOverride.content).toEqual([
          { type: "text", text: "note.txt L1-1/1 (text, 14B)\n1| from override" },
        ]);

        // Unhandled defect is sanitized and never leaks internal error details.
        mode = "die";
        const died = yield* invokeRead();
        expect(died.isError).toBe(true);
        expect(died.structuredContent).toBeUndefined();
        expect(died.content).toEqual([
          { type: "text", text: "Tool execution failed due to an internal server error." },
        ]);
        expect(JSON.stringify(died)).not.toContain("secret internal workspace crash");

        // Interruption propagates cleanly instead of being turned into a tool error.
        mode = "hang";
        const fiber = yield* Effect.forkChild(invokeRead());
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "sanitizes pre-validation arguments, enforces worktree confinement, allows spill reads, and records quiet span telemetry over HTTP",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceMain = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-san-main-" });
        const workspaceWorktree = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-san-wt-" });
        const workspaceExtra = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-san-extra-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-san-base-" });
        const stateDir = path.join(baseDir, "userdata");
        const canonicalMain = yield* fs.realPath(workspaceMain);
        const canonicalWorktree = yield* fs.realPath(workspaceWorktree);
        const canonicalExtra = yield* fs.realPath(workspaceExtra);
        const extraLog = path.join(canonicalExtra, "logs", "app.log");
        yield* fs.makeDirectory(path.join(canonicalExtra, "logs"), { recursive: true });
        yield* fs.writeFileString(extraLog, "EXTRA_NEEDLE line\n");
        yield* fs.writeFileString(path.join(baseDir, "outside.log"), "EXTRA_NEEDLE outside\n");

        yield* fs.makeDirectory(path.join(workspaceMain, "sub"), { recursive: true });
        yield* fs.writeFileString(path.join(workspaceMain, "sub", "nested.txt"), "nested line\n");
        yield* fs.writeFileString(path.join(workspaceMain, "sub", "abs.txt"), "abs line\n");
        yield* fs.writeFileString(
          path.join(workspaceMain, "match.ts"),
          "export const SAN_NEEDLE = 1;\n",
        );
        yield* fs.writeFileString(path.join(workspaceMain, "main-only.txt"), "main secret\n");
        yield* fs.writeFileString(
          path.join(workspaceMain, "big.txt"),
          `${Array.from({ length: 600 }, (_, i) => `row ${i + 1}`).join("\n")}\n`,
        );
        yield* fs.writeFileString(
          path.join(workspaceMain, "huge.txt"),
          `${Array.from({ length: 4_500 }, (_, i) => `r${i + 1}`).join("\n")}\n`,
        );
        yield* fs.writeFileString(
          path.join(workspaceMain, "mod.ts"),
          [
            ...Array.from({ length: 40 }, (_, i) => `const pad${i} = ${i};`),
            "export function targetFn(x: number): number {",
            "  return x + 1;",
            "}",
            "",
          ].join("\n"),
        );
        yield* fs.writeFileString(path.join(workspaceWorktree, "wt-only.txt"), "worktree line\n");

        const spillDir = path.join(
          stateDir,
          "providers",
          "antigravity",
          "acct-1",
          "antigravity-acp",
          "brain",
          "conv-1",
          ".system_generated",
          "steps",
          "step-7",
        );
        yield* fs.makeDirectory(spillDir, { recursive: true });
        const spillOutputPath = path.join(spillDir, "output.txt");
        const spillTranscriptPath = path.join(
          stateDir,
          "providers",
          "antigravity",
          "acct-1",
          "antigravity-acp",
          "brain",
          "conv-1",
          "transcript.jsonl",
        );
        yield* fs.writeFileString(spillOutputPath, "spill line 1\nspill line 2\n");
        yield* fs.writeFileString(spillTranscriptPath, '{"secret":true}\n');

        const projectId = ProjectId.make("project-san");
        const mainThread = ThreadId.make("thread-san-main");
        const wtThread = ThreadId.make("thread-san-wt");
        const mainScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "san-main",
          thread: {
            threadId: mainThread,
            providerSessionId: "san-main",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const wtScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "san-wt",
          thread: {
            threadId: wtThread,
            providerSessionId: "san-wt",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const scopes = new Map([
          ["mainToken", mainScope],
          ["wtToken", wtScope],
        ]);
        const shellFor = (id: ThreadId) => ({
          ...McpToolAccessTestkit.liveThreadShell(id),
          projectId,
          worktreePath: id === wtThread ? canonicalWorktree : null,
        });

        const traced = recordSpans();
        const serverConfigLayer = ServerConfig.layerTest(canonicalMain, baseDir);
        const scratchpadScope = yield* teamScratchpadScope(mainThread).pipe(
          Effect.provide(serverConfigLayer),
        );
        yield* fs.makeDirectory(scratchpadScope.dir, { recursive: true });
        const scratchpadTail = `${"n".repeat(983_036)}-end`;
        yield* fs.writeFileString(
          scratchpadScope.scratchpadPath,
          `# Scratchpad\n\n## Notes\n\n### [Coder]\n${"x".repeat(4096)}${scratchpadTail}\n`,
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.merge(
            McpHttpServer.layerWorkspaceToolkit,
            McpHttpServer.toolkitRegistration(ScratchpadToolkit, ScratchpadHandlers.layer).pipe(
              Layer.provide(Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({})),
            ),
          ),
        ).pipe(
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shellFor(id)),
              getThreadRecords: (id) =>
                Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shellFor(id))),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  thread: null,
                  runs: [],
                  messages: [],
                  turnItems: [],
                  providerSessions: [],
                  providerThreads: [],
                  providerTurns: [],
                  checkpoints: [],
                  pendingRequests: [],
                  subagents: [],
                  transfers: [],
                } as never),
            }),
          ),
          Layer.provide(
            makeWorkspaceSupportLayer({
              projects: { [projectId]: canonicalMain },
              threadProjects: { [mainThread]: projectId, [wtThread]: projectId },
            }),
          ),
          Layer.provide(serverConfigLayer),
          Layer.provide(ServerSettings.layerTest({ additionalWorkspaceRoots: [canonicalExtra] })),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: () => Effect.undefined,
            }),
          ),
        );

        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
          Effect.withTracer(traced.tracer),
        );
        const httpClient = yield* HttpClient.HttpClient;

        const callToolFor = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              "mcp-protocol-version": "2025-06-18",
            };
            const init = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "san-test", version: "1.0.0" },
                  },
                }),
                "application/json",
              ),
            });
            const sessionId = init.headers["mcp-session-id"]!;
            let nextId = 2;
            return (name: string, args: Record<string, unknown>) =>
              httpClient
                .post("/mcp", {
                  headers: { ...headers, "mcp-session-id": sessionId },
                  body: HttpBody.text(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: nextId++,
                      method: "tools/call",
                      params: { name, arguments: args },
                    }),
                    "application/json",
                  ),
                })
                .pipe(
                  Effect.flatMap((res) => res.json),
                  Effect.map(
                    (body) =>
                      body as {
                        readonly error?: { readonly code: number; readonly message: string };
                        readonly result?: {
                          readonly isError?: boolean;
                          readonly structuredContent?: unknown;
                          readonly content?: ReadonlyArray<{
                            readonly type: string;
                            readonly text?: string;
                          }>;
                        };
                      },
                  ),
                );
          });

        const callMain = yield* callToolFor("mainToken");
        const callWt = yield* callToolFor("wtToken");

        // 1. ec_ws_search with file_glob alias + numeric cursor: 0.
        const spansBeforeSearch = traced.spans.length;
        const searchRes = yield* callMain("ec_ws_search", {
          file_glob: "*.ts",
          cursor: 0,
          query: "SAN_NEEDLE",
        });
        expect(searchRes.error).toBeUndefined();
        expect(searchRes.result?.isError).toBe(false);
        const searchText = searchRes.result?.content?.[0]?.text ?? "";
        expect(searchText).toContain("match.ts");
        expect(searchText).not.toContain("coerced");
        const searchSpan = traced.spans
          .slice(spansBeforeSearch)
          .find((span) => span.name === "mcp.tool.ec_ws_search");
        const searchAttrs = Object.fromEntries(searchSpan?.attributes ?? []);
        expect(searchAttrs["mcp.sanitizer.coercions_count"]).toBe(2);
        expect(searchAttrs["mcp.sanitizer.coercion_kinds"]).toBe(
          "cursor_number_to_string,search_file_glob_alias",
        );
        expect(JSON.stringify(searchAttrs)).not.toContain("SAN_NEEDLE");
        expect(JSON.stringify(searchAttrs)).not.toContain(canonicalMain);

        // 2. ec_ws_read end_line normalization/clamping, explicit 1500/1501 validation,
        //    batched reads[], and symbol reads over HTTP.
        const spansBeforeBigRead = traced.spans.length;
        const bigReadRes = yield* callMain("ec_ws_read", {
          path: "big.txt",
          start_line: 1,
          end_line: 600,
        });
        expect(bigReadRes.error).toBeUndefined();
        expect(bigReadRes.result?.isError).toBe(false);
        const bigReadText = bigReadRes.result?.content?.[0]?.text ?? "";
        expect(bigReadText).toContain("big.txt L1-600/600");
        const bigReadSpan = traced.spans
          .slice(spansBeforeBigRead)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        const bigReadAttrs = Object.fromEntries(bigReadSpan?.attributes ?? []);
        expect(bigReadAttrs["mcp.sanitizer.coercions_count"]).toBe(1);
        expect(bigReadAttrs["mcp.sanitizer.coercion_kinds"]).toBe("read_end_line_normalized");

        // Synthesized end_line at MAX_READ_LINES (1500) with non-one start_line normalizes cleanly.
        const spansBeforeAtMax = traced.spans.length;
        const atMaxRes = yield* callMain("ec_ws_read", {
          path: "huge.txt",
          start_line: 10,
          end_line: 10 + MAX_READ_LINES - 1,
        });
        expect(atMaxRes.error).toBeUndefined();
        expect(atMaxRes.result?.isError).toBe(false);
        // The universal inline byte cap pages the window before the 1500-line limit.
        const atMaxEnd = expectCappedReadPage(
          atMaxRes.result?.content?.[0]?.text ?? "",
          "huge.txt",
          10,
          10 + MAX_READ_LINES - 1,
          4500,
        );
        const atMaxAttrs = Object.fromEntries(
          traced.spans.slice(spansBeforeAtMax).find((span) => span.name === "mcp.tool.ec_ws_read")
            ?.attributes ?? [],
        );
        expect(atMaxAttrs["mcp.sanitizer.coercions_count"]).toBe(1);
        expect(atMaxAttrs["mcp.sanitizer.coercion_kinds"]).toBe("read_end_line_normalized");

        // next_start_line resumes contiguously with no gap or repeated line.
        const atMaxNext = yield* callMain("ec_ws_read", {
          path: "huge.txt",
          start_line: atMaxEnd + 1,
          end_line: 10 + MAX_READ_LINES - 1,
        });
        expect(atMaxNext.result?.isError).toBe(false);
        const atMaxNextText = atMaxNext.result?.content?.[0]?.text ?? "";
        expect(atMaxNextText.split("\n", 1)[0]).toMatch(
          new RegExp(`^huge\\.txt L${atMaxEnd + 1}-${10 + MAX_READ_LINES - 1}/4500 `),
        );
        expect(atMaxNextText.split("\n")[1]).toBe(`${atMaxEnd + 1}| r${atMaxEnd + 1}`);

        // Synthesized end_line beyond MAX_READ_LINES with non-one start_line clamps cleanly.
        const spansBeforeClamped = traced.spans.length;
        const clampedRes = yield* callMain("ec_ws_read", {
          path: "huge.txt",
          start_line: 100,
          end_line: 2000,
        });
        expect(clampedRes.error).toBeUndefined();
        expect(clampedRes.result?.isError).toBe(false);
        expectCappedReadPage(
          clampedRes.result?.content?.[0]?.text ?? "",
          "huge.txt",
          100,
          100 + MAX_READ_LINES - 1,
          4500,
        );
        const clampedAttrs = Object.fromEntries(
          traced.spans.slice(spansBeforeClamped).find((span) => span.name === "mcp.tool.ec_ws_read")
            ?.attributes ?? [],
        );
        expect(clampedAttrs["mcp.sanitizer.coercions_count"]).toBe(1);
        expect(clampedAttrs["mcp.sanitizer.coercion_kinds"]).toBe("read_end_line_clamped");

        // Explicit canonical and alias 1500 succeed; explicit 1501 fails validation (never clamped).
        for (const args of [
          { path: "huge.txt", start_line: 1, max_lines: MAX_READ_LINES, force: true },
          { path: "huge.txt", startLine: 1, maxLines: MAX_READ_LINES, force: true },
          { path: "huge.txt", StartLine: 1, MaxLines: MAX_READ_LINES, force: true },
        ]) {
          const ok1500 = yield* callMain("ec_ws_read", args);
          expect(ok1500.error).toBeUndefined();
          expect(ok1500.result?.isError).toBe(false);
          expectCappedReadPage(
            ok1500.result?.content?.[0]?.text ?? "",
            "huge.txt",
            1,
            MAX_READ_LINES,
            4500,
          );
        }

        for (const invalidArgs of [
          { path: "huge.txt", start_line: 1, max_lines: MAX_READ_LINES + 1 },
          { path: "huge.txt", startLine: 1, maxLines: MAX_READ_LINES + 1 },
          { path: "huge.txt", StartLine: 1, MaxLines: MAX_READ_LINES + 1 },
          { path: "huge.txt", start_line: 1, end_line: 2000, max_lines: MAX_READ_LINES + 1 },
          {
            reads: [
              { path: "huge.txt", start_line: 1, end_line: 2000 },
              { path: "huge.txt", start_line: 1, max_lines: MAX_READ_LINES + 1 },
            ],
          },
        ]) {
          const rejected1501 = yield* callMain("ec_ws_read", invalidArgs);
          const rejectedText =
            rejected1501.error?.message ?? rejected1501.result?.content?.[0]?.text ?? "";
          expect(rejected1501.error !== undefined || rejected1501.result?.isError === true).toBe(
            true,
          );
          expect(rejectedText).toContain(`<= ${MAX_READ_LINES}`);
        }

        // Twelve short slices fit the combined line budget; the inline byte cap then pages
        // every slice with its own contiguous continuation.
        const sliceLen = Math.floor(MAX_BATCH_READ_LINES / MAX_BATCH_READ_SLICES);
        const batchOk = yield* callMain("ec_ws_read", {
          reads: Array.from({ length: MAX_BATCH_READ_SLICES }, (_, index) => {
            const start = index * sliceLen + 1;
            return {
              path: "huge.txt",
              start_line: start,
              end_line: start + sliceLen - 1,
              force: true,
            };
          }),
        });
        expect(batchOk.error).toBeUndefined();
        expect(batchOk.result?.isError).toBe(false);
        const batchText = batchOk.result?.content?.[0]?.text ?? "";
        expect(Buffer.byteLength(JSON.stringify(batchText))).toBeLessThanOrEqual(
          UNIVERSAL_READ_CAP_BYTES,
        );
        const batchBlocks = batchText.split("\n\n");
        expect(batchBlocks).toHaveLength(MAX_BATCH_READ_SLICES);
        batchBlocks.forEach((block, index) => {
          const start = index * sliceLen + 1;
          expectCappedReadPage(block, "huge.txt", start, start + sliceLen - 1, 4500);
        });

        const decodeScratchpadRead = Schema.decodeUnknownEffect(
          Schema.Struct({ notes: Schema.String, truncated: Schema.Boolean }),
        );
        for (const args of [{ action: "read" }, { action: "read", maxBytes: 983_040 }]) {
          const read = yield* callMain("ec_scratchpad", args);
          expect(read.error).toBeUndefined();
          expect(read.result?.isError).toBe(false);
          const page = yield* decodeScratchpadRead(read.result?.structuredContent);
          // The schema accepts 983,040 bytes; the universal inline cap keeps the newest tail.
          expect(page.truncated).toBe(true);
          expect(
            Buffer.byteLength(JSON.stringify(read.result?.structuredContent), "utf8"),
          ).toBeLessThanOrEqual(UNIVERSAL_READ_CAP_BYTES);
          const hint = `[Older scratchpad text omitted to fit the ${UNIVERSAL_READ_CAP_BYTES}-byte ACP inline budget.`;
          expect(page.notes.startsWith(hint)).toBe(true);
          const body = page.notes.slice(page.notes.indexOf("\n\n") + 2);
          expect(body.length).toBeGreaterThan(UNIVERSAL_READ_CAP_BYTES / 2);
          expect(scratchpadTail.endsWith(body)).toBe(true);
        }
        const oversizedRead = yield* callMain("ec_scratchpad", {
          action: "read",
          maxBytes: 983_041,
        });
        const oversizedMessage =
          oversizedRead.error?.message ?? oversizedRead.result?.content?.[0]?.text;
        expect(oversizedRead.error !== undefined || oversizedRead.result?.isError === true).toBe(
          true,
        );
        expect(oversizedMessage).toContain("983040");

        const batchTooMany = yield* callMain("ec_ws_read", {
          reads: Array.from({ length: MAX_BATCH_READ_SLICES + 1 }, () => ({
            path: "huge.txt",
            start_line: 1,
            max_lines: 1,
          })),
        });
        expect(batchTooMany.error !== undefined || batchTooMany.result?.isError === true).toBe(
          true,
        );

        // Symbol reads (plain and with explicit max_lines) succeed over HTTP.
        const symRead = yield* callMain("ec_ws_read", {
          path: "mod.ts",
          symbol: "targetFn",
          max_lines: MAX_READ_LINES,
        });
        expect(symRead.error).toBeUndefined();
        expect(symRead.result?.isError).toBe(false);
        expect(symRead.result?.content?.[0]?.text).toContain("[fn targetFn L41-L43]");
        expect(symRead.result?.content?.[0]?.text).toContain("41| export function targetFn");

        // 3. Lowercase/mixed-slash root casing + root subpath auto-splitting.
        const spansBeforeSplit = traced.spans.length;
        const mangledSubRoot =
          path.sep === "\\"
            ? `${canonicalMain.toLowerCase().replaceAll("\\", "\\\\")}/sub`
            : `${canonicalMain}//sub/`;
        const splitRes = yield* callMain("ec_ws_read", {
          root: mangledSubRoot,
          path: "nested.txt",
        });
        expect(splitRes.error).toBeUndefined();
        expect(splitRes.result?.isError).toBe(false);
        expect(splitRes.result?.content?.[0]?.text).toContain("1| nested line");
        const splitSpan = traced.spans
          .slice(spansBeforeSplit)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        const splitAttrs = Object.fromEntries(splitSpan?.attributes ?? []);
        expect(Number(splitAttrs["mcp.sanitizer.coercions_count"])).toBeGreaterThanOrEqual(2);
        expect(String(splitAttrs["mcp.sanitizer.coercion_kinds"])).toContain("root_subpath_split");
        expect(JSON.stringify(splitAttrs)).not.toContain("nested.txt");

        // Clean call emits zero sanitizer span attributes.
        const spansBeforeClean = traced.spans.length;
        const cleanRes = yield* callMain("ec_ws_read", { path: "match.ts" });
        expect(cleanRes.result?.isError).toBe(false);
        const cleanSpan = traced.spans
          .slice(spansBeforeClean)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        const cleanAttrs = Object.fromEntries(cleanSpan?.attributes ?? []);
        expect(cleanAttrs["mcp.sanitizer.coercions_count"]).toBeUndefined();
        expect(cleanAttrs["mcp.sanitizer.coercion_kinds"]).toBeUndefined();

        // 4. Omitted root with absolute path inside allowed root succeeds,
        //    and worktree-isolated thread is confined to its own worktree.
        const spansBeforeMainAbs = traced.spans.length;
        const mainAbsRes = yield* callMain("ec_ws_read", {
          path: path.join(canonicalMain, "sub", "abs.txt"),
        });
        expect(mainAbsRes.result?.isError).toBe(false);
        expect(mainAbsRes.result?.content?.[0]?.text).toContain("1| abs line");
        const mainAbsSpan = traced.spans
          .slice(spansBeforeMainAbs)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        const mainAbsAttrs = Object.fromEntries(mainAbsSpan?.attributes ?? []);
        expect(String(mainAbsAttrs["mcp.sanitizer.coercion_kinds"])).toContain(
          "root_inferred_from_abs_path",
        );

        const wtAbsInsideRes = yield* callWt("ec_ws_read", {
          path: path.join(canonicalWorktree, "wt-only.txt"),
        });
        expect(wtAbsInsideRes.result?.isError).toBe(false);
        expect(wtAbsInsideRes.result?.content?.[0]?.text).toContain("1| worktree line");

        const wtAbsMainRes = yield* callWt("ec_ws_read", {
          path: path.join(canonicalMain, "main-only.txt"),
        });
        expect(wtAbsMainRes.error).toBeUndefined();
        expect(wtAbsMainRes.result?.isError).toBe(true);
        expect(wtAbsMainRes.result?.content?.[0]?.text).toMatch(/^invalid_request: /);

        // Read-only search takes an authorized additional root from an absolute path;
        // outside paths, a worktree-confined caller, an explicit root, and edits stay rejected.
        const spansBeforeExtra = traced.spans.length;
        const extraSearch = yield* callMain("ec_ws_search", {
          query: "EXTRA_NEEDLE",
          path: path.join(canonicalExtra, "logs"),
        });
        expect(extraSearch.error).toBeUndefined();
        expect(extraSearch.result?.isError).toBe(false);
        expect(extraSearch.result?.content?.[0]?.text).toContain("app.log");
        const extraSpan = traced.spans
          .slice(spansBeforeExtra)
          .find((span) => span.name === "mcp.tool.ec_ws_search");
        expect(
          String(Object.fromEntries(extraSpan?.attributes ?? [])["mcp.sanitizer.coercion_kinds"]),
        ).toContain("root_inferred_from_abs_path");
        for (const [call, args] of [
          [callMain, { query: "EXTRA_NEEDLE", path: baseDir }],
          [callMain, { query: "EXTRA_NEEDLE", path: path.join(canonicalExtra, "..") }],
          [callMain, { query: "EXTRA_NEEDLE", root: canonicalMain, path: canonicalExtra }],
          [callWt, { query: "EXTRA_NEEDLE", path: path.join(canonicalExtra, "logs") }],
        ] as const) {
          const rejected = yield* call("ec_ws_search", args);
          expect(rejected.result?.isError, JSON.stringify(args)).toBe(true);
          expect(rejected.result?.content?.[0]?.text ?? "").not.toContain("EXTRA_NEEDLE");
        }
        const extraReplace = yield* callMain("ec_ws_replace", {
          path: extraLog,
          line: 1,
          old: "EXTRA_NEEDLE line",
          new: "mutated",
        });
        expect(extraReplace.result?.isError).toBe(true);
        expect(yield* fs.readFileString(extraLog)).toBe("EXTRA_NEEDLE line\n");

        // 5. Read-only Antigravity spill-file read succeeds; replace and transcript.jsonl are rejected.
        const spillReadRes = yield* callMain("ec_ws_read", { path: spillOutputPath });
        expect(spillReadRes.error).toBeUndefined();
        expect(spillReadRes.result?.isError).toBe(false);
        expect(spillReadRes.result?.content?.[0]?.text).toContain("1| spill line 1");

        const spillReplaceRes = yield* callMain("ec_ws_replace", {
          path: spillOutputPath,
          line: 1,
          old: "spill line 1",
          new: "mutated",
        });
        expect(spillReplaceRes.result?.isError).toBe(true);
        expect(yield* fs.readFileString(spillOutputPath)).toBe("spill line 1\nspill line 2\n");

        const transcriptReadRes = yield* callMain("ec_ws_read", { path: spillTranscriptPath });
        expect(transcriptReadRes.result?.isError).toBe(true);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect(
  "charges only genuine leaf-inspector searches and reads, bounds duplicate loops, and resets per activeRunId",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-insp-" });
        const canonicalWorkspace = yield* fs.realPath(workspace);
        const notesPath = path.join(canonicalWorkspace, "notes.txt");
        yield* fs.writeFileString(
          notesPath,
          `${Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n")}\n`,
        );

        let notesDiskReads = 0;
        const countedFs = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            readFile: (filePath) => {
              if (filePath.endsWith("notes.txt")) notesDiskReads += 1;
              return fs.readFile(filePath);
            },
            readFileString: (filePath, encoding) => {
              if (filePath.endsWith("notes.txt")) notesDiskReads += 1;
              return fs.readFileString(filePath, encoding);
            },
          }),
        );

        const projectId = ProjectId.make("project-insp");
        const parentThreadId = ThreadId.make("thread-insp-parent");
        const inspectorThreadId = ThreadId.make("thread-insp-child");
        let activeRunId = RunId.make("run-insp-1");

        const inspectorScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "insp-session",
          thread: {
            threadId: inspectorThreadId,
            providerSessionId: "insp-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const shellFor = (id: ThreadId) => {
          const base = {
            ...McpToolAccessTestkit.liveThreadShell(id),
            projectId,
            activeRunId: id === inspectorThreadId ? activeRunId : null,
          };
          return id === inspectorThreadId
            ? {
                ...base,
                lineage: {
                  rootThreadId: parentThreadId,
                  parentThreadId,
                  relationshipToParent: "subagent" as const,
                },
              }
            : base;
        };

        const traced = recordSpans();
        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shellFor(id)),
          getThreadRecords: (id, _fields, filter) =>
            Effect.sync(() => {
              const projection = McpToolAccessTestkit.idleThreadProjection(shellFor(id));
              return {
                ...projection,
                runs:
                  id === inspectorThreadId
                    ? [
                        {
                          id: activeRunId,
                          ordinal: activeRunId === "run-insp-1" ? 1 : 2,
                          status: "running",
                        } as never,
                      ]
                    : [],
                subagents:
                  id === parentThreadId &&
                  filter?.subagentChildThreadIds?.includes(inspectorThreadId)
                    ? [
                        {
                          childThreadId: inspectorThreadId,
                          prompt: taskPrompt({ role: "inspector", task: "Inspect workspace." }),
                        } as OrchestrationV2Subagent,
                      ]
                    : [],
              };
            }),
          getProjectThreadRecords: () =>
            Effect.succeed({
              thread: null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
              transfers: [],
            } as never),
        });

        const serverConfigLayer = ServerConfig.layerTest(canonicalWorkspace, {
          prefix: "ec-mcp-insp-cfg-",
        });
        const workspaceSupport = makeWorkspaceSupportLayer({
          projects: { [projectId]: canonicalWorkspace },
          threadProjects: { [parentThreadId]: projectId, [inspectorThreadId]: projectId },
        });
        const scratchpadLayer = McpHttpServer.toolkitRegistration(
          ScratchpadToolkit,
          McpToolAccess.toLayer(ScratchpadToolkit, {
            ec_scratchpad: McpToolAccess.reads(() =>
              Effect.succeed({ byteLength: 10, revision: "rev-1", exists: true, notes: "notes" }),
            ),
            ec_checklist: McpToolAccess.reads(() =>
              Effect.succeed({ revision: "rev-1", items: [] }),
            ),
          }),
        );

        const serverLayer = Layer.mergeAll(
          McpHttpServer.layerWorkspaceToolkit,
          scratchpadLayer,
        ).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(countedFs),
          Layer.provide(threadsLayer),
          Layer.provide(workspaceSupport),
          Layer.provide(serverConfigLayer),
          Layer.provide(ServerSettings.layerTest()),
        );

        const serverContext = yield* Layer.build(serverLayer).pipe(
          Effect.withTracer(traced.tracer),
        );
        const server = Context.get(serverContext, McpServer.McpServer);

        const callInspector = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, inspectorScope),
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provide(countedFs),
              Effect.withTracer(traced.tracer),
            );

        const textOf = (result: McpSchema.CallToolResult) =>
          result.content
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");

        const expectSingleBudgetWarning = (text: string, calls: number) => {
          expect(text).not.toContain("[Inspector budget warning:");
          expect(text.match(/\[inspector_budget:/g) ?? []).toHaveLength(1);
          expect(text).toContain(`[inspector_budget: ${calls}/25 calls,`);
        };
        const expectNoBudgetWarning = (text: string) => {
          expect(text).not.toContain("[Inspector budget warning:");
          expect(text).not.toContain("[inspector_budget:");
        };

        // Orientation calls never draw on the search/read allowance.
        for (const [name, args] of [
          ["ec_ws_map", {}],
          ["ec_scratchpad", { action: "read" }],
          ["ec_checklist", { action: "read" }],
        ] as const) {
          const res = yield* callInspector(name, args);
          expect(res.isError).toBe(false);
          expectNoBudgetWarning(textOf(res));
        }

        // Genuine read 1: fresh disk read, clean output (no budget warning).
        const r1 = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 1,
          end_line: 40,
        });
        expect(r1.isError).toBe(false);
        expect(textOf(r1)).toContain("1| line 1");
        expectNoBudgetWarning(textOf(r1));
        expect(notesDiskReads).toBe(1);

        // Exact duplicate short-circuits without hitting disk or charging the allowance.
        const spansBeforeDedup = traced.spans.length;
        const r2 = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 1,
          end_line: 40,
        });
        expect(r2.isError).toBe(false);
        expect(textOf(r2)).toContain("already read earlier in this run");
        expectNoBudgetWarning(textOf(r2));
        expect(notesDiskReads).toBe(1);
        const dedupSpan = traced.spans
          .slice(spansBeforeDedup)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        const dedupAttrs = Object.fromEntries(dedupSpan?.attributes ?? []);
        expect(dedupAttrs["mcp.inspector.call_count"]).toBe(5);
        expect(dedupAttrs["mcp.inspector.deduped_slices"]).toBe(1);
        expect(dedupAttrs["mcp.inspector.budget_blocked"]).toBeUndefined();

        // Genuine read 2: partial overlap trims prefix [25..40] and fetches only [41..60].
        const r3 = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 25,
          end_line: 60,
        });
        expect(r3.isError).toBe(false);
        expect(textOf(r3)).toContain("[notes.txt L25-40 already read earlier in this run]");
        expect(textOf(r3)).toContain("notes.txt L41-60/120");
        expectNoBudgetWarning(textOf(r3));
        expect(notesDiskReads).toBe(2);

        // Genuine searches 3..17 stay clean.
        for (let genuine = 3; genuine <= 17; genuine += 1) {
          const res = yield* callInspector("ec_ws_search", { query: `line ${genuine}` });
          expect(res.isError).toBe(false);
          expectNoBudgetWarning(textOf(res));
        }

        // Genuine searches 18..24 carry exactly one wrap-up warning with the shared count.
        for (let genuine = 18; genuine <= 24; genuine += 1) {
          const res = yield* callInspector("ec_ws_search", { query: `line ${genuine}` });
          expect(res.isError).toBe(false);
          expectSingleBudgetWarning(textOf(res), genuine);
        }

        // Near the limit, duplicates stay free for the rest of the bounded allowance (5 of 6).
        const readsBeforeDuplicates = notesDiskReads;
        for (let duplicate = 2; duplicate <= 6; duplicate += 1) {
          const res = yield* callInspector("ec_ws_read", {
            path: "notes.txt",
            start_line: 1,
            end_line: 40,
          });
          expect(res.isError).toBe(false);
          expect(textOf(res)).toContain("already read earlier in this run");
          expectSingleBudgetWarning(textOf(res), 24);
        }
        expect(notesDiskReads).toBe(readsBeforeDuplicates);

        // Once the allowance is spent, a looping duplicate is charged and uses the last slot.
        const chargedDuplicate = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 1,
          end_line: 40,
        });
        expect(chargedDuplicate.isError).toBe(false);
        expectSingleBudgetWarning(textOf(chargedDuplicate), 25);

        // New source reads and searches are now denied by the single budget authority.
        const spansBeforeBlock = traced.spans.length;
        const deniedSearch = yield* callInspector("ec_ws_search", { query: "line 26" });
        expect(deniedSearch.isError).toBe(true);
        expect(textOf(deniedSearch)).toContain("capability_denied");
        expect(textOf(deniedSearch)).toContain("Leaf-inspector read budget exhausted (25/25 calls");
        expect(textOf(deniedSearch)).not.toContain("Inspector budget exceeded");
        const deniedSearchSpan = traced.spans
          .slice(spansBeforeBlock)
          .find((span) => span.name === "mcp.tool.ec_ws_search");
        expect(
          Object.fromEntries(deniedSearchSpan?.attributes ?? [])["mcp.inspector.budget_blocked"],
        ).toBe(true);

        const spansBeforeBlockedRead = traced.spans.length;
        const readsBeforeBlockedRead = notesDiskReads;
        const deniedRead = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 80,
          end_line: 100,
        });
        expect(deniedRead.isError).toBe(true);
        expect(textOf(deniedRead)).toContain("Leaf-inspector read budget exhausted (25/25 calls");
        expect(notesDiskReads).toBe(readsBeforeBlockedRead);
        const deniedReadSpan = traced.spans
          .slice(spansBeforeBlockedRead)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        expect(
          Object.fromEntries(deniedReadSpan?.attributes ?? [])["mcp.inspector.budget_blocked"],
        ).toBe(true);

        // Duplicate loops are bounded too: a short-circuit candidate is denied once exhausted.
        const spansBeforeDeniedDuplicate = traced.spans.length;
        const deniedDuplicate = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 1,
          end_line: 40,
        });
        expect(deniedDuplicate.isError).toBe(true);
        expect(textOf(deniedDuplicate)).toContain(
          "Leaf-inspector read budget exhausted (25/25 calls",
        );
        const deniedDuplicateSpan = traced.spans
          .slice(spansBeforeDeniedDuplicate)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        expect(
          Object.fromEntries(deniedDuplicateSpan?.attributes ?? [])["mcp.inspector.budget_blocked"],
        ).toBe(true);

        // Orientation remains allowed after the search/read budget is exhausted.
        const r28 = yield* callInspector("ec_scratchpad", { action: "read" });
        expect(r28.isError).toBe(false);
        expect(r28.structuredContent).toEqual({
          byteLength: 10,
          revision: "rev-1",
          exists: true,
          notes: "notes",
        });

        // Advancing activeRunId resets the per-run call budget and inspector short-circuit.
        // Session-partitioned read dedup survives, after one read to verify the file signature.
        activeRunId = RunId.make("run-insp-2");
        const resetRead = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 1,
          end_line: 40,
        });
        expect(resetRead.isError).toBe(false);
        expect(textOf(resetRead)).toContain(
          "notes.txt: already read earlier in this conversation at L1-L60",
        );
        expect(textOf(resetRead)).not.toContain("Leaf-inspector read budget exhausted");
        expectNoBudgetWarning(textOf(resetRead));
        expect(notesDiskReads).toBe(readsBeforeBlockedRead + 1);

        const forcedRead = yield* callInspector("ec_ws_read", {
          path: "notes.txt",
          start_line: 1,
          end_line: 40,
          force: true,
        });
        expect(forcedRead.isError).toBe(false);
        expect(textOf(forcedRead)).toContain("1| line 1");
        expectNoBudgetWarning(textOf(forcedRead));
        expect(notesDiskReads).toBe(readsBeforeBlockedRead + 2);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves leaf-inspector 2000/3000 cumulative line wrap-up and block accounting across large trimmed reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-insp-lines-" });
        const canonicalWorkspace = yield* fs.realPath(workspace);
        const hugePath = path.join(canonicalWorkspace, "huge.txt");
        yield* fs.writeFileString(
          hugePath,
          `${Array.from({ length: 3_500 }, (_, i) => `r${i + 1}`).join("\n")}\n`,
        );

        let hugeDiskReads = 0;
        const countedFs = Layer.succeed(FileSystem.FileSystem, {
          ...fs,
          readFile: (target) =>
            Effect.suspend(() => {
              if (path.resolve(target) === path.resolve(hugePath)) {
                hugeDiskReads += 1;
              }
              return fs.readFile(target);
            }),
        });

        const projectId = ProjectId.make("project-insp-lines");
        const parentThreadId = ThreadId.make("thread-insp-lines-parent");
        const inspectorThreadId = ThreadId.make("thread-insp-lines-leaf");
        const activeRunId = RunId.make("run-insp-lines-1");

        const inspectorScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "insp-lines-ns",
          thread: {
            threadId: inspectorThreadId,
            providerSessionId: "insp-lines-sess",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const shellFor = (id: ThreadId) => {
          const base = {
            ...McpToolAccessTestkit.liveThreadShell(id),
            projectId,
            activeRunId: id === inspectorThreadId ? activeRunId : null,
          };
          return id === inspectorThreadId
            ? {
                ...base,
                lineage: {
                  rootThreadId: parentThreadId,
                  parentThreadId,
                  relationshipToParent: "subagent" as const,
                },
              }
            : base;
        };

        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shellFor(id)),
          getThreadRecords: (id, _fields, filter) =>
            Effect.sync(() => {
              const projection = McpToolAccessTestkit.idleThreadProjection(shellFor(id));
              return {
                ...projection,
                runs:
                  id === inspectorThreadId
                    ? [
                        {
                          id: activeRunId,
                          ordinal: 1,
                          status: "running",
                        } as never,
                      ]
                    : [],
                subagents:
                  id === parentThreadId &&
                  filter?.subagentChildThreadIds?.includes(inspectorThreadId)
                    ? [
                        {
                          childThreadId: inspectorThreadId,
                          prompt: taskPrompt({ role: "inspector", task: "Inspect large file." }),
                        } as OrchestrationV2Subagent,
                      ]
                    : [],
              };
            }),
          getProjectThreadRecords: () =>
            Effect.succeed({
              thread: null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
              transfers: [],
            } as never),
        });

        const serverConfigLayer = ServerConfig.layerTest(canonicalWorkspace, {
          prefix: "ec-mcp-insp-lines-cfg-",
        });
        const workspaceSupport = makeWorkspaceSupportLayer({
          projects: { [projectId]: canonicalWorkspace },
          threadProjects: { [parentThreadId]: projectId, [inspectorThreadId]: projectId },
        });
        const serverLayer = McpHttpServer.layerWorkspaceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(countedFs),
          Layer.provide(threadsLayer),
          Layer.provide(workspaceSupport),
          Layer.provide(serverConfigLayer),
          Layer.provide(ServerSettings.layerTest()),
        );
        const serverContext = yield* Layer.build(serverLayer);
        const server = Context.get(serverContext, McpServer.McpServer);

        const callInspector = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, inspectorScope),
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provide(countedFs),
            );

        const textOf = (result: McpSchema.CallToolResult) =>
          result.content
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");

        // Read 1: a 1,500-line request (< 2,000 warning threshold) that the inline byte cap
        // pages early; only delivered lines count as read.
        const r1 = yield* callInspector("ec_ws_read", {
          path: "huge.txt",
          start_line: 1,
          max_lines: MAX_READ_LINES,
        });
        expect(r1.isError).toBe(false);
        const r1End = expectCappedReadPage(textOf(r1), "huge.txt", 1, MAX_READ_LINES, 3500);
        expect(textOf(r1)).not.toContain("[inspector_budget:");
        expect(hugeDiskReads).toBe(1);

        // Read 2: overlaps the delivered [1400..r1End] and trims to the contiguous remainder
        // [r1End+1..2200]. Cumulative 2,200 lines triggers the 2,000-line soft wrap-up warning.
        const r2 = yield* callInspector("ec_ws_read", {
          path: "huge.txt",
          start_line: 1_400,
          end_line: 2_200,
        });
        expect(r2.isError).toBe(false);
        expect(textOf(r2)).toContain(`[huge.txt L1400-${r1End} already read earlier in this run]`);
        expect(textOf(r2)).toContain(`huge.txt L${r1End + 1}-2200/3500`);
        expect(textOf(r2)).toContain("[inspector_budget: 2/25 calls, 2200/3000 lines");
        expect(hugeDiskReads).toBe(2);

        // Read 3: exact overlap within merged [1..2200] short-circuits with zero disk read.
        const r3 = yield* callInspector("ec_ws_read", {
          path: "huge.txt",
          start_line: 1_400,
          end_line: 2_200,
        });
        expect(r3.isError).toBe(false);
        expect(textOf(r3)).toContain("already read earlier in this run (covered by L1-2200)");
        expect(hugeDiskReads).toBe(2);

        // Read 4: 900 more lines brings cumulative total to 3,100 (>= 3,000 hard cap).
        const r4 = yield* callInspector("ec_ws_read", {
          path: "huge.txt",
          start_line: 2_201,
          max_lines: 900,
        });
        expect(r4.isError).toBe(false);
        expect(textOf(r4)).toContain("huge.txt L2201-3100/3500");
        expect(textOf(r4)).toContain("[inspector_budget: 3/25 calls, 3100/3000 lines");
        expect(hugeDiskReads).toBe(3);

        // Subsequent read and search are hard-blocked at the 3,000-line budget without disk I/O.
        const blockedRead = yield* callInspector("ec_ws_read", {
          path: "huge.txt",
          start_line: 3_101,
          max_lines: 100,
        });
        expect(blockedRead.isError).toBe(true);
        expect(textOf(blockedRead)).toContain("capability_denied:");
        expect(textOf(blockedRead)).toContain("Leaf-inspector read budget exhausted");
        expect(textOf(blockedRead)).toContain("3100/3,000 lines");
        expect(hugeDiskReads).toBe(3);

        const blockedSearch = yield* callInspector("ec_ws_search", { query: "r3200" });
        expect(blockedSearch.isError).toBe(true);
        expect(textOf(blockedSearch)).toContain("capability_denied:");
        expect(textOf(blockedSearch)).toContain("Leaf-inspector read budget exhausted");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces leaf-inspector budget across concurrent calls and keeps error probes charged without poisoning dedup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-insp-conc-" });
        const canonicalWorkspace = yield* fs.realPath(workspace);
        const srcPath = path.join(canonicalWorkspace, "sample.ts");
        yield* fs.writeFileString(
          srcPath,
          `${Array.from({ length: 60 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n")}\n`,
        );

        const projectId = ProjectId.make("project-insp-conc");
        const parentThreadId = ThreadId.make("thread-insp-conc-parent");
        const inspectorThreadId = ThreadId.make("thread-insp-conc-leaf");
        const activeRunId = RunId.make("run-insp-conc-1");

        const inspectorScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "insp-conc-ns",
          thread: {
            threadId: inspectorThreadId,
            providerSessionId: "insp-conc-sess",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const shellFor = (id: ThreadId) => {
          const base = {
            ...McpToolAccessTestkit.liveThreadShell(id),
            projectId,
            activeRunId: id === inspectorThreadId ? activeRunId : null,
          };
          return id === inspectorThreadId
            ? {
                ...base,
                lineage: {
                  rootThreadId: parentThreadId,
                  parentThreadId,
                  relationshipToParent: "subagent" as const,
                },
              }
            : base;
        };

        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shellFor(id)),
          getThreadRecords: (id, _fields, filter) =>
            Effect.sync(() => {
              const projection = McpToolAccessTestkit.idleThreadProjection(shellFor(id));
              return {
                ...projection,
                runs:
                  id === inspectorThreadId
                    ? [
                        {
                          id: activeRunId,
                          ordinal: 1,
                          status: "running",
                        } as never,
                      ]
                    : [],
                subagents:
                  id === parentThreadId &&
                  filter?.subagentChildThreadIds?.includes(inspectorThreadId)
                    ? [
                        {
                          childThreadId: inspectorThreadId,
                          prompt: taskPrompt({ role: "inspector", task: "Inspect concurrent." }),
                        } as OrchestrationV2Subagent,
                      ]
                    : [],
              };
            }),
          getProjectThreadRecords: () =>
            Effect.succeed({
              thread: null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
              transfers: [],
            } as never),
        });

        const serverConfigLayer = ServerConfig.layerTest(canonicalWorkspace, {
          prefix: "ec-mcp-insp-conc-cfg-",
        });
        const workspaceSupport = makeWorkspaceSupportLayer({
          projects: { [projectId]: canonicalWorkspace },
          threadProjects: { [parentThreadId]: projectId, [inspectorThreadId]: projectId },
        });
        const serverLayer = McpHttpServer.layerWorkspaceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(threadsLayer),
          Layer.provide(workspaceSupport),
          Layer.provide(serverConfigLayer),
          Layer.provide(ServerSettings.layerTest()),
        );
        const serverContext = yield* Layer.build(serverLayer);
        const server = Context.get(serverContext, McpServer.McpServer);

        const callInspector = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, inspectorScope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const textOf = (result: McpSchema.CallToolResult) =>
          result.content
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");

        // Call 1: seed read of sample.ts L1-10.
        const seed = yield* callInspector("ec_ws_read", {
          path: "sample.ts",
          start_line: 1,
          end_line: 10,
        });
        expect(seed.isError).toBe(false);

        // Calls 2..3: error probes (missing file, invalid regex) stay charged against the 25-call cap.
        const errRead = yield* callInspector("ec_ws_read", { path: "missing.ts" });
        expect(errRead.isError).toBe(true);
        const errSearch = yield* callInspector("ec_ws_search", { query: "[unclosed" });
        expect(errSearch.isError).toBe(true);

        // Calls 4..23: 20 genuine searches bring usage to 23/25.
        for (let i = 4; i <= 23; i += 1) {
          const res = yield* callInspector("ec_ws_search", { query: `line${i}` });
          expect(res.isError).toBe(false);
        }

        // Concurrent duplicate read + genuine read: duplicate stays free, genuine advances to 24/25.
        const [dupRes, call24] = yield* Effect.all(
          [
            callInspector("ec_ws_read", { path: "sample.ts", start_line: 1, end_line: 10 }),
            callInspector("ec_ws_search", { query: "line24" }),
          ],
          { concurrency: "unbounded" },
        );
        expect(dupRes.isError).toBe(false);
        expect(textOf(dupRes)).toContain("already read earlier in this run");
        expect(call24.isError).toBe(false);
        expect(textOf(call24)).toContain("[inspector_budget: 24/25 calls,");

        // Three parallel genuine calls at 24/25: only one succeeds at 25/25, two are denied.
        const burst = yield* Effect.all(
          [
            callInspector("ec_ws_read", { path: "sample.ts", start_line: 11, end_line: 20 }),
            callInspector("ec_ws_read", { path: "sample.ts", start_line: 21, end_line: 30 }),
            callInspector("ec_ws_search", { query: "line25" }),
          ],
          { concurrency: "unbounded" },
        );
        const allowed = burst.filter((r) => r.isError === false);
        const denied = burst.filter((r) => r.isError === true);
        expect(allowed).toHaveLength(1);
        expect(textOf(allowed[0]!)).toContain("[inspector_budget: 25/25 calls,");
        expect(denied).toHaveLength(2);
        for (const item of denied) {
          expect(textOf(item)).toContain("Leaf-inspector read budget exhausted (25/25 calls");
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "propagates interruption on short-circuited inspector reads and does not tag non-budget errors mentioning the budget message",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-insp-cancel-" });
        const canonicalWorkspace = yield* fs.realPath(workspace);
        yield* fs.writeFileString(
          path.join(canonicalWorkspace, "sample.ts"),
          `${Array.from({ length: 20 }, (_, i) => `export const row${i + 1} = ${i + 1};`).join("\n")}\n`,
        );

        const projectId = ProjectId.make("project-insp-cancel");
        const parentThreadId = ThreadId.make("thread-insp-cancel-parent");
        const inspectorThreadId = ThreadId.make("thread-insp-cancel-leaf");
        const activeRunId = RunId.make("run-insp-cancel-1");

        const inspectorScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "insp-cancel-ns",
          thread: {
            threadId: inspectorThreadId,
            providerSessionId: "insp-cancel-sess",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const shellFor = (id: ThreadId) => {
          const base = {
            ...McpToolAccessTestkit.liveThreadShell(id),
            projectId,
            activeRunId: id === inspectorThreadId ? activeRunId : null,
          };
          return id === inspectorThreadId
            ? {
                ...base,
                lineage: {
                  rootThreadId: parentThreadId,
                  parentThreadId,
                  relationshipToParent: "subagent" as const,
                },
              }
            : base;
        };

        const shortCircuitBlocked = yield* Deferred.make<void>();
        const releaseShortCircuit = yield* Deferred.make<void>();
        let gateNextGetThreadRecords = false;

        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shellFor(id)),
          getThreadRecords: (id, _fields, filter) =>
            Effect.gen(function* () {
              if (gateNextGetThreadRecords && id === inspectorThreadId) {
                gateNextGetThreadRecords = false;
                yield* Deferred.succeed(shortCircuitBlocked, undefined).pipe(Effect.ignore);
                yield* Deferred.await(releaseShortCircuit);
              }
              const projection = McpToolAccessTestkit.idleThreadProjection(shellFor(id));
              return {
                ...projection,
                runs:
                  id === inspectorThreadId
                    ? [
                        {
                          id: activeRunId,
                          ordinal: 1,
                          status: "running",
                        } as never,
                      ]
                    : [],
                subagents:
                  id === parentThreadId &&
                  filter?.subagentChildThreadIds?.includes(inspectorThreadId)
                    ? [
                        {
                          childThreadId: inspectorThreadId,
                          prompt: taskPrompt({ role: "inspector", task: "Inspect cancel." }),
                        } as OrchestrationV2Subagent,
                      ]
                    : [],
              };
            }),
          getProjectThreadRecords: () =>
            Effect.succeed({
              thread: null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
              transfers: [],
            } as never),
        });

        const serverConfigLayer = ServerConfig.layerTest(canonicalWorkspace, {
          prefix: "ec-mcp-insp-cancel-cfg-",
        });
        const workspaceSupport = makeWorkspaceSupportLayer({
          projects: { [projectId]: canonicalWorkspace },
          threadProjects: { [parentThreadId]: projectId, [inspectorThreadId]: projectId },
        });
        const traced = recordSpans();
        const serverLayer = McpHttpServer.layerWorkspaceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(threadsLayer),
          Layer.provide(workspaceSupport),
          Layer.provide(serverConfigLayer),
          Layer.provide(ServerSettings.layerTest()),
        );
        const serverContext = yield* Layer.build(serverLayer).pipe(
          Effect.withTracer(traced.tracer),
        );
        const server = Context.get(serverContext, McpServer.McpServer);

        const callInspector = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, inspectorScope),
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.withTracer(traced.tracer),
            );

        // Non-budget invalid_request mentioning the exhausted text must not tag budget_blocked.
        const spansBeforeEcho = traced.spans.length;
        const echoErr = yield* callInspector("ec_ws_read", {
          path: "Leaf-inspector read budget exhausted",
        });
        expect(echoErr.isError).toBe(true);
        const echoSpan = traced.spans
          .slice(spansBeforeEcho)
          .find((span) => span.name === "mcp.tool.ec_ws_read");
        expect(
          Object.fromEntries(echoSpan?.attributes ?? [])["mcp.inspector.budget_blocked"],
        ).toBeUndefined();

        // Seed sample.ts L1-10 so the next identical read short-circuits in LeafInspectorGuardrails.
        const seed = yield* callInspector("ec_ws_read", {
          path: "sample.ts",
          start_line: 1,
          end_line: 10,
        });
        expect(seed.isError).toBe(false);

        // Interrupting during chargeInspectorShortCircuit must propagate Interrupt, not swallow it.
        gateNextGetThreadRecords = true;
        const fiber = yield* callInspector("ec_ws_read", {
          path: "sample.ts",
          start_line: 1,
          end_line: 10,
        }).pipe(Effect.forkChild);
        yield* Deferred.await(shortCircuitBlocked);
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "MCP input compatibility: ec_lesson_search limit and ec_checklist add title alias over HTTP",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-compat-ws-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-compat-state-" });
        const canonicalWorkspace = yield* fs.realPath(workspace);
        const projectId = ProjectId.make("project-mcp-compat");
        const compatThreadId = ThreadId.make("thread-mcp-compat");
        const providerInstanceId = ProviderInstanceId.make("codex");

        const registry = yield* McpSessionRegistry.__testing.make().pipe(
          Effect.provideService(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(environmentId),
          } as ServerEnvironment.ServerEnvironment["Service"]),
          Effect.provide(NodeCrypto.layer),
        );
        const credential = yield* registry.issue({
          threadId: compatThreadId,
          providerInstanceId,
        });
        const configLayer = ServerConfig.layerTest(canonicalWorkspace, baseDir);
        const checklistScope = yield* teamScratchpadScope(compatThreadId).pipe(
          Effect.provide(configLayer),
        );
        const support = makeWorkspaceSupportLayer({
          projects: { [projectId]: canonicalWorkspace },
          threadProjects: { [compatThreadId]: projectId },
          lessonRuns: () => [
            {
              ordinal: 1,
              workspacePreparation: { type: "root", root: canonicalWorkspace },
              lessonRootBinding: { projectId, root: canonicalWorkspace },
            },
          ],
        });

        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.merge(
            McpHttpServer.toolkitRegistration(LessonToolkit, LessonHandlers.layer),
            McpHttpServer.toolkitRegistration(ScratchpadToolkit, ScratchpadHandlers.layer).pipe(
              Layer.provide(Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({})),
            ),
          ),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(WorkspaceNativePathIdentity, () => undefined),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                list: () =>
                  Effect.succeed([
                    {
                      ...makeWorkspaceProjectRecord(projectId, canonicalWorkspace),
                      projectId,
                      hasCustomTitle: false,
                    },
                  ]),
                get: (id) =>
                  Effect.succeed(
                    id === projectId
                      ? {
                          _tag: "Some",
                          value: {
                            ...makeWorkspaceProjectRecord(projectId, canonicalWorkspace),
                            projectId,
                            hasCustomTitle: false,
                          },
                        }
                      : { _tag: "None" },
                  ) as never,
              }),
              configLayer,
              ServerSettings.layerTest(),
              Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry),
              Layer.succeed(McpHttpServer.McpClientAuthenticator, {
                authenticate: () => Effect.undefined,
              }),
            ).pipe(Layer.provideMerge(support)),
          ),
        );

        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;

        const rpcFor = (protocolVersion: "2025-06-18" | "2026-07-28") =>
          Effect.gen(function* () {
            const baseHeaders = {
              accept: "application/json, text/event-stream",
              authorization: credential.config.authorizationHeader,
            };
            let sessionId: string | undefined;
            if (protocolVersion === "2025-06-18") {
              const init = yield* httpClient.post("/mcp", {
                headers: baseHeaders,
                body: HttpBody.text(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion,
                      capabilities: {},
                      clientInfo: { name: "compat-test", version: "1.0.0" },
                    },
                  }),
                  "application/json",
                ),
              });
              expect(init.status).toBe(200);
              sessionId = init.headers["mcp-session-id"]!;
            }
            let nextId = 2;
            return (method: "tools/list" | "tools/call", params: Record<string, unknown>) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...baseHeaders,
                    "mcp-protocol-version": protocolVersion,
                    ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
                    ...(protocolVersion === "2026-07-28"
                      ? {
                          "mcp-method": method,
                          ...(method === "tools/call" && typeof params.name === "string"
                            ? { "mcp-name": params.name }
                            : {}),
                        }
                      : {}),
                  },
                  body: HttpBody.text(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: nextId++,
                      method,
                      params:
                        protocolVersion === "2026-07-28"
                          ? {
                              ...params,
                              _meta: {
                                "io.modelcontextprotocol/protocolVersion": protocolVersion,
                                "io.modelcontextprotocol/clientCapabilities": {},
                                "io.modelcontextprotocol/clientInfo": {
                                  name: "compat-test",
                                  version: "1.0.0",
                                },
                              },
                            }
                          : params,
                    }),
                    "application/json",
                  ),
                })
                .pipe(
                  Effect.flatMap((res) => {
                    expect(res.status).toBe(200);
                    return res.json;
                  }),
                  Effect.map(
                    (body) =>
                      body as {
                        readonly error?: { readonly code: number; readonly message: string };
                        readonly result?: {
                          readonly tools?: ReadonlyArray<{
                            readonly name: string;
                            readonly description?: string;
                            readonly inputSchema: {
                              readonly properties?: Record<string, unknown>;
                            };
                          }>;
                          readonly isError?: boolean;
                          readonly structuredContent?: unknown;
                          readonly content?: ReadonlyArray<{
                            readonly type: string;
                            readonly text?: string;
                          }>;
                        };
                      },
                  ),
                );
          });

        const rpc = yield* rpcFor("2026-07-28");
        const rpcLegacy = yield* rpcFor("2025-06-18");

        const listed = yield* rpc("tools/list", {});
        const toolsByName = new Map(
          (listed.result?.tools ?? []).map((tool) => [tool.name, tool] as const),
        );
        const searchTool = toolsByName.get("ec_lesson_search");
        expect(searchTool?.inputSchema.properties).toMatchObject({
          query: { type: "string", minLength: 1, maxLength: 500 },
          limit: { type: "integer", minimum: 1, maximum: 40 },
        });
        const checklistTool = toolsByName.get("ec_checklist");
        expect(checklistTool?.inputSchema.properties).toHaveProperty("text");
        expect(checklistTool?.inputSchema.properties).toHaveProperty("items");
        expect(checklistTool?.inputSchema.properties).not.toHaveProperty("title");
        expect(checklistTool?.description).toContain("add_item(text)");
        expect(checklistTool?.description).toContain("add(text/items[].text)");

        for (let i = 0; i < 41; i += 1) {
          const added = yield* rpc("tools/call", {
            name: "ec_lesson_add",
            arguments: { text: `CompatSearch token lesson ${i}` },
          });
          expect(added.result?.isError).toBe(false);
        }

        const limited = yield* rpc("tools/call", {
          name: "ec_lesson_search",
          arguments: { query: "compatsearch", limit: 4 },
        });
        expect(limited.error).toBeUndefined();
        expect(limited.result?.isError).toBe(false);
        const limitedData = limited.result?.structuredContent as {
          readonly lessons: ReadonlyArray<{ readonly text: string }>;
        };
        expect(limitedData.lessons).toHaveLength(4);

        const defaultHits = yield* rpc("tools/call", {
          name: "ec_lesson_search",
          arguments: { query: "compatsearch" },
        });
        const defaultData = defaultHits.result?.structuredContent as {
          readonly lessons: ReadonlyArray<{ readonly text: string }>;
        };
        expect(defaultData.lessons).toHaveLength(40);
        expect(limitedData.lessons).toEqual(defaultData.lessons.slice(0, 4));

        const emptySearch = yield* rpc("tools/call", {
          name: "ec_lesson_search",
          arguments: { query: "compat-no-such-lesson", limit: 4 },
        });
        expect(emptySearch.result?.isError).toBe(false);
        expect(emptySearch.result?.structuredContent).toEqual({
          root: canonicalWorkspace,
          lessons: [],
        });

        for (const badLimit of [0, 41, 2.5]) {
          const invalidNew = yield* rpc("tools/call", {
            name: "ec_lesson_search",
            arguments: { query: "compatsearch", limit: badLimit },
          });
          expect(invalidNew.result?.isError).toBe(true);
          const invalidOld = yield* rpcLegacy("tools/call", {
            name: "ec_lesson_search",
            arguments: { query: "compatsearch", limit: badLimit },
          });
          expect(invalidOld.error?.code).toBe(-32602);
        }

        const initialRead = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "read" },
        });
        expect(initialRead.result?.isError).toBe(false);
        const initialBody = initialRead.result?.structuredContent as {
          readonly revision: string;
          readonly items: ReadonlyArray<unknown>;
        };
        expect(initialBody.items).toEqual([]);

        const emptyAdd = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "add" },
        });
        expect(emptyAdd.result?.isError).toBe(true);
        const emptyAddText = emptyAdd.result?.content?.[0]?.text ?? "";
        expect(emptyAddText).toContain("Pass 'items' or 'text'");
        expect(emptyAddText).not.toContain("title");

        const afterEmptyRead = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "read" },
        });
        expect(afterEmptyRead.result?.structuredContent).toEqual(initialBody);

        const titleAdd = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "add", title: "Diagnose workspace diff receipt/root rejection" },
        });
        expect(titleAdd.error).toBeUndefined();
        expect(titleAdd.result?.isError).toBe(false);
        const titleAddBody = titleAdd.result?.structuredContent as {
          readonly revision: string;
          readonly items: ReadonlyArray<{ readonly id: string; readonly text: string }>;
        };
        expect(titleAddBody.items).toEqual([
          expect.objectContaining({
            id: expect.stringMatching(/^chk_[0-9a-f]{12}$/),
            text: "Diagnose workspace diff receipt/root rejection",
          }),
        ]);
        expect(Object.hasOwn(titleAddBody.items[0]!, "title")).toBe(false);
        const firstId = titleAddBody.items[0]!.id;

        const itemsPrecedence = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: {
            action: "add",
            items: [{ text: "From items" }],
            text: "From text",
            title: "From title",
          },
        });
        expect(itemsPrecedence.result?.isError).toBe(false);

        const textPrecedence = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: {
            action: "add",
            text: "Explicit text",
            title: "From title",
          },
        });
        expect(textPrecedence.result?.isError).toBe(false);

        const emptyItemsFallback = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: {
            action: "add",
            items: [],
            title: "Fallback from empty items",
          },
        });
        expect(emptyItemsFallback.result?.isError).toBe(false);

        const persistedRead = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "read" },
        });
        const persistedBody = persistedRead.result?.structuredContent as {
          readonly revision: string;
          readonly items: ReadonlyArray<{ readonly id: string; readonly text: string }>;
        };
        expect(persistedBody.items.map((item) => item.text)).toEqual([
          "Diagnose workspace diff receipt/root rejection",
          "From items",
          "Explicit text",
          "Fallback from empty items",
        ]);
        const checklistFile = yield* fs.readFileString(checklistScope.checklistPath);
        expect(checklistFile).toContain("Diagnose workspace diff receipt/root rejection");
        expect(checklistFile).not.toContain("From title");

        const blankTitleAdd = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "add", title: "   " },
        });
        expect(blankTitleAdd.result?.isError).toBe(true);
        expect(blankTitleAdd.result?.content?.[0]?.text ?? "").toContain("Pass 'items' or 'text'");

        const explicitEmptyTextPrecedence = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "add", text: "", title: "Ignored when explicit text is present" },
        });
        expect(explicitEmptyTextPrecedence.result?.isError).toBe(true);
        expect(explicitEmptyTextPrecedence.result?.content?.[0]?.text ?? "").toContain(
          "Pass 'items' or 'text'",
        );

        const overLimitTitle = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "add", title: "x".repeat(501) },
        });
        expect(overLimitTitle.result?.isError).toBe(true);
        expect(overLimitTitle.result?.content?.[0]?.text ?? "").toContain("500");

        for (const nonAddArgs of [
          { action: "read", title: "Nope" },
          { action: "add_item", title: "Nope" },
          { action: "update", id: firstId, title: "Nope" },
          { action: "extend_cap", checklistItemId: firstId, reason: "progress", title: "Nope" },
        ]) {
          const nonAddNew = yield* rpc("tools/call", {
            name: "ec_checklist",
            arguments: nonAddArgs,
          });
          expect(nonAddNew.result?.isError).toBe(true);
          expect(nonAddNew.result?.content?.[0]?.text ?? "").toMatch(/title|Unknown cap extension/);
          const nonAddOld = yield* rpcLegacy("tools/call", {
            name: "ec_checklist",
            arguments: nonAddArgs,
          });
          expect(nonAddOld.error?.code).toBe(-32602);
        }

        for (const unknownArgs of [
          { action: "add", title: "Valid", bogus: 1 },
          { action: "add", text: "Valid", bogus: 1 },
        ]) {
          const unknownNew = yield* rpc("tools/call", {
            name: "ec_checklist",
            arguments: unknownArgs,
          });
          expect(unknownNew.result?.isError).toBe(true);
          const unknownMsg = unknownNew.result?.content?.[0]?.text ?? "";
          expect(unknownMsg).toContain('Unknown argument "bogus"');
          expect(unknownMsg).not.toContain("title");
        }

        const finalRead = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "read" },
        });
        expect(finalRead.result?.structuredContent).toEqual(persistedBody);
        expect(path.basename(checklistScope.checklistPath)).toBe("checklist.md");

        const nullTextFallback = yield* rpc("tools/call", {
          name: "ec_checklist",
          arguments: { action: "add", text: null, title: "Null text fallback" },
        });
        expect(nullTextFallback.result?.isError).toBe(false);
        const nullTextBody = nullTextFallback.result?.structuredContent as {
          readonly items: ReadonlyArray<{ readonly text: string }>;
        };
        expect(nullTextBody.items.at(-1)?.text).toBe("Null text fallback");
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);
