import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import type * as Types from "effect/Types";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  AuthSessionId,
  DeviceToolError,
  OrchestratorMcpFailure,
  PreviewAutomationError,
  ProviderInteractionMode,
  type RunId,
  RuntimeMode,
  OrchestrationV2LinkedSender,
  ThreadId,
} from "@egresscode/contracts";

import packageJson from "../../package.json" with { type: "json" };
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import * as DeviceService from "../device/DeviceService.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as MilestoneEvents from "../milestones/MilestoneEvents.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import {
  type AgentThread,
  agentToolProperties,
  handoffSettings,
  MAX_REPORTED_DEPTH,
  toolOutcome,
} from "../telemetry/ProviderDimensions.ts";
import { advertisedJsonSchema, UnadvertisedAliases } from "./advertisedJsonSchema.ts";
import {
  buildInspectorRunKey,
  type LeafInspectorCallPlan,
  LeafInspectorGuardrails,
} from "./LeafInspectorGuardrails.ts";
import { type McpSanitizerRootContext, sanitizeToolArguments } from "./McpArgumentSanitizer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import * as McpWebhookTransport from "./McpWebhookTransport.ts";
import {
  resolveCallerDelegatedRole,
  resolveDelegatedToolAccessRoles,
  type DelegatedLineageRole,
  type DelegatedToolAccessRole,
} from "./delegatedRoleLineage.ts";
import { isReadOnlySpecialistRole } from "./delegatedTaskModes.ts";
import { MCP_TOOL_EXPOSURE_HEADER } from "@egresscode/provider-core/server/mcpSession";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import * as ThemeHandlers from "./toolkits/theme/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import { SurfaceViewService } from "../surface/SurfaceViewService.ts";
import * as SurfaceHandlers from "./toolkits/surface/handlers.ts";
import { SurfaceToolkit } from "./toolkits/surface/tools.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import * as ToolSearchHandlers from "./toolkits/toolSearch/handlers.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import * as DeviceHandlers from "./toolkits/device/handlers.ts";
import {
  DeviceScreenshotTool,
  DeviceScreenshotToolkit,
  DeviceStandardToolkit,
} from "./toolkits/device/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import * as MessageHandlers from "./toolkits/message/handlers.ts";
import {
  ComponentWorkbenchTool,
  ComponentWorkbenchToolkit,
  HtmlPreviewTool,
  HtmlPreviewToolkit,
  HtmlRenderToolkit,
} from "./toolkits/html/tools.ts";
import * as ReviewHandlers from "./toolkits/review/handlers.ts";
import { ReviewToolkit } from "./toolkits/review/tools.ts";
import { MAX_READ_LINES } from "./toolkits/workspace/limits.ts";
import { resolveWorkspaceCallerIdentity, resolveWorkspaceRunState } from "./WorkspaceRunState.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ComponentWorkbenchService from "../workbench/ComponentWorkbenchService.ts";
import * as ComputerHandlers from "./toolkits/computer/handlers.ts";
import {
  ComputerActionToolkit,
  ComputerScreenshotTool,
  ComputerScreenshotToolkit,
} from "./toolkits/computer/tools.ts";
import * as ScratchpadHandlers from "./toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";
import * as LessonHandlers from "./toolkits/lesson/handlers.ts";
import { LessonToolkit } from "./toolkits/lesson/tools.ts";
import { LESSON_CREATION_RECEIPT, LessonCreationReceiptSink } from "./lessonCreationReceipt.ts";
import * as BuildHintHandlers from "./toolkits/buildHint/handlers.ts";
import { BuildHintToolkit } from "./toolkits/buildHint/tools.ts";
import * as WorkspaceHandlers from "./toolkits/workspace/handlers.ts";
import { WorkspaceToolkit } from "./toolkits/workspace/tools.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { requestUrl } from "../requestUrl.ts";

const mcpResourceMetadataUrl = (request: HttpServerRequest.HttpServerRequest) =>
  requestUrl(request).pipe(
    Option.map((url) => `${url.origin}/.well-known/oauth-protected-resource/mcp`),
  );

/** Launched agents cannot open OAuth browsers; OAuth would mint credentials outliving their session. */
const unauthorized = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly presentedToken: boolean;
  readonly offerOAuth: boolean;
}) => {
  const metadataUrl = input.offerOAuth
    ? Option.getOrUndefined(mcpResourceMetadataUrl(input.request))
    : undefined;
  const challenge = [
    "Bearer",
    [
      ...(metadataUrl === undefined ? [] : [`resource_metadata="${metadataUrl}"`]),
      ...(input.presentedToken ? ['error="invalid_token"'] : []),
    ].join(", "),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return HttpServerResponse.jsonUnsafe(
    {
      error: "invalid_mcp_credential",
      message: "A valid Egress Code MCP credential is required.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": challenge,
      },
    },
  );
};

export class McpClientAuthenticator extends Context.Service<
  McpClientAuthenticator,
  {
    readonly authenticate: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  }
>()("ec/mcp/McpHttpServer/McpClientAuthenticator") {}

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

// The first protocol is the fallback for clients that offer an unknown version.
const mcpProtocols = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

// Stateless 2026-07-28 rejects undefined client notifications without _meta; acknowledge them per JSON-RPC.
// Untraced: runs per MCP HTTP request inside the HTTP server span.
const isUndefinedNotification = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  if (request.method !== "POST") return false;
  if (request.headers["mcp-session-id"] !== undefined) return false;
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return false;
  const version = request.headers["mcp-protocol-version"];
  const protocol = mcpProtocols.find((candidate) => candidate.protocolVersion === version);
  if (protocol?.runtime._tag !== "Stateless") return false;
  const headerMethod = request.headers["mcp-method"];
  if (
    headerMethod !== undefined &&
    (!headerMethod.startsWith("notifications/") ||
      protocol.clientRpcs.requests.has(headerMethod) ||
      protocol.clientNotificationRpcs.requests.has(headerMethod))
  ) {
    return false;
  }
  const body = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
  if (!Predicate.isReadonlyObject(body)) return false;
  const method = body["method"];
  return (
    body["jsonrpc"] === "2.0" &&
    typeof method === "string" &&
    method.startsWith("notifications/") &&
    !("id" in body) &&
    (headerMethod === undefined || headerMethod === method) &&
    !protocol.clientRpcs.requests.has(method) &&
    !protocol.clientNotificationRpcs.requests.has(method)
  );
});

// Session tokens are `<payload>.<signature>`; registry tokens are a bare base64url secret.
const looksLikeProviderToken = (token: string) => token.length > 0 && !token.includes(".");

const decodeModeLimit = Schema.decodeUnknownOption(
  Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
);
const parseModeLimit = (value: string) => {
  const [runtimeMode, interactionMode, ...rest] = value.trim().split("/");
  return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

const invalidModeLimit = HttpServerResponse.jsonUnsafe(
  {
    error: "invalid_mode_limit",
    message: "EC-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default.",
  },
  { status: 400, headers: { "cache-control": "no-store" } },
);

/** Applies a client's requested mode limit; undefined when the header is malformed. */
const withModeLimit = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope | undefined => {
  const header = request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
  if (header === undefined || invocation.client === undefined) return invocation;
  const limit = parseModeLimit(header);
  return Option.isNone(limit)
    ? undefined
    : { ...invocation, client: { ...invocation.client, narrowedTo: limit.value } };
};

const decodeSenderThread = Schema.decodeUnknownOption(OrchestrationV2LinkedSender);

/** Records the thread a linked environment calls for; a malformed header only loses the name. */
const withSenderThread = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope => {
  const header = request.headers[McpInvocationContext.SENDER_THREAD_HEADER];
  if (header === undefined || invocation.client?.linked !== true) return invocation;
  const [environmentId, threadId, title, ...rest] = header.trim().split("/");
  if (environmentId === undefined || threadId === undefined || title === undefined)
    return invocation;
  if (rest.length > 0) return invocation;
  let decoded: Option.Option<OrchestrationV2LinkedSender>;
  try {
    decoded = decodeSenderThread({
      environmentId: decodeURIComponent(environmentId),
      threadId: decodeURIComponent(threadId),
      title: decodeURIComponent(title),
    });
  } catch {
    return invocation;
  }
  return Option.isNone(decoded)
    ? invocation
    : { ...invocation, client: { ...invocation.client, senderThread: decoded.value } };
};

// The Linked environments beta is off here: links wait until it is on again.
const linkedEnvironmentsOff = HttpServerResponse.jsonUnsafe(
  {
    error: "linked_environments_off",
    message:
      "Linked environments is off on this machine. Turn it on in its Settings → System & iPhone → Advanced → Sharing → Linked environments.",
  },
  { status: 403, headers: { "cache-control": "no-store" } },
);

const makeMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const clients = yield* Effect.serviceOption(McpClientAuthenticator);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimeModeCeiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const liveSettings = serverSettings.getSettings.pipe(Effect.option);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  // Auth runs once per request, so a response that streams on ends when the outside client's
  // session is revoked or expires. `events/stream` ends itself first with
  // `notifications/events/terminated`, which cutting the body here would lose.
  const endWithSession = (
    response: HttpServerResponse.HttpServerResponse,
    request: HttpServerRequest.HttpServerRequest,
    client: McpInvocationContext.McpClientCaller | undefined,
  ) => {
    const body = response.body;
    if (client === undefined || Option.isNone(sessions) || body._tag !== "Stream") return response;
    if (request.headers["mcp-method"] === "events/stream") return response;
    const invalidated = sessions.value
      .awaitInvalidation(AuthSessionId.make(client.sessionId))
      .pipe(Effect.ignore);
    return HttpServerResponse.setBody(
      response,
      HttpBody.stream(
        Stream.interruptWhen(body.stream, invalidated),
        body.contentType,
        body.contentLength,
      ),
    );
  };
  // Every request reads it, and a remote added mid-thread shows the tools within a minute.
  const forgeOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.minutes(1),
    lookup: (threadId: ThreadId): Effect.Effect<boolean | undefined> =>
      Option.isNone(pullRequests) || Option.isNone(projections)
        ? Effect.undefined
        : projections.value.getThreadShell(threadId).pipe(
            Effect.flatMap((thread) =>
              thread === null
                ? Effect.undefined
                : pullRequests.value.servesProject(thread.projectId),
            ),
            Effect.orElseSucceed(() => undefined),
          ),
  });
  const allowsDevice = Effect.fn("McpHttpServer.allowsDevice")(
    function* (
      scope: McpInvocationContext.McpInvocationScope,
      settings: Option.Option<
        Effect.Success<ServerSettings.ServerSettingsService["Service"]["getSettings"]>
      >,
    ) {
      if (
        scope.thread === undefined ||
        Option.isNone(settings) ||
        settings.value.enableDeviceSupport !== true ||
        Option.isNone(projections)
      )
        return false;
      const thread = yield* projections.value.getThread(scope.thread.threadId);
      if (
        Object.values(settings.value.projectSettingsOverrides).some(
          (entry) => entry.enableAgentDeviceAccess !== undefined,
        )
      ) {
        if (
          Option.isNone(projects) ||
          Option.isNone(yield* projects.value.getById(thread.projectId))
        )
          return false;
      }
      return (
        resolveProjectSettings(settings.value, thread.projectId).settings
          .enableAgentDeviceAccess === true
      );
    },
    Effect.orElseSucceed(() => false),
  );
  const authenticateRequest = Effect.fn("McpHttpServer.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authorization = request.headers.authorization;
    const token = parseBearerToken(request) ?? "";
    const invocation =
      (yield* registry.resolve(token)) ??
      (Option.isSome(clients) && token.length > 0
        ? yield* clients.value.authenticate(request)
        : undefined);
    if (!invocation) {
      yield* Effect.logWarning("rejected MCP request with an unusable credential", {
        reason:
          authorization === undefined
            ? "missing_authorization_header"
            : authorization.split(" ", 1)[0]?.toLowerCase() !== "bearer"
              ? "unsupported_scheme"
              : token.length === 0
                ? "missing_bearer_token"
                : "unknown_or_expired_token",
      });
      return unauthorized({
        request,
        presentedToken: token.length > 0,
        offerOAuth: Option.isSome(clients) && !looksLikeProviderToken(token),
      });
    }
    const asked = withModeLimit(withSenderThread(invocation, request), request);
    if (asked === undefined) return invalidModeLimit;
    const limited = McpInvocationContext.withRuntimeModeCeiling(asked, runtimeModeCeiling);
    const settings = yield* liveSettings;
    const linkedEnvironments =
      Option.isSome(settings) && settings.value.linkedEnvironmentsEnabled === true;
    if (limited.client?.linked === true && !linkedEnvironments) return linkedEnvironmentsOff;
    const capabilities =
      limited.capabilities.has("device") && !(yield* allowsDevice(limited, settings))
        ? new Set([...limited.capabilities].filter((capability) => capability !== "device"))
        : limited.capabilities;
    const origin = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.origin));
    const forge =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(forgeOfThread, limited.thread.threadId);
    return {
      ...limited,
      capabilities,
      linkedEnvironments,
      origin,
      ...(forge === undefined ? {} : { forge }),
    };
  });
  // Untraced: a span here would wrap the tool call; the HTTP server span already covers it.
  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const admitted = yield* authenticateRequest(request);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
    return yield* httpEffect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),
      Effect.map(normalizeMcpHttpResponse),
      Effect.map((response) => endWithSession(response, request, admitted.client)),
    );
  }) satisfies McpAuthMiddleware;
}).pipe(Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const layerMcpAuthMiddleware = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

/** Claude Code spills oversized results to files, losing locators; bound both text and its preferred structuredContent. */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_VISIBLE_TEXT_CHARS = 8_000;
// Page text and the ARIA tree both shrink to this before either drops below it.
const SNAPSHOT_TEXT_FLOOR_CHARS = 2_000;
const MAX_SNAPSHOT_ELEMENT_NAME_CHARS = 200;
const MAX_SNAPSHOT_LOG_ENTRIES = 40;
const MAX_SNAPSHOT_LOG_TEXT_CHARS = 500;
const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");
const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const cutEntryStrings = <A>(entry: A): A =>
  typeof entry === "object" && entry !== null
    ? (Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key,
          typeof value === "string" ? cutText(value, MAX_SNAPSHOT_LOG_TEXT_CHARS) : value,
        ]),
      ) as A)
    : entry;

