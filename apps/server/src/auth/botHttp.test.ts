import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as EffectNodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi, type OrchestrationV2ServerCommand } from "@egresscode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as HttpApi from "effect/http-api/HttpApi";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotCredentialStore from "./BotCredentialStore.ts";
import * as BotPostAudit from "./BotPostAudit.ts";
import type { BotPostAuditLine } from "./BotPostAudit.ts";
import * as AuthHttp from "./http.ts";
import * as botHttp from "./botHttp.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as DateTime from "effect/DateTime";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import {
  DEFAULT_SERVER_SETTINGS,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@egresscode/contracts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

const botOrchestratorId = ProviderInstanceId.make("orch-inst");
const botCoderId = ProviderInstanceId.make("coder-inst");

const botTeamTestState = {
  roleAssignments: undefined as
    | Record<string, { readonly instanceId: typeof botOrchestratorId.Type; readonly model: string }>
    | undefined,
};

const readyTeamProvider = (
  instanceId: typeof botOrchestratorId.Type,
  displayName: string,
  model: string,
) => ({
  instanceId,
  driver: ProviderDriverKind.make("cursor"),
  displayName,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready" as const,
  availability: "available" as const,
  auth: { status: "authenticated" as const },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
});

const layerBotTeamSettings = Layer.mock(ServerSettings.ServerSettingsService)({
  getSettings: Effect.sync(() => ({
    ...DEFAULT_SERVER_SETTINGS,
    agentRoleAssignments: botTeamTestState.roleAssignments,
  })),
});

const layerBotTeamProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
  getProviders: Effect.succeed([
    readyTeamProvider(botOrchestratorId, "Orchestrator", "composer-lead"),
    readyTeamProvider(botCoderId, "Coder Prov", "composer-coder"),
  ]),
});

const enableBotTeamAssignments = () => {
  botTeamTestState.roleAssignments = {
    orchestrator: { instanceId: botOrchestratorId, model: "composer-lead" },
    coder: { instanceId: botCoderId, model: "composer-coder" },
  };
};

const disableBotTeamAssignments = () => {
  botTeamTestState.roleAssignments = undefined;
};

const threadNow = DateTime.makeUnsafe("2026-01-15T15:00:00.000Z");
const botThreadId = ThreadId.make("thread-bot-read");
const unknownThreadId = ThreadId.make("thread-bot-unknown");

const postDispatchState = {
  calls: [] as Array<Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>>,
  failDispatch: false,
  knownThreadIds: new Set([botThreadId]),
  auditPath: NodePath.join(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bot-post-audit-")),
    "bot-post-audit.jsonl",
  ),
};

const auditLinesState: BotPostAuditLine[] = [];

const layerBotPostAuditTest = Layer.succeed(
  BotPostAudit.BotPostAudit,
  BotPostAudit.BotPostAudit.of({
    append: (input) =>
      Effect.sync(() => {
        const line = {
          botName: input.botName,
          recordedAt: "2026-01-15T10:00:00.000-05:00",
          threadId: input.threadId,
          messageId: input.messageId,
          textLength: input.textLength,
        };
        auditLinesState.push(line);
        NodeFS.appendFileSync(postDispatchState.auditPath, `${JSON.stringify(line)}\n`, "utf8");
      }),
    readLines: () => Effect.succeed([...auditLinesState]),
    reload: () =>
      Effect.sync(() => {
        try {
          const contents = NodeFS.readFileSync(postDispatchState.auditPath, "utf8");
          const parsed = contents
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => JSON.parse(line) as BotPostAuditLine);
          auditLinesState.splice(0, auditLinesState.length, ...parsed);
        } catch {
          auditLinesState.length = 0;
        }
      }),
  }),
);

const projectionFixture = (): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: botThreadId,
      projectId: "project-bot",
      title: "Bot read",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: botThreadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: threadNow,
      updatedAt: threadNow,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [{ id: RunId.make("run-1"), ordinal: 1 }],
    attempts: [],
    nodes: [],
    subagents: [{ id: "subagent-1", status: "running" }],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [
      {
        id: "msg-1",
        threadId: botThreadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "hello",
        streaming: false,
        attachments: [],
        createdAt: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
      },
      {
        id: "msg-2",
        threadId: botThreadId,
        runId: null,
        nodeId: null,
        role: "assistant",
        text: "hi",
        streaming: false,
        attachments: [],
        createdAt: DateTime.makeUnsafe("2026-07-01T12:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-07-01T12:00:00.000Z"),
      },
    ],
    plans: [
      {
        id: PlanId.make("plan-1"),
        kind: "todo_list",
        status: "active",
        runId: RunId.make("run-1"),
        nodeId: "node-1",
        steps: [{ id: "step-1", text: "Ship", status: "pending" }],
      },
    ],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: threadNow,
  }) as OrchestrationV2ThreadProjection;

