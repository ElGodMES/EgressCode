import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  BOT_TOKEN_PREFIX,
  type BotMessagePostRequest,
  type BotThreadCreateRequest,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentBotAuthenticatedPrincipal,
  EnvironmentBotPeerRefusedError,
  EnvironmentHttpApi,
  EnvironmentScopeRequiredError,
  MessageId,
  ProjectId,
  ThreadId,
} from "@egresscode/contracts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { HttpServerRequest } from "effect/http";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";

import {
  annotateEnvironmentRequest,
  currentEnvironmentTraceId,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "./http.ts";
import * as BotCredentialStore from "./BotCredentialStore.ts";
import * as BotPostAudit from "./BotPostAudit.ts";
import { acceptsPrivateNetworkConnection, isLoopbackHost } from "../startupAccess.ts";
import { requestUrl } from "../requestUrl.ts";
import { parseBearerToken } from "./EnvironmentAuth.ts";
import {
  isReservedChecklistCapCommandId,
  isReservedChecklistCapMessageId,
} from "../orchestration-v2/ChecklistCapContinuation.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { waitForBotThreadReply } from "./botWait.ts";
import {
  BOT_WAIT_MAX_TIMEOUT_MS,
  BotInvalidMessageCursorError,
  botChecklistFromProjection,
  botSubagentsFromProjection,
  formatBotEtIso,
  mapBotThreadShellSummary,
  pageBotThreadMessages,
  selectDefaultBotProjectShell,
  shellRowForThread,
} from "./botThreadApi.ts";
import { resolveBotTeamDispatchPlan } from "./botTeamSend.ts";

const isThreadNotFound = (error: unknown) =>
  Predicate.hasProperty(error, "cause") &&
  Predicate.hasProperty(error.cause, "_tag") &&
  error.cause._tag === "ProjectionStoreThreadNotFoundError";

const requirePrivateBotPeer = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const host = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.hostname));
  const allowedByHost = host !== undefined && isLoopbackHost(host);
  const allowedBySocket = yield* Effect.sync(() => {
    try {
      const socket = NodeHttpServerRequest.toIncomingMessage(request).socket;
      return (
        socket !== undefined &&
        socket.remoteAddress !== undefined &&
        socket.localAddress !== undefined &&
        acceptsPrivateNetworkConnection(socket)
      );
    } catch {
      return false;
    }
  });
  if (!allowedBySocket && !allowedByHost) {
    const traceId = yield* currentEnvironmentTraceId;
    return yield* Effect.fail(
      new EnvironmentBotPeerRefusedError({ code: "peer_refused", traceId }),
    );
  }
});

const authenticateBotBearer = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = parseBearerToken(request);
  if (token === null || !token.startsWith(BOT_TOKEN_PREFIX)) {
    return yield* failEnvironmentAuthInvalid("missing_credential");
  }
  const store = yield* BotCredentialStore.BotCredentialStore;
  return yield* store.verify(token).pipe(
    Effect.catchTags({
      BotCredentialUnknownError: () => failEnvironmentAuthInvalid("invalid_credential"),
      BotCredentialRevokedError: () => failEnvironmentAuthInvalid("invalid_credential"),
    }),
  );
});

const failBotPostScope = currentEnvironmentTraceId.pipe(
  Effect.flatMap((traceId) =>
    Effect.fail(
      new EnvironmentScopeRequiredError({
        code: "insufficient_scope",
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: "bot:post",
        traceId,
      }),
    ),
  ),
);

const withBotAuth = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.fn("botHttp.withBotAuth")(function* () {
    yield* requirePrivateBotPeer;
    const verified = yield* authenticateBotBearer;
    return yield* effect.pipe(
      Effect.provideService(EnvironmentBotAuthenticatedPrincipal, {
        credentialId: verified.id,
        name: verified.name,
        scope: verified.scope,
      }),
    );
  })();

const validateBotPostText = (payload: BotMessagePostRequest) => {
  const { text } = payload;
  if (typeof text !== "string" || text.trim().length === 0) {
    return failEnvironmentInvalidRequest("invalid_command");
  }
  return Effect.succeed(text);
};