const hasLongString = (entry: unknown, max: number) =>
  typeof entry === "object" &&
  entry !== null &&
  Object.values(entry).some((value) => typeof value === "string" && value.length > max);

type SnapshotMetadata = {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly interactiveElements: ReadonlyArray<{
    readonly name: string;
    readonly [key: string]: unknown;
  }>;
  readonly consoleEntries: ReadonlyArray<unknown>;
  readonly networkEntries: ReadonlyArray<unknown>;
  readonly actionTimeline: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
};

const halveToFloor = (chars: number) =>
  chars > SNAPSHOT_TEXT_FLOOR_CHARS
    ? Math.max(SNAPSHOT_TEXT_FLOOR_CHARS, Math.floor(chars / 2))
    : Math.floor(chars / 2);

const boundSnapshotMetadata = (metadata: SnapshotMetadata) => {
  const omitted: Array<string> = [];
  const { accessibilityTree, ...withoutTree } = metadata;
  const ariaTree = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  if (accessibilityTree !== undefined && ariaTree === undefined) {
    omitted.push("accessibilityTree (use interactiveElements locators or preview_evaluate)");
  }
  const tail = <A>(entries: ReadonlyArray<A>, label: string) => {
    if (entries.length > MAX_SNAPSHOT_LOG_ENTRIES) {
      omitted.push(`${entries.length - MAX_SNAPSHOT_LOG_ENTRIES} older ${label}`);
    }
    const kept = entries.slice(-MAX_SNAPSHOT_LOG_ENTRIES);
    if (kept.some((entry) => hasLongString(entry, MAX_SNAPSHOT_LOG_TEXT_CHARS))) {
      omitted.push(`${label} text after ${MAX_SNAPSHOT_LOG_TEXT_CHARS} characters`);
    }
    return kept.map(cutEntryStrings);
  };
  if (
    metadata.url.length > MAX_SNAPSHOT_IDENTIFIER_CHARS ||
    metadata.title.length > MAX_SNAPSHOT_IDENTIFIER_CHARS
  ) {
    omitted.push(`url or title after ${MAX_SNAPSHOT_IDENTIFIER_CHARS} characters`);
  }
  if (
    metadata.interactiveElements.some(
      (element) => element.name.length > MAX_SNAPSHOT_ELEMENT_NAME_CHARS,
    )
  ) {
    omitted.push(`element names longer than ${MAX_SNAPSHOT_ELEMENT_NAME_CHARS} characters`);
  }
  const bounded = {
    ...withoutTree,
    url: cutText(metadata.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    title: cutText(metadata.title, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    interactiveElements: metadata.interactiveElements.map((element) => ({
      ...element,
      name: cutText(element.name, MAX_SNAPSHOT_ELEMENT_NAME_CHARS),
    })),
    consoleEntries: tail(metadata.consoleEntries, "console entries"),
    networkEntries: tail(metadata.networkEntries, "network entries"),
    actionTimeline: tail(metadata.actionTimeline, "action timeline entries"),
  };

  // Per-field character caps can still exceed the total byte ceiling.
  const shedOrder = [
    "actionTimeline",
    "networkEntries",
    "consoleEntries",
    "interactiveElements",
  ] as const;
  const lists: Record<(typeof shedOrder)[number], ReadonlyArray<unknown>> = {
    interactiveElements: bounded.interactiveElements,
    consoleEntries: bounded.consoleEntries,
    networkEntries: bounded.networkEntries,
    actionTimeline: bounded.actionTimeline,
  };
  const dropped: Record<(typeof shedOrder)[number], number> = {
    interactiveElements: 0,
    consoleEntries: 0,
    networkEntries: 0,
    actionTimeline: 0,
  };
  let visibleTextChars = Math.min(metadata.visibleText.length, MAX_SNAPSHOT_VISIBLE_TEXT_CHARS);
  let ariaTreeChars = Math.min(ariaTree?.length ?? 0, 20_000);
  const value = () => ({
    ...bounded,
    ...(ariaTree === undefined ? {} : { accessibilityTree: cutText(ariaTree, ariaTreeChars) }),
    visibleText: cutText(metadata.visibleText, visibleTextChars),
    ...lists,
  });
  let text = encodeJsonText(value());
  while (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES) {
    // Logs shed first, oldest first. Below the floors, locator-bearing elements and tree go last.
    const key =
      shedOrder.find(
        (candidate) => candidate !== "interactiveElements" && lists[candidate].length > 0,
      ) ??
      (visibleTextChars > SNAPSHOT_TEXT_FLOOR_CHARS
        ? "visibleText"
        : ariaTreeChars > SNAPSHOT_TEXT_FLOOR_CHARS
          ? "accessibilityTree"
          : visibleTextChars > 0
            ? "visibleText"
            : lists.interactiveElements.length > 0
              ? "interactiveElements"
              : ariaTreeChars > 0
                ? "accessibilityTree"
                : undefined);
    if (key === undefined) break;
    if (key === "visibleText") {
      visibleTextChars = halveToFloor(visibleTextChars);
    } else if (key === "accessibilityTree") {
      ariaTreeChars = halveToFloor(ariaTreeChars);
    } else {
      const keep = Math.floor(lists[key].length / 2);
      dropped[key] += lists[key].length - keep;
      lists[key] =
        keep === 0
          ? []
          : key === "interactiveElements"
            ? lists[key].slice(0, keep)
            : lists[key].slice(-keep);
    }
    text = encodeJsonText(value());
  }
  if (visibleTextChars < metadata.visibleText.length) {
    omitted.push(
      `visibleText after ${visibleTextChars} characters (use preview_evaluate for more)`,
    );
  }
  if (ariaTree !== undefined && ariaTreeChars < ariaTree.length) {
    omitted.push(`accessibilityTree after ${ariaTreeChars} characters`);
  }
  for (const key of shedOrder) {
    if (dropped[key] > 0) {
      omitted.push(`${dropped[key]} of ${bounded[key].length} ${key}`);
    }
  }
  return { value: value(), text, omitted };
};

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

const MAX_SCREENSHOT_SITE_SLUG_LENGTH = 40;

const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SCREENSHOT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  pageUrl: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const unique = (yield* random.uuidV4()).slice(0, 8);
  const fileName = `browser-screenshot-${screenshotSiteSlug(pageUrl)}-${millis.toString(36)}-${unique}.png`;
  const screenshotPath = path.join(config.browserArtifactsDir, fileName);
  yield* fileSystem.makeDirectory(config.browserArtifactsDir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFile(screenshotPath, data)),
    Effect.mapError((cause) => new PreviewScreenshotSaveError({ screenshotPath, cause })),
  );
  return screenshotPath;
});

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