const shellThread = {
  id: botThreadId,
  projectId: "project-bot",
  title: "Bot read",
  status: "running",
  updatedAt: threadNow,
  deletedAt: null,
};

const layerThreadManagement = () =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    readShellSnapshot: () =>
      Effect.succeed(
        Effect.succeed({
          threads: [shellThread],
          archivedThreads: [],
        } as never),
      ),
    getThreadSnapshot: (threadId) =>
      postDispatchState.knownThreadIds.has(threadId)
        ? Effect.succeed({
            projection: projectionFixture(),
            snapshotSequence: 1,
          })
        : Effect.fail({ cause: new ProjectionStoreThreadNotFoundError({ threadId }) }),
    dispatch: (command) => {
      if (postDispatchState.failDispatch) {
        return Effect.fail({ _tag: "OrchestratorV2RejectedCommandError" } as never);
      }
      if (command.type === "message.dispatch") {
        postDispatchState.calls.push(command);
      }
      return Effect.succeed({ sequence: 1, storedEvents: [] });
    },
    getThreadEventSequence: () => Effect.succeed(1),
    streamStoredEventsFrom: () => Stream.never,
  });

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";

class BotTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.botAdmin)
  .add(EnvironmentHttpApi.groups.bot) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ec-bot-http-test-" })));

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(BotCredentialStore.layerMemory),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);

const launchState = {
  launches: [] as Array<ThreadLaunchService.ThreadLaunchInput>,
  launchedThreads: new Map<string, ThreadLaunchService.ThreadLaunchResult>(),
};

const projectCatalogState = {
  shells: [
    {
      id: ProjectId.make("project-bot"),
      title: "Project Bot",
      workspaceRoot: "/workspace/bot",
      archivedAt: null,
      pinnedAt: null,
      scripts: [],
      createdAt: threadNow,
      updatedAt: threadNow,
    },
  ] as Array<{
    id: typeof ProjectId.Type;
    title: string;
    workspaceRoot: string;
    archivedAt: null;
    pinnedAt: string | null;
    scripts: [];
    createdAt: typeof threadNow;
    updatedAt: typeof threadNow;
  }>,
};

const layerProjectServiceTest = Layer.succeed(
  ProjectService.ProjectService,
  ProjectService.ProjectService.of({
    getById: (projectId) => {
      const shell = projectCatalogState.shells.find((entry) => entry.id === projectId);
      if (shell === undefined) {
        return Effect.succeed(Option.none());
      }
      return Effect.succeed(
        Option.some({
          id: shell.id,
          title: shell.title,
          workspaceRoot: shell.workspaceRoot,
          deletedAt: null,
        } as never),
      );
    },
    listShells: () => Effect.succeed(projectCatalogState.shells as never),
  } as never),
);

const layerThreadLaunchTest = Layer.succeed(
  ThreadLaunchService.ThreadLaunchService,
  ThreadLaunchService.ThreadLaunchService.of({
    launch: (input) =>
      Effect.sync(() => {
        launchState.launches.push(input);
        const commandKey = `${input.commandId}`;
        if (launchState.launchedThreads.has(commandKey)) {
          return {
            ...launchState.launchedThreads.get(commandKey)!,
            resumed: true,
          };
        }
        const threadId =
          input.threadId ?? ThreadId.make(`thread-launched-${launchState.launches.length}`);
        const result: ThreadLaunchService.ThreadLaunchResult = {
          threadId,
          projection: {
            ...projectionFixture(),
            thread: {
              ...projectionFixture().thread,
              id: threadId,
              projectId: input.projectId,
              title: input.title,
            },
          },
          resumed: false,
        };
        launchState.launchedThreads.set(commandKey, result);
        return result;
      }),
  } as never),
);