const postBotThreadMessage = Effect.fn("environment.bot.postBotThreadMessage")(function* (args: {
  readonly params: { readonly threadId: string };
  readonly payload: BotMessagePostRequest;
}) {
  const principal = yield* EnvironmentBotAuthenticatedPrincipal;
  const callerText = yield* validateBotPostText(args.payload);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* Effect.flatten(threads.readShellSnapshot({ location: "active" }));
  const shellRow = shellRowForThread(shell, args.params.threadId);
  if (shellRow === undefined) {
    return yield* failEnvironmentNotFound("thread_not_found");
  }
  const snapshot = yield* threads.getThreadSnapshot(args.params.threadId);
  const dispatchPlan = yield* resolveBotTeamDispatchPlan({
    sendWithoutTeam: args.payload.sendWithoutTeam,
    botName: principal.name,
    callerText,
    isNewThread: false,
    threadMessages: snapshot.projection.messages,
    thread: snapshot.projection.thread,
  });
  const messageId = MessageId.make(NodeCrypto.randomUUID());
  const commandId = CommandId.make(`bot-post:${principal.credentialId}:${messageId}`);
  const dispatchText = dispatchPlan.dispatchText;
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId,
    threadId: args.params.threadId,
    messageId,
    text: dispatchText,
    attachments: [],
    ...(dispatchPlan.orchestratorModel === undefined
      ? {}
      : { modelSelection: dispatchPlan.orchestratorModel }),
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const audit = yield* BotPostAudit.BotPostAudit;
  yield* audit.append({
    botName: principal.name,
    threadId: args.params.threadId,
    messageId,
    textLength: callerText.length,
  });
  return { messageId: `${messageId}` };
});

const listBotThreads = Effect.fn("environment.bot.listThreads")(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* Effect.flatten(threads.readShellSnapshot({ location: "active" }));
  const rows = [...shell.threads, ...shell.archivedThreads].filter(
    (thread) => thread.deletedAt === null,
  );
  return { threads: rows.map(mapBotThreadShellSummary) };
});

const listBotProjects = Effect.fn("environment.bot.listProjects")(function* () {
  const projectService = yield* ProjectService.ProjectService;
  const shells = yield* projectService.listShells();
  const projects = shells
    .filter((shell) => shell.archivedAt == null)
    .map((shell) => ({
      id: `${shell.id}`,
      title: shell.title,
      workspaceRoot: shell.workspaceRoot,
    }));
  return { projects };
});

const readBotThread = Effect.fn("environment.bot.readThread")(function* (args: {
  readonly params: { readonly threadId: string };
  readonly query: { readonly cursor?: string | undefined; readonly limit?: number | undefined };
}) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* Effect.flatten(threads.readShellSnapshot({ location: "active" }));
  const shellRow = shellRowForThread(shell, args.params.threadId);
  const snapshot = yield* threads
    .getThreadSnapshot(args.params.threadId)
    .pipe(
      Effect.catch((error) =>
        isThreadNotFound(error) ? failEnvironmentNotFound("thread_not_found") : Effect.die(error),
      ),
    );
  let page;
  try {
    page = pageBotThreadMessages({
      messages: snapshot.projection.messages,
      cursor: args.query.cursor,
      limit: args.query.limit,
    });
  } catch (error) {
    if (error instanceof BotInvalidMessageCursorError) {
      return yield* failEnvironmentInvalidRequest("invalid_history_cursor");
    }
    return yield* Effect.die(error);
  }
  const status = shellRow?.status ?? "idle";
  const updatedAt = formatBotEtIso(shellRow?.updatedAt ?? snapshot.projection.updatedAt);
  return {
    id: snapshot.projection.thread.id,
    title: snapshot.projection.thread.title,
    status,
    updatedAt,
    messages: page.messages,
    subagents: botSubagentsFromProjection(snapshot.projection),
    checklist: botChecklistFromProjection(snapshot.projection),
    nextCursor: page.nextCursor,
  };
});

const parseWaitTimeoutMs = (payload: { readonly timeoutMs: number }) => {
  const { timeoutMs } = payload;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return failEnvironmentInvalidRequest("invalid_command");
  }
  return Effect.succeed(Math.min(timeoutMs, BOT_WAIT_MAX_TIMEOUT_MS));
};