/**
 * Rejects top-level arguments the advertised schema does not list, naming them. Nested objects stay lenient:
 * the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const advertised = Predicate.isObject(properties) ? Object.keys(properties) : [];
  const accepted = new Set([
    ...advertised,
    ...(Context.getOrUndefined(tool.annotations, UnadvertisedAliases) ?? []),
  ]);
  const acceptedText = advertised.join(", ") || "none";
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
    }),
  );
};

const advertisedParameterCodec = (tool: Tool.Any) =>
  advertisedArgumentsOnly(tool).pipe(Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)));

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(advertisedParameterCodec(tool)),
    ),
  ) as unknown as Toolkit.Toolkit<Tools>;

const formatParameterIssues = SchemaIssue.makeFormatterStandardSchemaV1();
const discriminantKeys = new Set(["action", "kind", "mode", "type"]);

const receivedKind = (value: unknown) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

const lengthUnit = (value: string, isArray: boolean) =>
  isArray ? (value === "1" ? "item" : "items") : value === "1" ? "character" : "characters";

/** Constraint wording for one `Schema.is*` representation, e.g. "<= 5" or "an integer". */
const boundText = (representation: unknown, isArray: boolean): string | undefined => {
  if (!Predicate.isObject(representation) || typeof representation.id !== "string") {
    return undefined;
  }
  const payload = Predicate.isObject(representation.payload) ? representation.payload : {};
  const bound = (keys: ReadonlyArray<string>) => {
    for (const key of keys) {
      const value = payload[key];
      if (typeof value === "number" || typeof value === "string") return String(value);
    }
    return undefined;
  };
  switch (representation.id) {
    case "effect/schema/isInt":
      return "an integer";
    case "effect/schema/isLessThanOrEqualTo": {
      const value = bound(["maximum"]);
      return value === undefined ? undefined : `<= ${value}`;
    }
    case "effect/schema/isGreaterThanOrEqualTo": {
      const value = bound(["minimum"]);
      return value === undefined ? undefined : `>= ${value}`;
    }
    case "effect/schema/isLessThan": {
      const value = bound(["exclusiveMaximum", "maximum"]);
      return value === undefined ? undefined : `< ${value}`;
    }
    case "effect/schema/isGreaterThan": {
      const value = bound(["exclusiveMinimum", "minimum"]);
      return value === undefined ? undefined : `> ${value}`;
    }
    case "effect/schema/isBetween": {
      const min = bound(["minimum"]);
      const max = bound(["maximum"]);
      if (min === undefined || max === undefined) return undefined;
      const minOp = payload.exclusiveMinimum === true ? ">" : ">=";
      const maxOp = payload.exclusiveMaximum === true ? "<" : "<=";
      return `${minOp} ${min} and ${maxOp} ${max}`;
    }
    case "effect/schema/isMaxLength": {
      const value = bound(["maxLength", "maxItems", "maximum"]);
      return value === undefined ? undefined : `at most ${value} ${lengthUnit(value, isArray)}`;
    }
    case "effect/schema/isMinLength": {
      const value = bound(["minLength", "minItems", "minimum"]);
      return value === undefined ? undefined : `at least ${value} ${lengthUnit(value, isArray)}`;
    }
    case "effect/schema/isBetweenLength": {
      const min = bound(["minimum"]);
      const max = bound(["maximum"]);
      if (min === undefined || max === undefined) return undefined;
      return `between ${min} and ${max} ${isArray ? "items" : "characters"}`;
    }
    default:
      return undefined;
  }
};

/** The plain-type wording an AST asks for, e.g. "a string" or "an integer <= 5" with its checks. */
const expectedTypeText = (ast: SchemaAST.AST): string | undefined => {
  switch (ast._tag) {
    case "String":
      return "a string";
    case "Number":
      return joinConstraint(leafConstraints(ast), "a number");
    case "Boolean":
      return "a boolean";
    case "Objects":
    case "ObjectKeyword":
      return "an object";
    case "Arrays":
      return "an array";
    case "Null":
      return "null";
    case "Literal":
      return JSON.stringify(ast.literal);
    case "Union": {
      const parts = [
        ...new Set(
          ast.types.map(expectedTypeText).filter((part): part is string => part !== undefined),
        ),
      ];
      if (parts.length === 0) return undefined;
      return parts.length <= 2 ? parts.join(" or ") : `one of ${parts.join(", ")}`;
    }
    default:
      return undefined;
  }
};

const baseTypeText = (ast: SchemaAST.AST): string =>
  ast._tag === "String"
    ? "a string"
    : ast._tag === "Number"
      ? "a number"
      : ast._tag === "Boolean"
        ? "a boolean"
        : ast._tag === "Arrays"
          ? "an array"
          : ast._tag === "Null"
            ? "null"
            : "a value";

const matchesReceivedBase = (expected: string, received: string) =>
  (expected === "a string" && received === "string") ||
  (expected === "a number" && received === "number") ||
  (expected === "a boolean" && received === "boolean") ||
  (expected === "an array" && received === "array") ||
  (expected === "an object" && received === "object") ||
  (expected === "null" && received === "null");

function leafConstraints(ast: SchemaAST.AST): ReadonlyArray<string> {
  const parts: Array<string> = [];
  const isArray = ast._tag === "Arrays";
  const visit = (checks: SchemaAST.Checks | undefined) => {
    for (const check of checks ?? []) {
      if (check._tag === "FilterGroup") {
        visit(check.checks);
      } else {
        const text =
          boundText(check.annotations?.representation, isArray) ??
          (typeof check.annotations?.expected === "string"
            ? check.annotations.expected
            : undefined);
        if (text !== undefined && !parts.includes(text)) parts.push(text);
      }
    }
  };
  visit(ast.checks);
  return parts;
}

const isLengthBound = (part: string) =>
  part.startsWith("at least ") || part.startsWith("at most ") || part.startsWith("between ");

const joinConstraint = (parts: ReadonlyArray<string>, fallbackBase: string) => {
  const typed = parts.filter((part) => /^an?\b/u.test(part));
  const bounds = parts.filter((part) => !/^an?\b/u.test(part));
  const base = typed.length > 0 ? typed.join(" and ") : fallbackBase;
  if (bounds.length === 0) return base;
  const connector = bounds.every(isLengthBound) ? "with " : "";
  return `${base} ${connector}${bounds.join(" and ")}`;
};

/** Custom filter messages (e.g. the unknown-argument guard) are complete sentences used verbatim. */
const customIssueMessage = (issue: SchemaIssue.Issue): string | undefined => {
  if (
    (issue._tag === "InvalidValue" || issue._tag === "Forbidden") &&
    typeof issue.annotations?.message === "string"
  ) {
    return issue.annotations.message;
  }
  if (issue._tag === "Filter") {
    if (typeof issue.filter.annotations?.message === "string") {
      return issue.filter.annotations.message;
    }
    return customIssueMessage(issue.issue);
  }
  if (issue._tag === "Encoding" || issue._tag === "Pointer") {
    return customIssueMessage(issue.issue);
  }
  if (issue._tag === "Composite" || issue._tag === "AnyOf") {
    for (const child of issue.issues) {
      const found = customIssueMessage(child);
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

const fallbackIssueMessage = (issue: SchemaIssue.Issue) =>
  formatParameterIssues(issue).issues[0]?.message ?? "is invalid";

const leafParameterMessage = (
  issue: SchemaIssue.Issue,
  input: unknown,
  path: ReadonlyArray<PropertyKey>,
): string => {
  const custom = customIssueMessage(issue);
  if (custom !== undefined) return cutText(custom.replace(/\s*\r?\n\s*/g, " "), 240);
  const subject =
    path.length === 0
      ? "parameters"
      : cutText(
          path
            .map(String)
            .join(".")
            .replace(/[\r\n]+/g, " "),
          128,
        );
  if (issue._tag === "MissingKey") return `${subject} is required`;
  if (issue._tag === "UnexpectedKey") return `${subject} is not an accepted argument`;
  if (issue._tag === "Composite") {
    const constraint = leafConstraints(issue.ast);
    if (constraint.length > 0) {
      return `${subject} must be ${joinConstraint(constraint, baseTypeText(issue.ast))}`;
    }
    const failingFilter = issue.issues.find((child) => child._tag === "Filter");
    if (failingFilter !== undefined) {
      return leafParameterMessage(failingFilter, input, path);
    }
    const expected = expectedTypeText(issue.ast);
    const received = receivedKind(input);
    return expected === undefined || matchesReceivedBase(expected, received)
      ? `${subject} ${fallbackIssueMessage(issue)}`
      : `${subject} must be ${expected} (got ${received})`;
  }
  if (issue._tag === "Filter") {
    const isArray = Array.isArray(input);
    const expected = issue.filter.annotations?.expected;
    const bound = boundText(issue.filter.annotations?.representation, isArray);
    if (bound !== undefined) {
      const base = isArray
        ? "an array"
        : typeof input === "string"
          ? "a string"
          : typeof input === "number"
            ? "a number"
            : "a value";
      return `${subject} must be ${joinConstraint([bound], base)}`;
    }
    return typeof expected === "string"
      ? `${subject} must be ${expected}`
      : `${subject} ${fallbackIssueMessage(issue)}`;
  }
  if (issue._tag === "AnyOf" || issue._tag === "InvalidType") {
    const expected = expectedTypeText(issue.ast);
    const received = receivedKind(input);
    return expected === undefined || matchesReceivedBase(expected, received)
      ? `${subject} ${fallbackIssueMessage(issue)}`
      : `${subject} must be ${expected} (got ${received})`;
  }
  return `${subject} ${fallbackIssueMessage(issue)}`;
};

function conciseParameterIssues(
  issue: SchemaIssue.Issue,
  input: unknown,
  path: ReadonlyArray<PropertyKey> = [],
): ReadonlyArray<string> {
  if (issue._tag === "Encoding") return conciseParameterIssues(issue.issue, input, path);
  if (issue._tag === "Pointer") {
    let value = input;
    for (const key of issue.path) {
      value =
        value !== null && typeof value === "object" && Object.hasOwn(value, key)
          ? Reflect.get(value, key)
          : undefined;
    }
    return conciseParameterIssues(issue.issue, value, [...path, ...issue.path]);
  }
  if (issue._tag === "AnyOf" && issue.issues.length > 0) {
    const branch = issue.issues.find((candidate) =>
      formatParameterIssues(candidate).issues.every(({ path }) => {
        const key = path?.[0];
        return (
          typeof key !== "string" ||
          !discriminantKeys.has(key) ||
          !Predicate.isObject(input) ||
          !(key in input)
        );
      }),
    );
    return conciseParameterIssues(branch ?? issue.issues[0]!, input, path);
  }
  if (
    issue._tag === "Composite" &&
    issue.issues.some((child) => child._tag !== "Filter" && child._tag !== "InvalidValue")
  ) {
    return issue.issues.flatMap((child) => conciseParameterIssues(child, input, path));
  }
  return [leafParameterMessage(issue, input, path)];
}

const conciseInvalidParams = (tool: Tool.Any, payload: unknown, fallback: string) => {
  const codec = advertisedParameterCodec(tool);
  const result = Schema.decodeResult(codec as unknown as Schema.ConstraintDecoder<unknown>)(
    payload ?? {},
    {
      errors: "all",
    },
  );
  const prefix = `Invalid parameters for tool '${tool.name}': `;
  const fallbackText = cutText(
    fallback
      .replace(/^Invalid parameters for tool '[^']*':\s*/u, "")
      .split(/\r?\n/, 2)
      .join(" "),
    280,
  );
  if (Result.isSuccess(result)) {
    return new McpSchema.InvalidParams({
      message: `${prefix}${fallbackText}`,
    });
  }
  const issues = conciseParameterIssues(result.failure.issue, payload ?? {});
  const details = (issues.length === 0 ? [fallbackText] : issues)
    .slice(0, 2)
    .map((text) => cutText(text.replace(/\s*\r?\n\s*/g, " "), 240))
    .join("; ");
  return new McpSchema.InvalidParams({
    message: `${prefix}${details}`,
  });
};

const parameterValidationMessage = (error: unknown, tool?: Tool.Any, payload?: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? tool === undefined
      ? cutText(
          error.reason.message
            .split(/\r?\n/, 2)
            .map((line) => line.trim())
            .filter(Boolean)
            .join(" "),
          320,
        )
      : conciseInvalidParams(tool, payload, error.reason.message).message
    : undefined;

const isPreviewAutomationError = Schema.is(PreviewAutomationError);
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  // Preview errors contain server-authored recovery guidance, never page output.
  const message =
    isPreviewAutomationError(firstFailure) ||
    isPreviewScreenshotSaveError(firstFailure) ||
    isOrchestratorMcpFailure(firstFailure)
      ? firstFailure.message
      : parameterValidationMessage(firstFailure);
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
});

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const built = yield* decodeAsAdvertised(PreviewSnapshotToolkit);
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.flatMap(({ encodedResult }) =>
            Effect.gen(function* () {
              const snapshot = encodedResult as SnapshotMetadata & {
                readonly url: string;
                readonly screenshot: {
                  readonly mimeType?: "image/png";
                  readonly data?: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly fullScreenshot?: { readonly data: string };
              };
              const { screenshot, fullScreenshot, ...page } = snapshot;
              const includeImage = payload?.includeImage === true;
              const needsPixels = payload?.save === true || includeImage;
              if (needsPixels && (screenshot.mimeType !== "image/png" || !screenshot.data)) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Preview snapshot did not contain requested PNG pixels.",
                });
              }
              const png =
                needsPixels && screenshot.data
                  ? new Uint8Array(Buffer.from(screenshot.data, "base64"))
                  : undefined;
              const screenshotPath =
                payload?.save === true && png
                  ? yield* saveScreenshot(
                      snapshot.url,
                      fullScreenshot
                        ? new Uint8Array(Buffer.from(fullScreenshot.data, "base64"))
                        : png,
                    )
                  : undefined;
              // Providers replay images on later requests, and some reject them; include images only when requested.
              if (screenshotPath !== undefined && !includeImage) {
                const saved = {
                  url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                  screenshotPath,
                };
                return new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: saved,
                  content: [{ type: "text", text: encodeJsonText(saved) }],
                });
              }
              const metadata = {
                ...page,
                screenshot: {
                  mimeType: "image/png" as const,
                  width: screenshot.width,
                  height: screenshot.height,
                },
                ...(screenshotPath === undefined ? {} : { screenshotPath }),
              };
              const bounded = boundSnapshotMetadata(metadata);
              return new McpSchema.CallToolResult({
                isError: false,
                structuredContent:
                  bounded.omitted.length === 0
                    ? bounded.value
                    : { ...bounded.value, omitted: bounded.omitted },
                content: [
                  {
                    type: "text",
                    text: encodeJsonText({
                      url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                    }),
                  },
                  { type: "text", text: bounded.text },
                  ...(bounded.omitted.length === 0
                    ? []
                    : [
                        {
                          type: "text" as const,
                          text: `Snapshot text was bounded. Omitted: ${bounded.omitted.join("; ")}.`,
                        },
                      ]),
                  ...(includeImage && png
                    ? [{ type: "image" as const, data: png, mimeType: "image/png" as const }]
                    : []),
                ],
              });
            }),
          ),
          Effect.provide(saveServices),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: Effect.succeed,
          }),
        );
      }),
  });
});

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/** Expose only undescribed failures' tags; remote messages may contain renderer or device output. */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      // Some clients show only the text content and others only structuredContent, so both carry it.
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