const layerRoutes = HttpApiBuilder.layer(BotTestApi).pipe(
  Layer.provide(botHttp.layerBotAdmin),
  Layer.provide(botHttp.layerBotRoutes),
  Layer.provide(BotCredentialStore.layerMemory),
  Layer.provide(layerBotPostAuditTest),
  Layer.provide(AuthHttp.layer),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provideMerge(layerEnvironmentAuth),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      NodeFileSystem.layer,
      EffectNodePath.layer,
    ),
  ),
  Layer.provide(layerThreadManagement()),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerThreadLaunchTest),
  Layer.provide(layerBotTeamSettings),
  Layer.provide(layerBotTeamProviders),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const devCookie = (handler: (req: Request) => Promise<Response>) =>
  handler(
    new Request("http://127.0.0.1/api/auth/browser-session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encodeJson({ credential: DEV_TOKEN }),
    }),
  ).then((response) => {
    const cookie = response.headers
      .getSetCookie()
      .find((entry) => entry.startsWith("ec_dev_session_"));
    return cookie?.split(";", 1)[0] ?? "";
  });

it.effect("rejects unauthorized bot credential mint and revoke", () =>
  Effect.gen(function* () {
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const mint = await env.handler(
            new Request("http://127.0.0.1/api/auth/bot-credentials", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeJson({ name: "Procury", scope: "read" }),
            }),
          );
          expect(mint.status).toBe(401);
          const revoke = await env.handler(
            new Request("http://127.0.0.1/api/auth/bot-credentials/revoke", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeJson({ id: "bot-1" }),
            }),
          );
          expect(revoke.status).toBe(401);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("mint, auth, revoke, and never echoes the token in errors", () =>
  Effect.gen(function* () {
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const cookie = await devCookie((request) => env.handler(request));
          const mint = await env.handler(
            new Request("http://127.0.0.1/api/auth/bot-credentials", {
              method: "POST",
              headers: { cookie, "content-type": "application/json" },
              body: encodeJson({ name: "Procury", scope: "read" }),
            }),
          );
          expect(mint.status).toBe(200);
          const minted = (await mint.json()) as { id: string; token: string };
          const secret = minted.token;

          const missing = await env.handler(new Request("http://127.0.0.1/bot/v1/threads"));
          expect(missing.status).toBe(401);
          expect(JSON.stringify(await missing.json())).not.toContain(secret);

          const bad = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              headers: { authorization: "Bearer ecbt_not-a-real-token" },
            }),
          );
          expect(bad.status).toBe(401);
          expect(JSON.stringify(await bad.json())).not.toContain("ecbt_not-a-real-token");

          const ok = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              headers: { authorization: `Bearer ${secret}` },
            }),
          );
          expect(ok.status).toBe(200);
          const body = (await ok.json()) as { threads: Array<{ id: string }> };
          expect(body.threads[0]).toMatchObject({
            id: botThreadId,
            title: "Bot read",
            status: "running",
            updatedAt: "2026-01-15T10:00:00.000-05:00",
          });
          expect(JSON.stringify(body)).not.toContain(secret);

          const revoked = await env.handler(
            new Request("http://127.0.0.1/api/auth/bot-credentials/revoke", {
              method: "POST",
              headers: { cookie, "content-type": "application/json" },
              body: encodeJson({ id: minted.id }),
            }),
          );
          expect(revoked.status).toBe(200);

          const afterRevoke = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              headers: { authorization: `Bearer ${secret}` },
            }),
          );
          expect(afterRevoke.status).toBe(401);
          expect(JSON.stringify(await afterRevoke.json())).not.toContain(secret);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("read-only bot tokens cannot post messages", () =>
  Effect.gen(function* () {
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const cookie = await devCookie((request) => env.handler(request));
          const mint = await env.handler(
            new Request("http://127.0.0.1/api/auth/bot-credentials", {
              method: "POST",
              headers: { cookie, "content-type": "application/json" },
              body: encodeJson({ name: "Reader", scope: "read" }),
            }),
          );
          const { token } = (await mint.json()) as { token: string };
          const post = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads/thread-1/messages", {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: encodeJson({ text: "hello" }),
            }),
          );
          expect(post.status).toBe(403);
          const body = await post.json();
          expect(body).toMatchObject({
            code: "insufficient_scope",
            requiredPermission: "bot:post",
          });
          expect(body).not.toHaveProperty("token");
          expect(JSON.stringify(body)).not.toContain(token);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("refuses non-loopback bot peers and allows loopback", () =>
  Effect.gen(function* () {
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const cookie = await devCookie((request) => env.handler(request));
          const mint = await env.handler(
            new Request("http://127.0.0.1/api/auth/bot-credentials", {
              method: "POST",
              headers: { cookie, "content-type": "application/json" },
              body: encodeJson({ name: "Lan", scope: "read" }),
            }),
          );
          const { token } = (await mint.json()) as { token: string };

          const refused = await env.handler(
            new Request("http://203.0.113.5/bot/v1/threads", {
              headers: { authorization: `Bearer ${token}`, host: "203.0.113.5" },
            }),
          );
          expect(refused.status).toBe(403);
          expect(await refused.json()).toMatchObject({ code: "peer_refused" });

          const allowed = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              headers: { authorization: `Bearer ${token}` },
            }),
          );
          expect(allowed.status).toBe(200);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("serves JSON from /bot/v1 instead of the SPA shell", () =>
  Effect.gen(function* () {
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const response = await env.handler(new Request("http://127.0.0.1/bot/v1/threads"));
          expect(response.status).toBe(401);
          const body = await response.text();
          expect(body).toMatch(/"code":"auth_invalid"/);
          expect(body).not.toContain("<html");
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const mintReadBotToken = (handler: (req: Request) => Promise<Response>) =>
  devCookie(handler).then(async (cookie) => {
    const mint = await handler(
      new Request("http://127.0.0.1/api/auth/bot-credentials", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: encodeJson({ name: "Reader", scope: "read" }),
      }),
    );
    return (await mint.json()) as { token: string };
  });

const mintPostBotToken = (handler: (req: Request) => Promise<Response>, name = "Procury") =>
  devCookie(handler).then(async (cookie) => {
    const mint = await handler(
      new Request("http://127.0.0.1/api/auth/bot-credentials", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: encodeJson({ name, scope: "post" }),
      }),
    );
    const minted = (await mint.json()) as { token: string };
    return minted;
  });

it.effect("posts bot messages with prefix, audit, and sendWithoutTeam modes", () =>
  Effect.gen(function* () {
    postDispatchState.calls.length = 0;
    postDispatchState.failDispatch = false;
    enableBotTeamAssignments();
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.gen(function* () {
          auditLinesState.length = 0;
          const { token } = yield* Effect.promise(() =>
            mintPostBotToken((request) => env.handler(request)),
          );
          const callerText = "Status update: all tests passing.";
          const botLabel = `[Bot: Procury] ${callerText}`;
          const post = (sendWithoutTeam?: boolean) =>
            Effect.promise(() => {
              postDispatchState.calls.length = 0;
              return env.handler(
                new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}/messages`, {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${token}`,
                    "content-type": "application/json",
                  },
                  body: encodeJson(
                    sendWithoutTeam === undefined
                      ? { text: callerText }
                      : { text: callerText, sendWithoutTeam },
                  ),
                }),
              );
            });
          const omitted = yield* post();
          expect(omitted.status).toBe(200);
          const omittedBody = (yield* Effect.promise(() => omitted.json())) as {
            messageId: string;
          };
          expect(postDispatchState.calls).toHaveLength(1);
          expect(postDispatchState.calls[0]?.text).toContain("You are leading an agent team");
          expect(postDispatchState.calls[0]?.text).toContain("Teammates:");
          expect(postDispatchState.calls[0]?.text).toContain(botLabel);
          expect(postDispatchState.calls[0]?.messageId).toBe(omittedBody.messageId);
          expect(postDispatchState.calls[0]?.createdBy).toBe("user");
          expect(postDispatchState.calls[0]?.creationSource).toBe("web");
          expect(postDispatchState.calls[0]?.modelSelection).toEqual({
            instanceId: botOrchestratorId,
            model: "composer-lead",
          });

          const withoutTeam = yield* post(true);
          expect(withoutTeam.status).toBe(200);
          expect(postDispatchState.calls).toHaveLength(1);
          expect(postDispatchState.calls[0]?.text).toBe(botLabel);
          expect(postDispatchState.calls[0]?.text).not.toContain("You are leading an agent team");
          expect(postDispatchState.calls[0]?.modelSelection).toBeUndefined();

          const withTeam = yield* post(false);
          expect(withTeam.status).toBe(200);
          expect(postDispatchState.calls).toHaveLength(1);
          expect(postDispatchState.calls[0]?.text).toContain("You are leading an agent team");
          expect(postDispatchState.calls[0]?.text).toContain(botLabel);
          expect(postDispatchState.calls[0]?.modelSelection).toEqual({
            instanceId: botOrchestratorId,
            model: "composer-lead",
          });
          const withTeamBody = (yield* Effect.promise(() => withTeam.json())) as {
            messageId: string;
          };

          const lines = [...auditLinesState];
          expect(lines).toHaveLength(3);
          auditLinesState.length = 0;
          const reloaded = yield* Effect.gen(function* () {
            const audit = yield* BotPostAudit.BotPostAudit;
            yield* audit.reload();
            return yield* audit.readLines();
          }).pipe(Effect.provide(layerBotPostAuditTest));
          expect(reloaded).toHaveLength(3);
          const last = lines.at(-1);
          expect(last).toMatchObject({
            botName: "Procury",
            threadId: botThreadId,
            messageId: withTeamBody.messageId,
            textLength: callerText.length,
          });
          expect(JSON.stringify(last)).not.toContain(token);
          expect(JSON.stringify(last)).not.toContain(callerText);
          expect(last?.recordedAt).toMatch(/-0[45]:00$/);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(() => disableBotTeamAssignments())),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("rejects bot posts without writing audit lines", () =>
  Effect.gen(function* () {
    postDispatchState.calls.length = 0;
    postDispatchState.failDispatch = false;
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          auditLinesState.length = 0;
          const linesBefore = auditLinesState.length;

          const { token: readToken } = await mintReadBotToken((request) => env.handler(request));
          const readOnly = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}/messages`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${readToken}`,
                "content-type": "application/json",
              },
              body: encodeJson({ text: "hello" }),
            }),
          );
          expect(readOnly.status).toBe(403);
          expect(postDispatchState.calls).toHaveLength(0);

          const { token: postToken } = await mintPostBotToken((request) => env.handler(request));
          const unknown = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${unknownThreadId}/messages`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${postToken}`,
                "content-type": "application/json",
              },
              body: encodeJson({ text: "hello" }),
            }),
          );
          expect(unknown.status).toBe(404);

          const empty = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}/messages`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${postToken}`,
                "content-type": "application/json",
              },
              body: encodeJson({ text: "   " }),
            }),
          );
          expect(empty.status).toBe(400);

          postDispatchState.failDispatch = true;
          const failed = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}/messages`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${postToken}`,
                "content-type": "application/json",
              },
              body: encodeJson({ text: "should fail" }),
            }),
          );
          expect(failed.status).toBeGreaterThanOrEqual(500);

          expect(auditLinesState).toHaveLength(linesBefore);
          expect(JSON.stringify(auditLinesState)).not.toContain(postToken);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reads threads with messages, subagents, checklist, and ET offsets", () =>
  Effect.gen(function* () {
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const { token } = await mintReadBotToken((request) => env.handler(request));
          const response = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}?limit=1`, {
              headers: { authorization: `Bearer ${token}` },
            }),
          );
          expect(response.status).toBe(200);
          const body = await response.json();
          expect(body).toMatchObject({
            id: botThreadId,
            status: "running",
            subagents: [{ id: "subagent-1", status: "running" }],
            checklist: { items: [{ id: "step-1", text: "Ship", status: "pending" }] },
          });
          expect(body.messages).toHaveLength(1);
          expect(body.messages[0]).toMatchObject({ id: "msg-1" });
          expect(body.messages[0].createdAt).toBe("2026-01-01T07:00:00.000-05:00");
          expect(body.nextCursor).toBe("msg-1");

          const tail = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}?cursor=msg-1`, {
              headers: { authorization: `Bearer ${token}` },
            }),
          );
          const paged = await tail.json();
          expect(paged.messages).toHaveLength(1);
          expect(paged.messages[0]).toMatchObject({ id: "msg-2" });
          expect(paged.messages[0].createdAt).toBe("2026-07-01T08:00:00.000-04:00");
          expect(paged.nextCursor).toBeNull();

          const bad = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}?cursor=missing`, {
              headers: { authorization: `Bearer ${token}` },
            }),
          );
          expect(bad.status).toBe(400);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "rejects bot thread creation with read-only tokens, invalid projects, or empty messages",
  () =>
    Effect.gen(function* () {
      launchState.launches.length = 0;
      const handler = yield* Effect.sync(() =>
        HttpRouter.toWebHandler(layerRoutes, { disableLogger: false }),
      );
      yield* Effect.acquireUseRelease(
        Effect.succeed(handler),
        (env) =>
          Effect.promise(async () => {
            const { token: readToken } = await mintReadBotToken((request) => env.handler(request));
            const readOnly = await env.handler(
              new Request("http://127.0.0.1/bot/v1/threads", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${readToken}`,
                  "content-type": "application/json",
                },
                body: encodeJson({ message: "hello" }),
              }),
            );
            expect(readOnly.status).toBe(403);
            expect(await readOnly.json()).toMatchObject({
              code: "insufficient_scope",
              requiredPermission: "bot:post",
            });
            expect(launchState.launches).toHaveLength(0);

            const { token: postToken } = await mintPostBotToken((request) => env.handler(request));
            const invalidProject = await env.handler(
              new Request("http://127.0.0.1/bot/v1/threads", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${postToken}`,
                  "content-type": "application/json",
                },
                body: encodeJson({ projectId: "non-existent-proj", message: "hello" }),
              }),
            );
            expect(invalidProject.status).toBe(404);
            expect(await invalidProject.json()).toMatchObject({
              code: "not_found",
              reason: "project_not_found",
            });
            expect(launchState.launches).toHaveLength(0);

            const emptyMessage = await env.handler(
              new Request("http://127.0.0.1/bot/v1/threads", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${postToken}`,
                  "content-type": "application/json",
                },
                body: encodeJson({ message: "   " }),
              }),
            );
            expect(emptyMessage.status).toBe(400);
            expect(launchState.launches).toHaveLength(0);
          }),
        (env) => Effect.promise(() => env.dispose()),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("lists bot projects and resolves default project selection on create", () =>
  Effect.gen(function* () {
    launchState.launches.length = 0;
    projectCatalogState.shells = [
      {
        id: ProjectId.make("project-alpha"),
        title: "Alpha",
        workspaceRoot: "/workspace/alpha",
        archivedAt: null,
        pinnedAt: null,
        scripts: [],
        createdAt: threadNow,
        updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      },
      {
        id: ProjectId.make("project-pinned"),
        title: "Pinned",
        workspaceRoot: "/workspace/pinned",
        archivedAt: null,
        pinnedAt: "2026-02-01T00:00:00.000Z",
        scripts: [],
        createdAt: threadNow,
        updatedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      },
    ];
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const unauthorized = await env.handler(new Request("http://127.0.0.1/bot/v1/projects"));
          expect(unauthorized.status).toBe(401);

          const { token: readToken } = await mintReadBotToken((request) => env.handler(request));
          const list = await env.handler(
            new Request("http://127.0.0.1/bot/v1/projects", {
              headers: { authorization: `Bearer ${readToken}` },
            }),
          );
          expect(list.status).toBe(200);
          const catalog = (await list.json()) as {
            projects: Array<{ id: string; title: string; workspaceRoot: string }>;
          };
          expect(catalog.projects).toEqual([
            { id: "project-alpha", title: "Alpha", workspaceRoot: "/workspace/alpha" },
            { id: "project-pinned", title: "Pinned", workspaceRoot: "/workspace/pinned" },
          ]);

          const { token: postToken } = await mintPostBotToken((request) => env.handler(request));
          const createDefault = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              method: "POST",
              headers: {
                authorization: `Bearer ${postToken}`,
                "content-type": "application/json",
              },
              body: encodeJson({ message: "hello default project" }),
            }),
          );
          expect(createDefault.status).toBe(200);
          expect(launchState.launches).toHaveLength(1);
          expect(launchState.launches[0]?.projectId).toBe("project-pinned");
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("returns project_not_found when the bot create catalog is empty", () =>
  Effect.gen(function* () {
    launchState.launches.length = 0;
    projectCatalogState.shells = [];
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const { token: postToken } = await mintPostBotToken((request) => env.handler(request));
          const create = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              method: "POST",
              headers: {
                authorization: `Bearer ${postToken}`,
                "content-type": "application/json",
              },
              body: encodeJson({ message: "hello" }),
            }),
          );
          expect(create.status).toBe(404);
          expect(await create.json()).toMatchObject({
            code: "not_found",
            reason: "project_not_found",
          });
          expect(launchState.launches).toHaveLength(0);

          const { token: readToken } = await mintReadBotToken((request) => env.handler(request));
          const list = await env.handler(
            new Request("http://127.0.0.1/bot/v1/projects", {
              headers: { authorization: `Bearer ${readToken}` },
            }),
          );
          expect(list.status).toBe(200);
          expect(await list.json()).toEqual({ projects: [] });
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("creates bot thread with formatted prefix, audit, and ensures idempotent retry", () =>
  Effect.gen(function* () {
    enableBotTeamAssignments();
    launchState.launches.length = 0;
    launchState.launchedThreads.clear();
    auditLinesState.length = 0;
    projectCatalogState.shells = [
      {
        id: ProjectId.make("project-bot"),
        title: "Project Bot",
        workspaceRoot: "/workspace/bot",
        archivedAt: null,
        pinnedAt: null,
        scripts: [],
        createdAt: threadNow,
        updatedAt: threadNow,
      },
    ];
    const handler = yield* Effect.sync(() =>
      HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
    );
    yield* Effect.acquireUseRelease(
      Effect.succeed(handler),
      (env) =>
        Effect.promise(async () => {
          const { token } = await mintPostBotToken((request) => env.handler(request), "Procury");
          const createPayload = {
            projectId: "project-bot",
            title: "Procury Investigation",
            message: "Investigate performance regression",
            commandId: "bot-cmd-12345",
          };

          const create = (payload: typeof createPayload) =>
            env.handler(
              new Request("http://127.0.0.1/bot/v1/threads", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: encodeJson(payload),
              }),
            );
          const denied = await create({
            ...createPayload,
            commandId: "server:checklist-cap-approved:fixture",
          });
          expect(denied.status).toBe(400);
          expect(launchState.launches).toHaveLength(0);

          const createRes = await create(createPayload);
          expect(createRes.status).toBe(200);
          const body = (await createRes.json()) as { threadId: string };
          expect(body.threadId).toBe("bot-cmd-12345");
          expect(launchState.launches).toHaveLength(1);
          expect(launchState.launches[0]?.initialMessage?.text).toContain(
            "You are leading an agent team",
          );
          expect(launchState.launches[0]?.initialMessage?.text).toContain(
            "[Bot: Procury] Investigate performance regression",
          );
          expect(launchState.launches[0]?.modelSelection).toEqual({
            instanceId: botOrchestratorId,
            model: "composer-lead",
          });
          expect(launchState.launches[0]?.title).toBe("Procury Investigation");
          expect(launchState.launches[0]?.projectId).toBe("project-bot");

          launchState.launches.length = 0;
          const plainCreate = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: encodeJson({
                ...createPayload,
                commandId: "bot-cmd-plain-team",
                sendWithoutTeam: true,
              }),
            }),
          );
          expect(plainCreate.status).toBe(200);
          expect(launchState.launches[0]?.initialMessage?.text).toBe(
            "[Bot: Procury] Investigate performance regression",
          );
          expect(launchState.launches[0]?.initialMessage?.text).not.toContain(
            "You are leading an agent team",
          );

          expect(auditLinesState).toHaveLength(2);
          expect(auditLinesState[0]).toMatchObject({
            botName: "Procury",
            threadId: "bot-cmd-12345",
            textLength: createPayload.message.length,
          });

          // Retrying with the same commandId returns the same thread ID and creates exactly one thread
          const retryRes = await env.handler(
            new Request("http://127.0.0.1/bot/v1/threads", {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: encodeJson(createPayload),
            }),
          );
          expect(retryRes.status).toBe(200);
          const retryBody = (await retryRes.json()) as { threadId: string };
          expect(retryBody.threadId).toBe(body.threadId);
          expect(launchState.launchedThreads.size).toBe(2);
          // And audit log has 3 records (team create, plain create, retry)
          expect(auditLinesState).toHaveLength(3);
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(() => disableBotTeamAssignments())),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);
