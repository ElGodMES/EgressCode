import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  BOT_TOKEN_PREFIX,
  type BotMessagePostRequest,
  CommandId,
  EnvironmentBotAuthenticatedPrincipal,
  EnvironmentBotPeerRefusedError,
  EnvironmentHttpApi,
  EnvironmentScopeRequiredError,
  MessageId,
} from "@t3tools/contracts";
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
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { waitForBotThreadReply } from "./botWait.ts";
import {
  BOT_WAIT_MAX_TIMEOUT_MS,
  BotInvalidMessageCursorError,
  botChecklistFromProjection,
  botSubagentsFromProjection,
  formatBotEtIso,
  formatBotPrefixedMessageText,
  mapBotThreadShellSummary,
  pageBotThreadMessages,
  shellRowForThread,
} from "./botThreadApi.ts";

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
  if (shellRowForThread(shell, args.params.threadId) === undefined) {
    return yield* failEnvironmentNotFound("thread_not_found");
  }
  const messageId = MessageId.make(NodeCrypto.randomUUID());
  const commandId = CommandId.make(`bot-post:${principal.credentialId}:${messageId}`);
  const dispatchText = formatBotPrefixedMessageText(principal.name, callerText);
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId,
    threadId: args.params.threadId,
    messageId,
    text: dispatchText,
    attachments: [],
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
        Effect.fn("environment.botAdmin.mint")(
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