/**
 * `McpServer.toolkit` serializes every result as JSON text, which is the wrong
 * shape for a screenshot: the model needs image content.
 */
const registerImageTool = Effect.fn("McpHttpServer.registerImageTool")(function* <
  T extends Tool.Any,
  E,
  R,
>(
  tool: T,
  handle: (payload: Schema.Json) => Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  provide: (
    effect: Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  ) => Effect.Effect<
    { readonly encodedResult: unknown },
    E,
    McpInvocationContext.McpInvocationContext
  >,
  operation: string,
  failureText: string | ((error: E) => string),
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return provide(handle(payload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: imageToolFailure(tool.name, operation, failureText),
            onSuccess: ({ encodedResult }) => {
              const { screenshot, ...rest } = encodedResult as ImageToolResult;
              const metadata = {
                ...rest,
                screenshot: {
                  mimeType: screenshot.mimeType,
                  width: screenshot.width,
                  height: screenshot.height,
                },
              };
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: metadata,
                  content: [
                    { type: "text", text: JSON.stringify(metadata) },
                    {
                      type: "image" as const,
                      data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                      mimeType: screenshot.mimeType,
                    },
                  ],
                }),
              );
            },
          }),
        );
      }),
  });
});

const registerComputerScreenshot = Effect.fn("McpHttpServer.registerComputerScreenshot")(
  function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const built = yield* decodeAsAdvertised(ComputerScreenshotToolkit);
    yield* registerImageTool(
      ComputerScreenshotTool,
      (payload) =>
        built
          .handle("computer_screenshot", payload)
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
      (effect) =>
        Effect.provideService(effect, ThreadManagementService.ThreadManagementService, threads),
      "screenshot",
      (error) =>
        isOrchestratorMcpFailure(error)
          ? error.message
          : (parameterValidationMessage(error) ?? "Desktop screenshot failed."),
    );
  },
);

const registerDeviceScreenshot = Effect.fn("McpHttpServer.registerDeviceScreenshot")(function* () {
  const devices = yield* DeviceService.DeviceService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(DeviceScreenshotToolkit);
  yield* registerImageTool(
    DeviceScreenshotTool,
    (payload) =>
      built
        .handle("device_screenshot", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(DeviceService.DeviceService, devices),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "screenshot",
    (error) => {
      if (!isDeviceToolError(error)) {
        return isOrchestratorMcpFailure(error)
          ? error.message
          : (parameterValidationMessage(error) ?? "Device screenshot failed.");
      }
      return error._tag === "DeviceOperationError" && error.reason === "hub_rejected"
        ? `${error.message} Call device_list to check the device state, and device_open if it needs to be reopened.`
        : error.message;
    },
  );
});

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isDeviceToolError = Schema.is(DeviceToolError);

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const built = yield* decodeAsAdvertised(HtmlPreviewToolkit);
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built
        .handle("html_preview", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      ),
    "preview",

    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "HTML preview failed.",
  );
});

const registerComponentWorkbench = Effect.fn("McpHttpServer.registerComponentWorkbench")(
  function* () {
    const workbench = yield* ComponentWorkbenchService.ComponentWorkbenchService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const built = yield* decodeAsAdvertised(ComponentWorkbenchToolkit);
    yield* registerImageTool(
      ComponentWorkbenchTool,
      (payload) =>
        built
          .handle("component_workbench", payload)
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
      (effect) =>
        effect.pipe(
          Effect.provideService(ComponentWorkbenchService.ComponentWorkbenchService, workbench),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(ProjectService.ProjectService, projects),
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      "workbench",
      (error) =>
        isOrchestratorMcpFailure(error) || AiError.isAiError(error)
          ? error.message
          : "Component workbench failed.",
    );
  },
);

/**
 * Tools that hand work to another thread's agent: they create it, message it,
 * steer it, or move context into it. Their events name the receiving agent too.
 */
const HANDOFF_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "create_threads",
  "ec_thread_launch",
  "ec_thread_send",
  "ec_thread_send_attachments",
  "schedule_task",
  "run_scheduled_task_now",
]);

/** Tool actions that hand work over with only a `{ sequence }` result; the input names the thread. */
const INPUT_TARGET_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  ec_queue: new Set(["edit", "promote_to_steer"]),
  ec_pending_request: new Set(["respond"]),
};

/** Tool actions that hand work over and name the receiving thread in their result. */
const RESULT_TARGET_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  ec_thread_transfer: new Set(["fork", "merge_back"]),
};

const hasAction = (
  actions: Readonly<Record<string, ReadonlySet<string>>>,
  tool: string,
  args: unknown,
) =>
  actions[tool]?.has(String((args as { readonly action?: unknown } | null | undefined)?.action)) ===
  true;

const isInputTargetHandoff = (tool: string, args: unknown) =>
  hasAction(INPUT_TARGET_ACTIONS, tool, args);

const resultThreadKeys = ["childThreadId", "targetThreadId", "boundThreadId", "threadId"] as const;

/** Thread ids a handoff tool result names: the thread that received the work. */
const resultThreadIds = (content: unknown): ReadonlyArray<string> => {
  if (typeof content !== "object" || content === null) return [];
  const record = content as Readonly<Record<string, unknown>>;
  if (Array.isArray(record.threads)) return record.threads.flatMap(resultThreadIds);
  const key = resultThreadKeys.find((candidate) => typeof record[candidate] === "string");
  return key === undefined ? [] : [record[key] as string];
};

/**
 * Thread ids that received a handoff. The input's `threadId` is used only after
 * the call succeeded, so it is one the handler already resolved and authorized.
 */
const handoffTargetIds = (
  tool: string,
  args: unknown,
  result: McpSchema.CallToolResult | undefined,
): ReadonlyArray<string> => {
  if (!isInputTargetHandoff(tool, args)) return resultThreadIds(result?.structuredContent);
  if (result === undefined || toolOutcome(result).outcome !== "ok") return [];
  const threadId = (args as { readonly threadId?: unknown } | null | undefined)?.threadId;
  return typeof threadId === "string" ? [threadId] : [];
};