const validateBotCreateText = (payload: BotThreadCreateRequest) => {
  const { message } = payload;
  if (typeof message !== "string" || message.trim().length === 0) {
    return failEnvironmentInvalidRequest("invalid_command");
  }
  return Effect.succeed(message.trim());
};

const createBotThread = Effect.fn("environment.bot.createThread")(function* (args: {
  readonly payload: BotThreadCreateRequest;
}) {
  const principal = yield* EnvironmentBotAuthenticatedPrincipal;
  const callerText = yield* validateBotCreateText(args.payload);
  const requestedId = args.payload.commandId;
  if (
    requestedId !== undefined &&
    (isReservedChecklistCapCommandId(CommandId.make(requestedId)) ||
      isReservedChecklistCapMessageId(MessageId.make(requestedId)))
  ) {
    return yield* failEnvironmentInvalidRequest("invalid_command");
  }
  const projectService = yield* ProjectService.ProjectService;

  let targetProjectId: ProjectId;
  let projectEntry: import("../project/ProjectService.ts").Project | undefined;

  if (args.payload.projectId !== undefined) {
    const maybeProject = yield* projectService
      .getById(ProjectId.make(args.payload.projectId))
      .pipe(Effect.catch(() => Effect.succeed(Option.none())));
    if (Option.isNone(maybeProject) || maybeProject.value.deletedAt !== null) {
      return yield* failEnvironmentNotFound("project_not_found");
    }
    targetProjectId = maybeProject.value.id;
    projectEntry = maybeProject.value;
  } else {
    const shells = yield* projectService.listShells();
    const defaultShell = selectDefaultBotProjectShell(shells);
    if (defaultShell === undefined) {
      return yield* failEnvironmentNotFound("project_not_found");
    }
    targetProjectId = defaultShell.id;
    const maybeProject = yield* projectService
      .getById(defaultShell.id)
      .pipe(Effect.catch(() => Effect.succeed(Option.none())));
    projectEntry = Option.getOrUndefined(maybeProject);
  }

  const serverSettingsService = Option.getOrNull(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const settings = serverSettingsService
    ? yield* serverSettingsService.getSettings.pipe(Effect.orElseSucceed(() => null))
    : null;
  const effectiveSettings = settings
    ? resolveProjectSettings(settings, targetProjectId, projectEntry).settings
    : undefined;

  let modelSelection = effectiveSettings?.defaultModelSelection ?? undefined;
  if (modelSelection === undefined) {
    const providerRegistry = Option.getOrNull(
      yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
    );
    const providers = providerRegistry
      ? yield* providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []))
      : [];
    if (providers.length > 0) {
      const provider =
        providers.find((p) => p.status === "ready" || p.auth?.status === "authenticated") ??
        providers[0];
      const model = provider.models[0]?.id ?? "default";
      modelSelection = { instanceId: provider.instanceId, model };
    }
  }
  if (modelSelection === undefined) {
    modelSelection = { instanceId: "codex" as any, model: "gpt-5.4" };
  }

  const runtimeMode = effectiveSettings?.defaultRuntimeMode ?? "full-access";
  const interactionMode = DEFAULT_PROVIDER_INTERACTION_MODE;

  const randomId = NodeCrypto.randomUUID();
  const commandId = args.payload.commandId
    ? CommandId.make(args.payload.commandId)
    : CommandId.make(`bot-create:${principal.credentialId}:${randomId}`);
  const threadId = args.payload.commandId
    ? ThreadId.make(args.payload.commandId)
    : ThreadId.make(randomId);
  const messageId = args.payload.commandId
    ? MessageId.make(args.payload.commandId)
    : MessageId.make(randomId);

  const dispatchPlan = yield* resolveBotTeamDispatchPlan({
    sendWithoutTeam: args.payload.sendWithoutTeam,
    botName: principal.name,
    callerText,
    isNewThread: true,
  });
  if (dispatchPlan.orchestratorModel !== undefined) {
    modelSelection = dispatchPlan.orchestratorModel;
  }
  const title =
    args.payload.title?.trim() ||
    (callerText.length > 60 ? `${callerText.slice(0, 57)}...` : callerText);

  const launchResult = yield* ThreadMessageIntake.launchThread({
    commandId,
    threadId,
    projectId: targetProjectId,
    title,
    modelSelection,
    runtimeMode,
    interactionMode,
    workspaceStrategy: { type: "root" },
    initialMessage: {
      messageId,
      text: dispatchPlan.dispatchText,
      attachments: [],
    },
    createdBy: "user",
    creationSource: "web",
  }).pipe(
    Effect.catch((error) => {
      if (
        (Predicate.hasProperty(error, "_tag") &&
          error._tag === "ThreadLaunchError" &&
          Predicate.hasProperty(error, "operation") &&
          error.operation === "resolve-project") ||
        (Predicate.hasProperty(error, "message") &&
          typeof error.message === "string" &&
          error.message.includes("Project"))
      ) {
        return failEnvironmentNotFound("project_not_found");
      }
      return failEnvironmentInternal("internal_error", error);
    }),
  );

  const audit = Option.getOrNull(yield* Effect.serviceOption(BotPostAudit.BotPostAudit));
  if (audit !== null) {
    yield* audit
      .append({
        botName: principal.name,
        threadId: launchResult.threadId,
        messageId,
        textLength: callerText.length,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to append bot create audit line", { cause }),
        ),
      );
  }

  return { threadId: `${launchResult.threadId}` };
});