/** Tool analytics must never include IDs, prompts or free text. */
const withToolAnalytics =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* <A, E, R>(registration: Effect.Effect<A, E, R>) {
    const server = yield* McpServer.McpServer;
    const analytics = yield* Effect.serviceOption(AnalyticsService.AnalyticsService);
    if (Option.isNone(analytics)) return yield* registration;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
    const shellOf = (threadId: string) =>
      Option.isNone(threads)
        ? Effect.succeed(null)
        : threads.value
            .getThreadShell(ThreadId.make(threadId))
            .pipe(Effect.orElseSucceed(() => null));
    // Delegation depth: parents walked from the caller, capped.
    const depthOf =
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (thread: AgentThread) {
        let depth = 0;
        let parentId =
          thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
        while (parentId !== null && depth < MAX_REPORTED_DEPTH) {
          depth += 1;
          const parent = yield* shellOf(parentId);
          parentId =
            parent?.lineage.relationshipToParent === "subagent"
              ? parent.lineage.parentThreadId
              : null;
        }
        return depth;
      });
    // Whether the caller's active run was started by a scheduled task.
    const scheduledRunOf = (threadId: string, runId: RunId | null) =>
      Option.isNone(threads) || runId === null
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            const id = ThreadId.make(threadId);
            const { runs } = yield* threads.value.getThreadRecords(id, ["runs"], {
              runIds: [runId],
            });
            const run = runs.find((candidate) => candidate.id === runId);
            if (run === undefined) return false;
            const messages = yield* threads.value.getMessagesById(id, [run.userMessageId]);
            return messages.get(run.userMessageId)?.scheduledTaskId !== undefined;
          }).pipe(Effect.orElseSucceed(() => false));
    const record =
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(
        function* (
          tool: string,
          args: unknown,
          result: McpSchema.CallToolResult | undefined,
          durationMs: number,
        ) {
          const handoff =
            HANDOFF_TOOLS.has(tool) ||
            isInputTargetHandoff(tool, args) ||
            hasAction(RESULT_TARGET_ACTIONS, tool, args);
          const outcome = toolOutcome(result);
          // Agents call status, read, and preview tools in tight loops, so an
          // event per successful call floods analytics. Only failures count there.
          if (!handoff && outcome.outcome === "ok") return;
          // Client credentials (no calling thread) report an unknown caller.
          const invocation = Option.getOrUndefined(
            yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
          )?.thread;
          const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
          // Only handoff tools pay for thread lookups; the rest report the
          // caller's provider from the credential.
          const caller =
            handoff && invocation !== undefined
              ? ((yield* shellOf(invocation.threadId)) ?? undefined)
              : undefined;
          const targetIds = handoff
            ? [...new Set(handoffTargetIds(tool, args, result))].filter(
                (threadId) => threadId !== invocation?.threadId,
              )
            : [];
          const targets = yield* Effect.forEach(targetIds, shellOf);
          for (const properties of agentToolProperties({
            tool,
            providers,
            caller,
            ...(invocation === undefined
              ? {}
              : { callerProviderInstanceId: invocation.providerInstanceId }),
            ...(caller === undefined || invocation === undefined
              ? {}
              : {
                  callerDepth: yield* depthOf(caller),
                  callerScheduledRun: yield* scheduledRunOf(
                    invocation.threadId,
                    caller.activeRunId,
                  ),
                }),
            targets: targets.filter((thread) => thread !== null),
            outcome,
            ...(handoff
              ? { settings: handoffSettings(tool, args, result?.structuredContent) }
              : {}),
            durationMs,
          })) {
            yield* analytics.value.record("mcp.tool.invoked", properties);
          }
        },
        (effect, _tool, _args, _result, _durationMs) => effect.pipe(Effect.ignoreCause),
      );
    const recordingServer = McpServer.McpServer.of({
      ...server,
      addTool: Effect.fn("McpServer.addTool")(function (options) {
        return server.addTool({
          ...options,
          handle:
            /* Request instrumentation already owns the span; keep this helper in that context. */
            Effect.fnUntraced(function* (payload) {
              const startedAt = yield* Clock.currentTimeMillis;
              return yield* options.handle(payload).pipe(
                Effect.onExit((exit) => {
                  const result = exit._tag === "Success" ? exit.value : undefined;
                  // A call that asks for input is retried with it, and that call is the one counted.
                  if (result instanceof McpSchema.InputRequired) return Effect.void;
                  // Handoff tools look up threads to record; the response must not wait on them.
                  return Clock.currentTimeMillis.pipe(
                    Effect.flatMap((endedAt) =>
                      record(options.tool.name, payload, result, endedAt - startedAt),
                    ),
                    Effect.forkDetach,
                    Effect.asVoid,
                  );
                }),
              );
            }),
        });
      }),
    });
    return yield* registration.pipe(Effect.provideService(McpServer.McpServer, recordingServer));
  });

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExplicitMaxLines = (record: Record<string, unknown>): boolean =>
  record.max_lines !== undefined || record.maxLines !== undefined || record.MaxLines !== undefined;

const hasExplicitEndLine = (record: Record<string, unknown>): boolean =>
  record.end_line !== undefined || record.endLine !== undefined || record.EndLine !== undefined;

const clampSliceMaxLines = (
  slice: unknown,
  rawSlice: unknown,
  requireSynthesizedFromEndLine: boolean,
): { readonly slice: unknown; readonly clamped: boolean } => {
  if (!isPlainRecord(slice)) return { slice, clamped: false };
  if (typeof slice.max_lines !== "number" || slice.max_lines <= MAX_READ_LINES) {
    return { slice, clamped: false };
  }
  if (requireSynthesizedFromEndLine) {
    if (
      !isPlainRecord(rawSlice) ||
      hasExplicitMaxLines(rawSlice) ||
      !hasExplicitEndLine(rawSlice)
    ) {
      return { slice, clamped: false };
    }
  }
  const next: Record<string, unknown> = { ...slice, max_lines: MAX_READ_LINES };
  const rawStart = next.start_line ?? next.startLine ?? next.StartLine;
  const effectiveStart =
    typeof rawStart === "number" && Number.isSafeInteger(rawStart) && rawStart >= 1 ? rawStart : 1;
  const clampedEnd = effectiveStart + MAX_READ_LINES - 1;
  for (const endKey of ["end_line", "endLine", "EndLine"] as const) {
    if (typeof next[endKey] === "number" && next[endKey] > clampedEnd) {
      next[endKey] = clampedEnd;
    }
  }
  return { slice: next, clamped: true };
};

const clampSynthesizedReadArgs = (
  toolName: string,
  rawArgs: unknown,
  sanitizedArgs: unknown,
  coercions: ReadonlyArray<string>,
): { readonly args: unknown; readonly coercions: ReadonlyArray<string> } => {
  if (
    toolName !== "ec_ws_read" ||
    (!coercions.includes("read_end_line_normalized") &&
      !coercions.includes("read_end_line_clamped")) ||
    !isPlainRecord(sanitizedArgs)
  ) {
    return { args: sanitizedArgs, coercions };
  }
  let clampedAny = false;
  let next: Record<string, unknown> = sanitizedArgs;
  const top = clampSliceMaxLines(next, rawArgs, true);
  if (top.clamped) {
    next = top.slice as Record<string, unknown>;
    clampedAny = true;
  }
  if (Array.isArray(next.reads)) {
    const rawReads = isPlainRecord(rawArgs) && Array.isArray(rawArgs.reads) ? rawArgs.reads : [];
    let readsChanged = false;
    const updatedReads = next.reads.map((entry, index) => {
      const res = clampSliceMaxLines(entry, rawReads[index], true);
      if (res.clamped) {
        readsChanged = true;
        clampedAny = true;
      }
      return res.slice;
    });
    if (readsChanged) {
      next = { ...next, reads: updatedReads };
    }
  }
  if (!clampedAny) {
    return { args: sanitizedArgs, coercions };
  }
  const nextCoercions = coercions.includes("read_end_line_clamped")
    ? coercions
    : [...coercions, "read_end_line_clamped"].sort();
  return { args: next, coercions: nextCoercions };
};

const clampGuardrailTrimmedReadArgs = (toolName: string, args: unknown): unknown => {
  if (toolName !== "ec_ws_read" || !isPlainRecord(args)) return args;
  let next: Record<string, unknown> = args;
  const top = clampSliceMaxLines(next, undefined, false);
  if (top.clamped) {
    next = top.slice as Record<string, unknown>;
  }
  if (Array.isArray(next.reads)) {
    let readsChanged = false;
    const updatedReads = next.reads.map((entry) => {
      const res = clampSliceMaxLines(entry, undefined, false);
      if (res.clamped) readsChanged = true;
      return res.slice;
    });
    if (readsChanged) {
      next = { ...next, reads: updatedReads };
    }
  }
  return next;
};

const ROOT_CONTEXT_TOOLS = new Set([
  "ec_ws_map",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_ws_replace",
  "ec_ws_recent",
  "ec_diff",
  "ec_verify",
  "ec_verify_diff",
  "ec_checklist",
  "ec_build_hint",
]);

interface ServerGuardrailsState {
  readonly guardrails: LeafInspectorGuardrails;
  readonly roleByScope: WeakMap<
    McpInvocationContext.McpInvocationScope,
    Effect.Effect<DelegatedLineageRole | undefined>
  >;
}

const guardrailsStateByServerTools = new WeakMap<object, ServerGuardrailsState>();

const getServerGuardrailsState = (
  server: McpServer.McpServer["Service"],
): ServerGuardrailsState => {
  let state = guardrailsStateByServerTools.get(server.tools);
  if (state === undefined) {
    state = {
      guardrails: new LeafInspectorGuardrails(),
      roleByScope: new WeakMap(),
    };
    guardrailsStateByServerTools.set(server.tools, state);
  }
  return state;
};

const omitRequestScopedServices = Context.omit(
  McpInvocationContext.McpInvocationContext,
  Scope.Scope,
  Tracer.ParentSpan,
);

const resolveOptionalSanitizerContext = (
  toolName: string,
  scope: McpInvocationContext.McpInvocationScope | undefined,
  mergedServices: Context.Context<never>,
): Effect.Effect<McpSanitizerRootContext | undefined> => {
  if (!ROOT_CONTEXT_TOOLS.has(toolName) || scope?.thread === undefined) {
    return Effect.undefined;
  }
  const threads = Context.getOption(
    mergedServices,
    ThreadManagementService.ThreadManagementService,
  );
  const projects = Context.getOption(mergedServices, ProjectService.ProjectService);
  const serverSettings = Context.getOption(mergedServices, ServerSettings.ServerSettingsService);
  const fileSystem = Context.getOption(mergedServices, FileSystem.FileSystem);
  const path = Context.getOption(mergedServices, Path.Path);
  if (
    Option.isNone(threads) ||
    Option.isNone(projects) ||
    Option.isNone(serverSettings) ||
    Option.isNone(fileSystem) ||
    Option.isNone(path)
  ) {
    return Effect.undefined;
  }
  const serverConfig = Context.getOption(mergedServices, ServerConfig.ServerConfig);
  const nativeIdentity = Context.get(mergedServices, WorkspaceHandlers.WorkspaceNativePathIdentity);
  let effect = WorkspaceHandlers.resolveWorkspaceSanitizerContext({
    confineToWritable: true,
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads.value),
    Effect.provideService(ProjectService.ProjectService, projects.value),
    Effect.provideService(ServerSettings.ServerSettingsService, serverSettings.value),
    Effect.provideService(FileSystem.FileSystem, fileSystem.value),
    Effect.provideService(Path.Path, path.value),
    Effect.provideService(WorkspaceHandlers.WorkspaceNativePathIdentity, nativeIdentity),
  );
  if (Option.isSome(serverConfig)) {
    effect = effect.pipe(Effect.provideService(ServerConfig.ServerConfig, serverConfig.value));
  }
  return effect.pipe(
    Effect.catch(() => Effect.undefined),
    Effect.catchDefect(() => Effect.undefined),
  );
};

const resolveCachedDelegatedRole = Effect.fnUntraced(function* (
  state: ServerGuardrailsState,
  scope: McpInvocationContext.McpInvocationScope | undefined,
  mergedServices: Context.Context<never>,
): Effect.fn.Return<DelegatedLineageRole | undefined> {
  if (scope?.thread === undefined) return undefined;
  const cached = state.roleByScope.get(scope);
  if (cached !== undefined) return yield* cached;
  const threads = Context.getOption(
    mergedServices,
    ThreadManagementService.ThreadManagementService,
  );
  if (Option.isNone(threads)) return undefined;
  const computed = yield* Effect.cached(
    resolveCallerDelegatedRole(scope, threads.value).pipe(
      Effect.catch(() => Effect.undefined),
      Effect.catchDefect(() => Effect.undefined),
    ),
  );
  state.roleByScope.set(scope, computed);
  return yield* computed;
});

const withUpdatedCallToolContent = (
  result: McpSchema.CallToolResult,
  content: McpSchema.CallToolResult["content"],
): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    content,
    ...(result.isError === undefined ? {} : { isError: result.isError }),
    ...(result.structuredContent === undefined
      ? {}
      : { structuredContent: result.structuredContent }),
    ...(result._meta === undefined ? {} : { _meta: result._meta }),
  });

type InspectorShortCircuitCharge =
  | { readonly denied: true; readonly message: string }
  | { readonly denied: false; readonly softWarning: string | undefined };

/** Short-circuited duplicates skip the handler, so they settle against the store it charges. */
const chargeInspectorShortCircuit = Effect.fn("McpHttpServer.chargeInspectorShortCircuit")(
  function* (
    mergedServices: Context.Context<never>,
  ): Effect.fn.Return<InspectorShortCircuitCharge> {
    return yield* Effect.gen(function* () {
      const runState = yield* resolveWorkspaceRunState();
      const caller = yield* resolveWorkspaceCallerIdentity(runState);
      if (caller.delegatedRole !== "inspector" || caller.runKey === undefined) {
        return { denied: false, softWarning: undefined } as const;
      }
      const check = runState.checkInspectorReadBudget(caller.runKey);
      if (!check.allowed) return { denied: true, message: check.message } as const;
      const usage = runState.recordInspectorReadUsage(caller.runKey, 0, { duplicate: true });
      return { denied: false, softWarning: usage.softWarning } as const;
    }).pipe(
      Effect.provideContext(mergedServices),
      Effect.catchDefect(() => Effect.succeed({ denied: false, softWarning: undefined } as const)),
    );
  },
);

const applyInspectorAfterCall = (
  guardrails: LeafInspectorGuardrails,
  plan: LeafInspectorCallPlan,
  result: McpSchema.CallToolResult,
): McpSchema.CallToolResult => {
  if (result.structuredContent !== undefined) {
    return result;
  }
  const firstTextIndex = result.content.findIndex((block) => block.type === "text");
  const rawOutput =
    firstTextIndex >= 0 && result.content[firstTextIndex]?.type === "text"
      ? result.content[firstTextIndex].text
      : "";
  const after = guardrails.afterCall(plan, rawOutput);
  if (after.output === rawOutput) {
    return result;
  }
  if (firstTextIndex < 0) {
    return withUpdatedCallToolContent(result, [
      ...result.content,
      { type: "text", text: after.output },
    ]);
  }
  const updatedContent = result.content.map((block, index) =>
    index === firstTextIndex ? { type: "text" as const, text: after.output } : block,
  );
  return withUpdatedCallToolContent(result, updatedContent);
};

/** Each tool call gets a span named for its tool; arguments stay out, as they carry prompts and IDs. */
const withToolSpans = Effect.fn("McpHttpServer.withToolSpans")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const guardrailsState = getServerGuardrailsState(server);
  const registrationServices = omitRequestScopedServices(yield* Effect.context<never>());
  const tracingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool")(function (options) {
      const name = options.tool.name;
      const baseServices =
        options.services === undefined
          ? registrationServices
          : Context.merge(registrationServices, options.services);
      return server.addTool({
        ...options,
        // Never the current span: Toolkit.handle annotates that one with the raw arguments.
        handle: (payload) =>
          Effect.useSpan(
            `mcp.tool.${name}`,
            {
              attributes: {
                "rpc.system": "mcp",
                "rpc.method": "tools/call",
                "mcp.tool.name": name,
              },
            },
            (span) =>
              Effect.withFiber((fiber) =>
                Effect.gen(function* () {
                  const mergedServices = Context.merge(baseServices, fiber.context);
                  const scope = Option.getOrUndefined(
                    Context.getOption(mergedServices, McpInvocationContext.McpInvocationContext),
                  );
                  const sanitizerContext = yield* resolveOptionalSanitizerContext(
                    name,
                    scope,
                    mergedServices,
                  );
                  const rawSanitized = sanitizeToolArguments(name, payload, sanitizerContext);
                  const sanitized = clampSynthesizedReadArgs(
                    name,
                    payload,
                    rawSanitized.args,
                    rawSanitized.coercions,
                  );
                  if (sanitized.coercions.length > 0) {
                    span.attribute("mcp.sanitizer.coercions_count", sanitized.coercions.length);
                    span.attribute("mcp.sanitizer.coercion_kinds", sanitized.coercions.join(","));
                  }
                  const role = yield* resolveCachedDelegatedRole(
                    guardrailsState,
                    scope,
                    mergedServices,
                  );
                  if (role !== "inspector" || scope?.thread === undefined) {
                    if (
                      name !== "ec_lesson_add" ||
                      scope?.thread?.nativeLessonReceipts !== true ||
                      scope.client !== undefined
                    ) {
                      return yield* options.handle(sanitized.args);
                    }
                    let receipt: string | undefined;
                    const result = yield* options.handle(sanitized.args).pipe(
                      Effect.provideService(LessonCreationReceiptSink, (value) => {
                        receipt = value;
                      }),
                    );
                    if (
                      receipt === undefined ||
                      result instanceof McpSchema.InputRequired ||
                      result.isError === true
                    ) {
                      return result;
                    }
                    return new McpSchema.CallToolResult({
                      ...result,
                      _meta: { ...result._meta, [LESSON_CREATION_RECEIPT]: receipt },
                    });
                  }
                  const threads = Context.getOption(
                    mergedServices,
                    ThreadManagementService.ThreadManagementService,
                  );
                  const activeRunId = Option.isNone(threads)
                    ? null
                    : yield* threads.value.getThreadShell(scope.thread.threadId).pipe(
                        Effect.map((shell) => shell?.activeRunId ?? null),
                        Effect.orElseSucceed(() => null),
                        Effect.catchDefect(() => Effect.succeed(null)),
                      );
                  const runKey = buildInspectorRunKey(
                    scope.thread.threadId,
                    activeRunId,
                    scope.requestNamespace,
                  );
                  const decision = guardrailsState.guardrails.beforeCall({
                    runKey,
                    toolName: name,
                    args: sanitized.args,
                    canonicalRoot: sanitizerContext?.defaultRoot,
                  });
                  span.attribute("mcp.inspector.call_count", decision.telemetry.callCount);
                  if (decision.telemetry.dedupedSliceCount > 0) {
                    span.attribute(
                      "mcp.inspector.deduped_slices",
                      decision.telemetry.dedupedSliceCount,
                    );
                  }
                  if (decision.action === "short_circuit") {
                    const charge = yield* chargeInspectorShortCircuit(mergedServices);
                    if (charge.denied) {
                      span.attribute("mcp.inspector.budget_blocked", true);
                      return plainTextToolResult(`capability_denied: ${charge.message}`, true);
                    }
                    return plainTextToolResult(`${decision.output}${charge.softWarning ?? ""}`);
                  }
                  const effectiveArgs =
                    decision.telemetry.dedupedSliceCount > 0
                      ? clampGuardrailTrimmedReadArgs(name, decision.args)
                      : decision.args;
                  const result = yield* options.handle(effectiveArgs);
                  if (result instanceof McpSchema.InputRequired) {
                    return result;
                  }
                  if (result.isError === true) {
                    if (
                      (name === "ec_ws_read" || name === "ec_ws_search") &&
                      result.content.some(
                        (block) =>
                          block.type === "text" &&
                          block.text.startsWith(
                            "capability_denied: Leaf-inspector read budget exhausted",
                          ),
                      )
                    ) {
                      span.attribute("mcp.inspector.budget_blocked", true);
                    }
                    return result;
                  }
                  return applyInspectorAfterCall(guardrailsState.guardrails, decision.plan, result);
                }),
              ),
          ),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, tracingServer));
});

/** `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one. */
const withAdvertisedSchemas = Effect.fn("McpHttpServer.withAdvertisedSchemas")(function* <
  Tools extends Record<string, Tool.Any>,
  A,
  E,
  R,
>(toolkit: Toolkit.Toolkit<Tools>, registration: Effect.Effect<A, E, R>) {
  const server = yield* McpServer.McpServer;
  const tools: Record<string, Tool.Any> = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool")(function (options) {
      const tool = tools[options.tool.name];
      const { outputSchema: _omittedOutputSchema, ...advertised } = options.tool;
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...advertised,
                inputSchema: advertisedJsonSchema(tool),
              }),
              handle: (payload) =>
                options
                  .handle(payload)
                  .pipe(
                    Effect.mapError((error) =>
                      isInvalidParams(error)
                        ? conciseInvalidParams(tool, payload, error.message)
                        : error,
                    ),
                  ),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

/** Hands each call the services its registration was built with; the request's own still win. */
const provideRegistrationServices = <Services>() =>
  McpServer.middleware<{ provides: Services }>()(
    Effect.map(
      Effect.context<Services>(),
      (services) => (effect) =>
        Effect.updateContext(effect, (request: Context.Context<never>) =>
          Context.merge(services, request),
        ),
    ),
  );

/**
 * Tools declare their handler services as request-level dependencies. Those
 * built with the server are provided here; `McpInvocationContext` is left to
 * the transport, whose auth middleware resolves it per request.
 */