export const layerBotAdmin = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "botAdmin",
  Effect.fnUntraced(function* (handlers) {
    const store = yield* BotCredentialStore.BotCredentialStore;

    return handlers
      .handle(
        "mintBotCredential",
        Effect.fn("environment.botAdmin.mint")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const { record, token } = yield* store.mint(args.payload);
            return {
              id: record.id,
              name: record.name,
              scope: record.scope,
              token,
              createdAt: record.createdAt,
            };
          },
          Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
        ),
      )
      .handle(
        "revokeBotCredential",
        Effect.fn("environment.botAdmin.revoke")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revoked = yield* store.revoke(args.payload.id);
            return { revoked };
          },
          Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
        ),
      )
      .handle(
        "listBotCredentials",
        Effect.fn("environment.botAdmin.list")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const credentials = yield* store.list();
            return { credentials };
          },
          Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
        ),
      );
  }),
);

export const layerBotRoutes = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "bot",
  Effect.fnUntraced(function* (handlers) {
    yield* Effect.void;
    return handlers
      .handle(
        "listProjects",
        Effect.fn("environment.bot.listProjects")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(listBotProjects());
        }),
      )
      .handle(
        "listThreads",
        Effect.fn("environment.bot.listThreads")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(listBotThreads());
        }),
      )
      .handle(
        "readThread",
        Effect.fn("environment.bot.readThread")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(readBotThread(args));
        }),
      )
      .handle(
        "postMessage",
        Effect.fn("environment.bot.postMessage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(
            Effect.gen(function* () {
              const principal = yield* EnvironmentBotAuthenticatedPrincipal;
              if (principal.scope !== "post") {
                return yield* failBotPostScope;
              }
              return yield* postBotThreadMessage(args);
            }),
          );
        }),
      )
      .handle(
        "createThread",
        Effect.fn("environment.bot.createThread")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(
            Effect.gen(function* () {
              const principal = yield* EnvironmentBotAuthenticatedPrincipal;
              if (principal.scope !== "post") {
                return yield* failBotPostScope;
              }
              return yield* createBotThread(args);
            }),
          );
        }),
      )
      .handle(
        "waitForReply",
        Effect.fn("environment.bot.waitForReply")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const timeoutMs = yield* parseWaitTimeoutMs(args.payload);
          return yield* withBotAuth(
            waitForBotThreadReply({ threadId: args.params.threadId, timeoutMs }).pipe(
              Effect.catch((error) =>
                isThreadNotFound(error)
                  ? failEnvironmentNotFound("thread_not_found")
                  : failEnvironmentInternal("internal_error", error),
              ),
            ),
          );
        }),
      );
  }),
);