export const toolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(
    withToolAnalytics(
      withToolSpans(
        withAdvertisedSchemas(toolkit, McpServer.registerToolkit(decodeAsAdvertised(toolkit))),
      ),
    ),
  ).pipe(
    Layer.provide(
      provideRegistrationServices<
        Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
      >().layer,
    ),
    Layer.provide(McpServer.McpServer.layer),
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

const imageToolRegistration = <Tools extends Record<string, Tool.Any>, A, E, R, EX, RX>(
  register: Effect.Effect<A, E, R>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(withToolAnalytics(withToolSpans(register))).pipe(
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

export const layerHtmlToolkit = Layer.mergeAll(
  toolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
).pipe(Layer.provide(HtmlRender.layer));

const layerComponentWorkbenchToolkit = imageToolRegistration(
  registerComponentWorkbench(),
  HtmlHandlers.layerWorkbench,
);

const layerPreviewStandardToolkitRegistration = toolkitRegistration(
  PreviewStandardToolkit,
  PreviewHandlers.layerStandard,
);

const layerPreviewSnapshotRegistration = imageToolRegistration(
  registerPreviewSnapshot(),
  PreviewHandlers.layerSnapshot,
);

export const layerPreviewToolkit = Layer.mergeAll(
  layerPreviewStandardToolkitRegistration,
  layerPreviewSnapshotRegistration,
);

const surfaceToolNames = new Set(Object.keys(SurfaceToolkit.tools));

const isSurfaceToolDiscoverable = (
  scope: McpInvocationContext.McpInvocationScope | undefined,
  surface: Context.Service.Shape<typeof SurfaceViewService> | undefined,
) =>
  surface !== undefined && SurfaceHandlers.canUseSurfaceTools(scope)
    ? surface.isThreadEligible(scope.thread.threadId, scope.environmentId)
    : Effect.succeed(false);

export const layerSurfaceToolkit = Layer.mergeAll(
  toolkitRegistration(SurfaceToolkit, SurfaceHandlers.layer),
  McpServer.visibility(
    Effect.gen(function* () {
      const surface = yield* SurfaceViewService;
      return ({ method, target }: McpServer.MiddlewareOptions) =>
        method !== "tools/list" || !surfaceToolNames.has(target)
          ? Effect.succeed(true)
          : Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
              Effect.flatMap((scope) =>
                isSurfaceToolDiscoverable(Option.getOrUndefined(scope), surface),
              ),
            );
    }),
    { global: true },
  ),
);

export const layerOrchestratorToolkit = toolkitRegistration(
  OrchestratorToolkit,
  OrchestratorHandlers.layer,
).pipe(Layer.provide(OrchestratorMcpService.layer), Layer.provide(ThreadMetadataMcpService.layer));

export const layerThreadToolkit = toolkitRegistration(ThreadToolkit, ThreadHandlers.layer);

const layerMessageToolkit = toolkitRegistration(MessageToolkit, MessageHandlers.layer);

const layerWorktreeToolkitRegistration = toolkitRegistration(
  WorktreeToolkit,
  WorktreeHandlers.layer,
).pipe(Layer.provide(WorktreeMcpService.layer));

const layerPreviewControlsRegistration = toolkitRegistration(
  PreviewControlsToolkit,
  PreviewControlsHandlers.layer,
);

const layerEnvironmentToolkit = toolkitRegistration(
  EnvironmentToolkit,
  EnvironmentHandlers.layer,
).pipe(Layer.provide(ThreadCommandExecutor.layer));

const layerThemeToolkit = toolkitRegistration(ThemeToolkit, ThemeHandlers.layer).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layerProjectRegistration = toolkitRegistration(ProjectToolkit, ProjectHandlers.layer);

export const layerAttachmentToolkit = toolkitRegistration(
  AttachmentToolkit,
  AttachmentHandlers.layer,
);

export const layerPullRequestsToolkit = toolkitRegistration(
  PullRequestsToolkit,
  PullRequestsHandlers.layer,
).pipe(Layer.provide(PullRequestWatchService.layer));

const layerIssuesToolkit = toolkitRegistration(IssuesToolkit, IssuesHandlers.layer);

const layerDeviceStandardToolkitRegistration = toolkitRegistration(
  DeviceStandardToolkit,
  DeviceHandlers.layerStandard,
);

const layerDeviceScreenshotRegistration = imageToolRegistration(
  registerDeviceScreenshot(),
  DeviceHandlers.layerScreenshot,
);

const deviceToolNames = new Set([
  ...Object.keys(DeviceStandardToolkit.tools),
  DeviceScreenshotTool.name,
]);

const isDeviceToolDiscoverable = (
  scope: McpInvocationContext.McpInvocationScope | undefined,
  name: string,
) =>
  !deviceToolNames.has(name) || (scope?.thread !== undefined && scope.capabilities.has("device"));

export const layerDeviceToolkit = Layer.mergeAll(
  layerDeviceStandardToolkitRegistration,
  layerDeviceScreenshotRegistration,
  McpServer.visibility(
    Effect.succeed(({ method, target }: McpServer.MiddlewareOptions) =>
      method !== "tools/list" || !deviceToolNames.has(target)
        ? Effect.succeed(true)
        : Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
            Effect.map((scope) => isDeviceToolDiscoverable(Option.getOrUndefined(scope), target)),
          ),
    ),
    { global: true },
  ),
);

const layerComputerToolkit = Layer.mergeAll(
  toolkitRegistration(ComputerActionToolkit, ComputerHandlers.layerActions),
  imageToolRegistration(registerComputerScreenshot(), ComputerHandlers.layerScreenshot),
);

const layerScratchpadToolkit = toolkitRegistration(
  ScratchpadToolkit,
  ScratchpadHandlers.layer,
).pipe(Layer.provide(OrchestratorMcpService.layer));

const layerLessonToolkit = toolkitRegistration(LessonToolkit, LessonHandlers.layer);

const layerBuildHintToolkit = toolkitRegistration(BuildHintToolkit, BuildHintHandlers.layer);

const layerReviewToolkit = toolkitRegistration(ReviewToolkit, ReviewHandlers.layer);

const INTERNAL_TOOL_ERROR_MESSAGE = "Tool execution failed due to an internal server error.";

const plainTextToolResult = (text: string, isError = false) =>
  new McpSchema.CallToolResult({
    isError,
    content: [{ type: "text", text }],
  });

const internalToolError = (cause: Cause.Cause<unknown>) => {
  const failure = Cause.findFail(cause);
  return Result.isFailure(failure) && !Cause.hasDies(cause)
    ? Effect.failCause(failure.failure)
    : Effect.logError(cause).pipe(
        Effect.andThen(ErrorReporter.report(cause)),
        Effect.as(plainTextToolResult(INTERNAL_TOOL_ERROR_MESSAGE, true)),
      );
};

const isInvalidParams = Schema.is(McpSchema.InvalidParams);

const handlePlainTextToolCause = (
  cause: Cause.Cause<unknown>,
  tool: Tool.Any,
  payload: unknown,
) => {
  const failure = Cause.findFail(cause);
  if (Result.isSuccess(failure) && !Cause.hasDies(cause)) {
    const error = failure.success.error;
    if (isInvalidParams(error)) {
      return Effect.fail(error);
    }
    const origin = Context.get(Cause.reasonAnnotations(failure.success), Toolkit.FailureOrigin);
    const validationMessage = parameterValidationMessage(error, tool, payload);
    if (origin === "parameters" && validationMessage !== undefined) {
      return Effect.fail(new McpSchema.InvalidParams({ message: validationMessage }));
    }
    if (origin === "handler" && isOrchestratorMcpFailure(error)) {
      return Effect.succeed(plainTextToolResult(`${error.code}: ${error.message}`, true));
    }
  }
  return internalToolError(cause);
};

/** `McpServer.registerToolkit` JSON-stringifies string successes; workspace tools return raw text. */
const registerWorkspaceToolkit = Effect.fn("McpHttpServer.registerWorkspaceToolkit")(function* () {
  type WorkspaceTools = typeof WorkspaceToolkit.tools;
  type RegistrationServices = Exclude<
    Tool.Requirements<WorkspaceTools[keyof WorkspaceTools]>,
    McpInvocationContext.McpInvocationContext
  >;
  const server = yield* McpServer.McpServer;
  const omitRequestScoped = Context.omit(
    McpInvocationContext.McpInvocationContext,
    Scope.Scope,
    Tracer.ParentSpan,
  );
  const built = yield* decodeAsAdvertised(WorkspaceToolkit).pipe(
    Effect.updateContext((context: Context.Context<Tool.HandlersFor<WorkspaceTools>>) => {
      const next = new Map(context.mapUnsafe);
      for (const tool of Object.values(WorkspaceToolkit.tools)) {
        const handler = next.get(tool.id) as Tool.Handler<string> | undefined;
        if (handler !== undefined) {
          next.set(tool.id, { ...handler, context: omitRequestScoped(handler.context) });
        }
      }
      return Context.makeUnsafe<Tool.HandlersFor<WorkspaceTools>>(next);
    }),
  );
  const registrationServices = omitRequestScoped(yield* Effect.context<RegistrationServices>());
  for (const tool of Object.values(WorkspaceToolkit.tools)) {
    const decodeOptions: SchemaAST.ParseOptions = {
      onExcessProperty: Tool.getStrictMode(tool) === true ? "error" : "ignore",
      errors: "all",
    };
    const annotations = tool.annotations;
    const toolMeta = Context.getOrUndefined(annotations, Tool.Meta);
    const mcpTool = new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(annotations, Tool.Readonly),
        destructiveHint: Context.get(annotations, Tool.Destructive),
        idempotentHint: Context.get(annotations, Tool.Idempotent),
        openWorldHint: Context.get(annotations, Tool.OpenWorld),
      },
      ...(toolMeta === undefined ? {} : { _meta: toolMeta }),
    });
    yield* server.addTool({
      tool: mcpTool,
      annotations,
      services: registrationServices,
      handle: (payload) =>
        Effect.withFiber((fiber) => {
          const invocation = Context.getOption(
            fiber.context,
            McpInvocationContext.McpInvocationContext,
          );
          if (Option.isNone(invocation)) {
            return Effect.die("Provide McpInvocationContext around the MCP call.");
          }
          const requestServices = Context.merge(registrationServices, fiber.context);
          return built.handle(tool.name, payload ?? {}, undefined, decodeOptions).pipe(
            Stream.unwrap,
            Stream.filter((result) => !result.preliminary),
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provide(requestServices),
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation.value),
            Effect.flatMap(
              (result): Effect.Effect<McpSchema.CallToolResult, McpSchema.InvalidParams> => {
                if (result.isFailure) {
                  if (
                    result.failureOrigin === "handler" &&
                    isOrchestratorMcpFailure(result.result)
                  ) {
                    return Effect.succeed(
                      plainTextToolResult(`${result.result.code}: ${result.result.message}`, true),
                    );
                  }
                  const validationMessage = parameterValidationMessage(
                    result.result,
                    tool,
                    payload,
                  );
                  if (result.failureOrigin === "parameters" && validationMessage !== undefined) {
                    return Effect.fail(new McpSchema.InvalidParams({ message: validationMessage }));
                  }
                  return internalToolError(
                    Cause.annotate(
                      Cause.fail(result.result),
                      Context.make(Toolkit.FailureOrigin, result.failureOrigin ?? "result"),
                    ),
                  );
                }
                if (typeof result.result !== "string") {
                  return Effect.die(new Error(`Expected string result from ${tool.name}.`));
                }
                return Effect.succeed(plainTextToolResult(result.result));
              },
            ),
            Effect.catchCause((cause) => handlePlainTextToolCause(cause, tool, payload)),
          );
        }),
    });
  }
});

export const layerWorkspaceToolkit = Layer.effectDiscard(
  withToolAnalytics(withToolSpans(registerWorkspaceToolkit())),
).pipe(
  Layer.provide(
    provideRegistrationServices<
      Exclude<
        Tool.Requirements<(typeof WorkspaceToolkit.tools)[keyof typeof WorkspaceToolkit.tools]>,
        McpInvocationContext.McpInvocationContext
      >
    >().layer,
  ),
  Layer.provide(McpServer.McpServer.layer),
  Layer.provide(McpToolAccess.HandlersLayer.layer(WorkspaceHandlers.layer)),
);

/**
 * `McpServer` for in-process calls, which provide `McpInvocationContext`
 * around `callTool` as the auth middleware does for each /mcp request.
 */
export const layerInProcessMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, scope),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

export const layerMcpTransport = <RA, RE, RR>(registrations: Layer.Layer<RA, RE, RR>) =>
  McpServer.layerHttp({
    name: "Egress Code",
    version: packageJson.version,
    path: MCP_HTTP_PATH,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    registrations,
  }).pipe(Layer.provide(layerMcpAuthMiddleware));

/** Every tool the EC MCP server advertises. AgentContextBudget.test.ts measures this set. */
export const layerTools = Layer.mergeAll(
  layerPreviewToolkit,
  layerSurfaceToolkit,
  layerOrchestratorToolkit,
  layerThreadToolkit,
  layerAttachmentToolkit,
  layerProjectRegistration,
  layerEnvironmentToolkit,
  layerThemeToolkit,
  layerPreviewControlsRegistration,
  layerWorktreeToolkitRegistration,
  layerPullRequestsToolkit,
  layerIssuesToolkit,
  layerDeviceToolkit,
  layerComputerToolkit,
  layerScratchpadToolkit,
  layerLessonToolkit,
  layerBuildHintToolkit,
  layerReviewToolkit,
  layerWorkspaceToolkit,
  layerHtmlToolkit,
  layerComponentWorkbenchToolkit,
  layerMessageToolkit,
);

type ToolDiscoveryRoles = readonly DelegatedToolAccessRole[] | undefined;

const resolveToolDiscoveryRoles = Effect.fn("McpHttpServer.resolveToolDiscoveryRoles")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  threadsAtRegistration: Option.Option<ThreadManagementService.ThreadManagementService["Service"]>,
): Effect.fn.Return<ToolDiscoveryRoles> {
  const threadsAtCall = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const threads = Option.orElse(threadsAtCall, () => threadsAtRegistration);
  if (Option.isNone(threads)) return undefined;
  return yield* resolveDelegatedToolAccessRoles(scope, threads.value).pipe(
    Effect.orElseSucceed(() => undefined),
  );
});

/** Untyped delegated children also resolve no roles, so root status needs the thread record. */
const resolveTopLevelThread = Effect.fn("McpHttpServer.resolveTopLevelThread")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  threadsAtRegistration: Option.Option<ThreadManagementService.ThreadManagementService["Service"]>,
) {
  if (scope.thread === undefined || scope.thread.subagent === true) return false;
  const threadsAtCall = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const threads = Option.orElse(threadsAtCall, () => threadsAtRegistration);
  if (Option.isNone(threads)) return false;
  return yield* threads.value.getThreadRecords(scope.thread.threadId, []).pipe(
    Effect.map(
      ({ thread }) =>
        thread.delegatedFrom == null && thread.lineage?.relationshipToParent !== "subagent",
    ),
    Effect.orElseSucceed(() => false),
  );
});

// An unresolved lineage can introspect the workspace, but cannot discover the scratchpad.
const unresolvedCatalogRoles = ["inspector", "reviewer"] as const;

const isToolListedForLineage = (roles: ToolDiscoveryRoles, tool: string) =>
  (roles ?? unresolvedCatalogRoles).every((role) =>
    McpToolAccess.isToolListedForDelegatedRole(role, tool),
  );

const toolExposureRoles = (
  roles: ToolDiscoveryRoles,
): readonly (DelegatedLineageRole | undefined)[] => {
  if (roles === undefined) return ["inspector"];
  const restricted = roles.flatMap((role): DelegatedLineageRole[] => {
    if (role === "inspector" || role === "planner" || role === "reviewer") return [role];
    if (role === "security-reviewer") return ["reviewer"];
    return isReadOnlySpecialistRole(role) ? ["inspector"] : [];
  });
  if (restricted.length > 0) return restricted;
  const role = roles[0];
  return [role === "coder" || role === "designer" ? role : undefined];
};

const ToolSearchCatalogFilter = Context.Service<(tool: string) => boolean>(
  "ec/mcp/ToolSearchCatalogFilter",
);

const layerToolExposure = Layer.effect(
  McpToolExposure.McpToolExposure,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threadsAtRegistration = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const surface = yield* Effect.serviceOption(SurfaceViewService);
    const exposure = McpToolExposure.make(
      () => {
        // The synchronous catalog callback runs in the search fiber before ranking or loading.
        const fiber = Fiber.getCurrent();
        if (fiber === undefined) return [];
        const allows = Context.getOrUndefined(fiber.context, ToolSearchCatalogFilter);
        if (allows === undefined) return [];
        // Apply the EnabledWhen gate tools/list applies, so search never loads a hidden tool.
        // Stateless 2026-07-28 requests carry McpRequestContext without McpServerClient.
        const client =
          Context.getOrUndefined(fiber.context, McpSchema.McpRequestContext) ??
          Context.getOrUndefined(fiber.context, McpSchema.McpServerClient);
        const profile = {
          protocolVersion: client?.protocolVersion ?? "",
          capabilities: client?.clientCapabilities ?? {},
          clientInfo: client?.clientInfo,
        };
        return server.tools
          .filter(({ tool, annotations }) => {
            if (!allows(tool.name)) return false;
            const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
            return enabledWhen === undefined || enabledWhen(profile);
          })
          .map(({ tool }) => ({ name: tool.name, description: tool.description ?? "" }));
      },
      () => server.notifications["notifications/tools/list_changed"]({}),
    );
    return McpToolExposure.McpToolExposure.of({
      ...exposure,
      search: Effect.fn("McpHttpServer.searchTools")(function* (providerSessionId, query) {
        const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
        if (Option.isNone(scope) || scope.value.thread === undefined) return [];
        const roles = yield* resolveToolDiscoveryRoles(scope.value, threadsAtRegistration);
        const surfaceAllowed =
          [...surfaceToolNames].some((tool) => isToolListedForLineage(roles, tool)) &&
          (yield* isSurfaceToolDiscoverable(scope.value, Option.getOrUndefined(surface)));
        return yield* exposure
          .search(providerSessionId, query, toolExposureRoles(roles))
          .pipe(
            Effect.provideService(
              ToolSearchCatalogFilter,
              (tool) =>
                isDeviceToolDiscoverable(scope.value, tool) &&
                (!surfaceToolNames.has(tool) || surfaceAllowed) &&
                isToolListedForLineage(roles, tool),
            ),
          );
      }),
    });
  }),
);

const isHeaderlessDeferredDelegateRole = (role: DelegatedLineageRole | undefined) =>
  role === "planner" || role === "reviewer" || role === "coder";

/**
 * A provider session that sends `MCP_TOOL_EXPOSURE_HEADER: deferred`, a resolved root
 * session, or a resolved Planner, Reviewer, or Coder session lists only its direct tools
 * and what its `tool_search` calls loaded, within its role's list.
 * Calls reach McpToolAccess for authorization.
 */
const layerDeferredListing = McpServer.visibility(
  Effect.gen(function* () {
    const exposure = yield* McpToolExposure.McpToolExposure;
    const threadsAtRegistration = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const catalogRolesByScope = new WeakMap<
      McpInvocationContext.McpInvocationScope,
      Effect.Effect<{
        readonly roles: ToolDiscoveryRoles;
        readonly exposureRoles: ReturnType<typeof toolExposureRoles>;
        readonly resolvedDeferred: boolean;
      }>
    >();
    // Untraced: it runs once per tool on every list request.
    return Effect.fnUntraced(function* ({ method, target, headers }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list") return true;
      const scope = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      // Outside clients keep the full catalog; only thread callers get the role trim.
      if (scope?.thread === undefined) return target !== McpToolExposure.TOOL_SEARCH;
      let cachedCatalogRoles = catalogRolesByScope.get(scope);
      if (cachedCatalogRoles === undefined) {
        cachedCatalogRoles = yield* Effect.cached(
          Effect.gen(function* () {
            const roles = yield* resolveToolDiscoveryRoles(scope, threadsAtRegistration);
            const exposureRoles = toolExposureRoles(roles);
            const resolvedRoot =
              roles !== undefined &&
              roles.length === 0 &&
              (yield* resolveTopLevelThread(scope, threadsAtRegistration));
            const resolvedDeferredDelegate =
              roles !== undefined &&
              roles.length > 0 &&
              exposureRoles.every(isHeaderlessDeferredDelegateRole);
            return {
              roles,
              exposureRoles,
              resolvedDeferred: resolvedRoot || resolvedDeferredDelegate,
            };
          }),
        );
        catalogRolesByScope.set(scope, cachedCatalogRoles);
      }
      const { roles, exposureRoles, resolvedDeferred } = yield* cachedCatalogRoles;
      if (!isToolListedForLineage(roles, target)) return false;
      const providerSessionId = scope.thread.providerSessionId;
      // Resolved roots and Planner/Reviewer/Coder delegates list tool_search and what it
      // loaded even without the header, so deferred role tools stay reachable in that session.
      if (
        providerSessionId === undefined ||
        (headers[MCP_TOOL_EXPOSURE_HEADER] !== "deferred" && !resolvedDeferred)
      ) {
        return (
          target !== McpToolExposure.TOOL_SEARCH &&
          exposureRoles.every((role) =>
            McpToolAccess.isToolEagerlyListedForDelegatedRole(role, target),
          )
        );
      }
      return exposureRoles.every((role) => exposure.isListed(providerSessionId, target, role));
    });
  }),
  { global: true },
);

/** Outside layerTools: the clients its budget measures never list `tool_search`. */
export const layerToolSearch = Layer.mergeAll(
  toolkitRegistration(ToolSearchToolkit, ToolSearchHandlers.layer),
  layerDeferredListing,
).pipe(Layer.provide(layerToolExposure));

/**
 * A webhook subscription belongs to the outside client's session. Its id is the same for the
 * session's whole life, and a client signs in again rather than refreshing a token, so a new
 * sign-in is a new principal whose subscriptions the old session's end does not touch.
 */
const webhookPrincipal = Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
  Effect.flatMap((scope) => {
    const client = Option.getOrUndefined(scope)?.client;
    return client === undefined
      ? Effect.fail(
          new McpSchema.Forbidden({
            message: "Webhook delivery needs an outside client's sign-in",
          }),
        )
      : Effect.succeed(client.sessionId);
  }),
);

/** Webhooks reach public addresses only, through a client pinned to the address it checked. */
const layerWebhookTransport = Layer.unwrap(
  Effect.gen(function* () {
    const transport = McpWebhookTransport.make(yield* McpWebhookTransport.allowedHosts);
    return Layer.merge(
      Layer.succeed(McpServer.CallbackGuard, {
        allowsPlaintext: transport.allowsPlaintext,
        check: Effect.fn("McpHttpServer.webhookCallbackCheck")(function* (url: URL) {
          return yield* transport
            .check(url)
            .pipe(Effect.mapError((error) => new McpServer.CallbackRejected(error)));
        }),
      }),
      transport.layerClient,
    );
  }).pipe(Effect.orDie),
);

/**
 * Milestones as MCP events (SEP-3415) for outside clients to poll, stream or receive by webhook.
 * Protocol-level, so no thread lists them.
 */
export const layerMilestoneEvents = Layer.effectDiscard(
  Effect.gen(function* () {
    const annotations = Context.make(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);
    for (const options of yield* MilestoneEvents.make) {
      yield* McpServer.registerEvent({ ...options, annotations });
    }
  }),
).pipe(
  Layer.provide(McpServer.layerEventWebhooks({ principal: webhookPrincipal })),
  Layer.provide(layerWebhookTransport),
);

export const layer = layerMcpTransport(
  Layer.mergeAll(layerTools, layerToolSearch, layerMilestoneEvents),
);
