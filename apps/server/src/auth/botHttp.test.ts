import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as EffectNodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi, type OrchestrationV2ServerCommand } from "@egresscode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as PlatformError from "effect/PlatformError";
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
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as Stream from "effect/Stream";
import {
  DEFAULT_SERVER_SETTINGS,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  UsageDay,
  UsageLimitSourceId,
  type AgentTeam,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  type UsageLimitSourceSnapshot,
  type UsageSummary,
} from "@egresscode/contracts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageService from "../usage/UsageService.ts";

const botOrchestratorId = ProviderInstanceId.make("orch-inst");
const botCoderId = ProviderInstanceId.make("coder-inst");

const botTeamTestState = {
  roleAssignments: undefined as
    | Record<string, { readonly instanceId: ProviderInstanceId; readonly model: string }>
    | undefined,
  agentTeams: undefined as ReadonlyArray<AgentTeam> | undefined,
  defaultModelSelection: undefined as ModelSelection | null | undefined,
  providerInstances: undefined as ServerSettingsValue["providerInstances"] | undefined,
  projectSettingsOverrides: undefined as
    | ServerSettingsValue["projectSettingsOverrides"]
    | undefined,
  providerModelPreferences: undefined as
    | ServerSettingsValue["providerModelPreferences"]
    | undefined,
  providers: undefined as ReadonlyArray<ServerProvider> | undefined,
  usageSummary: null as UsageSummary | null,
  limitSources: [] as ReadonlyArray<UsageLimitSourceSnapshot>,
  threadMessagesOverride: undefined as OrchestrationV2ThreadProjection["messages"] | undefined,
};

const readyTeamProvider = (instanceId: ProviderInstanceId, displayName: string, model: string) => ({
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
  slashCommands: [],
  skills: [],
});

const layerBotTeamSettings = Layer.mock(ServerSettings.ServerSettingsService)({
  getSettings: Effect.sync(() => ({
    ...DEFAULT_SERVER_SETTINGS,
    ...(botTeamTestState.agentTeams !== undefined
      ? { agentTeams: botTeamTestState.agentTeams }
      : {}),
    ...(botTeamTestState.defaultModelSelection !== undefined
      ? { defaultModelSelection: botTeamTestState.defaultModelSelection }
      : {}),
    ...(botTeamTestState.providerInstances !== undefined
      ? { providerInstances: botTeamTestState.providerInstances }
      : {}),
    ...(botTeamTestState.projectSettingsOverrides !== undefined
      ? { projectSettingsOverrides: botTeamTestState.projectSettingsOverrides }
      : {}),
    ...(botTeamTestState.providerModelPreferences !== undefined
      ? { providerModelPreferences: botTeamTestState.providerModelPreferences }
      : {}),
    ...(botTeamTestState.roleAssignments !== undefined
      ? { agentRoleAssignments: botTeamTestState.roleAssignments }
      : {}),
  })),
});

const layerBotTeamProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
  getProviders: Effect.sync(
    () =>
      botTeamTestState.providers ?? [
        readyTeamProvider(botOrchestratorId, "Orchestrator", "composer-lead"),
        readyTeamProvider(botCoderId, "Coder Prov", "composer-coder"),
      ],
  ),
});

const layerUsageServiceTest = Layer.mock(UsageService.UsageService)({
  readSummary: (input) =>
    botTeamTestState.usageSummary !== null
      ? Effect.succeed({
          ...botTeamTestState.usageSummary,
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          buckets: botTeamTestState.usageSummary.buckets.map((bucket) => ({
            ...bucket,
            day: input.sinceDay,
          })),
        })
      : Effect.die(new Error("no usage summary configured")),
});

const layerUsageLimitSourcesTest = Layer.mock(UsageLimitSources.UsageLimitSources)({
  current: Effect.sync(() => botTeamTestState.limitSources),
});

const enableBotTeamAssignments = () => {
  botTeamTestState.roleAssignments = {
    orchestrator: { instanceId: botOrchestratorId, model: "composer-lead" },
    coder: { instanceId: botCoderId, model: "composer-coder" },
  };
};

const disableBotTeamAssignments = () => {
  botTeamTestState.roleAssignments = undefined;
  botTeamTestState.agentTeams = undefined;
  botTeamTestState.defaultModelSelection = undefined;
  botTeamTestState.providerInstances = undefined;
  botTeamTestState.projectSettingsOverrides = undefined;
  botTeamTestState.providerModelPreferences = undefined;
  botTeamTestState.providers = undefined;
  botTeamTestState.usageSummary = null;
  botTeamTestState.limitSources = [];
  botTeamTestState.threadMessagesOverride = undefined;
};

const threadNow = DateTime.makeUnsafe("2026-01-15T15:00:00.000Z");
const botThreadId = ThreadId.make("thread-bot-read");
const unknownThreadId = ThreadId.make("thread-bot-unknown");

const postDispatchState = {
  calls: [] as Array<Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>>,
  failDispatch: false,
  failAudit: false,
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
      postDispatchState.failAudit
        ? Effect.fail(
            PlatformError.badArgument({ module: "FileSystem", method: "writeFileString" }),
          )
        : Effect.sync(() => {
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
    messages: botTeamTestState.threadMessagesOverride ?? [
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
  }) as unknown as OrchestrationV2ThreadProjection;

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
            schemaVersion: 1,
            projection: projectionFixture(),
            snapshotSequence: 1,
          })
        : Effect.fail({ cause: new ProjectionStoreThreadNotFoundError({ threadId }) } as never),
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
    id: ProjectId;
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
    getById: (projectId: ProjectId) => {
      const shell = projectCatalogState.shells.find((entry) => entry.id === projectId);
      if (shell === undefined) {
        return Effect.succeedNone;
      }
      return Effect.succeedSome({
        id: shell.id,
        title: shell.title,
        workspaceRoot: shell.workspaceRoot,
        deletedAt: null,
      } as never);
    },
    listShells: () => Effect.succeed(projectCatalogState.shells as never),
  } as never),
);

const layerThreadLaunchTest = Layer.succeed(
  ThreadLaunchService.ThreadLaunchService,
  ThreadLaunchService.ThreadLaunchService.of({
    launch: (input: ThreadLaunchService.ThreadLaunchInput) =>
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
  Layer.provide(layerUsageServiceTest),
  Layer.provide(layerUsageLimitSourcesTest),
);

const createBotTestHandler = (disableLogger = true) => {
  const web = HttpRouter.toWebHandler(layerRoutes, { disableLogger });
  const emptyContext = Context.empty();
  return {
    handler: (request: Request) => web.handler(request, emptyContext as never),
    dispose: web.dispose,
  };
};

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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    return (await mint.json()) as { id: string; token: string };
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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

          postDispatchState.failAudit = true;
          const accepted = yield* post(true).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                postDispatchState.failAudit = false;
              }),
            ),
          );
          expect(accepted.status).toBe(200);
          expect(postDispatchState.calls).toHaveLength(1);
          expect(yield* Effect.promise(() => accepted.json())).toEqual({
            messageId: postDispatchState.calls[0]?.messageId,
          });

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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
          const body = (await response.json()) as {
            readonly messages: ReadonlyArray<{ readonly id: string; readonly createdAt: string }>;
            readonly nextCursor: string | null;
          };
          expect(body).toMatchObject({
            id: botThreadId,
            status: "running",
            subagents: [{ id: "subagent-1", status: "running" }],
            checklist: { items: [{ id: "step-1", text: "Ship", status: "pending" }] },
          });
          expect(body.messages).toHaveLength(1);
          expect(body.messages[0]).toMatchObject({ id: "msg-1" });
          expect(body.messages[0]?.createdAt).toBe("2026-01-01T07:00:00.000-05:00");
          expect(body.nextCursor).toBe("msg-1");

          const tail = await env.handler(
            new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}?cursor=msg-1`, {
              headers: { authorization: `Bearer ${token}` },
            }),
          );
          const paged = (await tail.json()) as {
            readonly messages: ReadonlyArray<{ readonly id: string; readonly createdAt: string }>;
            readonly nextCursor: string | null;
          };
          expect(paged.messages).toHaveLength(1);
          expect(paged.messages[0]).toMatchObject({ id: "msg-2" });
          expect(paged.messages[0]?.createdAt).toBe("2026-07-01T08:00:00.000-04:00");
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
      const handler = yield* Effect.sync(() => createBotTestHandler(false));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
    const handler = yield* Effect.sync(() => createBotTestHandler(true));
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
          const body = (await createRes.json()) as {
            threadId: string;
            team?: {
              id: string;
              label: string;
              isDefault: boolean;
              orchestrator: { instanceId: string; model: string } | null;
            } | null;
          };
          expect(body.threadId).toBe("bot-cmd-12345");
          expect(body.team).toEqual({
            id: "team1",
            label: "Team 1",
            isDefault: true,
            orchestrator: {
              instanceId: botOrchestratorId,
              model: "composer-lead",
            },
          });
          expect(launchState.launches).toHaveLength(1);
          expect(launchState.launches[0]?.initialMessage?.text).toBe(
            "[Bot: Procury] Investigate performance regression",
          );
          expect(launchState.launches[0]?.initialMessage?.teamSlot).toBe("team1");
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
          const plainBody = (await plainCreate.json()) as {
            threadId: string;
            team?: unknown;
          };
          expect(plainBody.team).toBeNull();
          expect(launchState.launches[0]?.initialMessage?.text).toBe(
            "[Bot: Procury] Investigate performance regression",
          );
          expect(launchState.launches[0]?.initialMessage?.teamSlot).toBeNull();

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

          postDispatchState.failAudit = true;
          try {
            const accepted = await env.handler(
              new Request("http://127.0.0.1/bot/v1/threads", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: encodeJson({ ...createPayload, commandId: "bot-cmd-audit-failed" }),
              }),
            );
            expect(accepted.status).toBe(200);
            expect(await accepted.json()).toMatchObject({ threadId: "bot-cmd-audit-failed" });
            expect(launchState.launchedThreads.size).toBe(3);
            expect(auditLinesState).toHaveLength(3);
          } finally {
            postDispatchState.failAudit = false;
          }
        }),
      (env) => Effect.promise(() => env.dispose()),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(() => disableBotTeamAssignments())),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect(
  "lists bot teams and models with deduplicated usage, ET quota windows, and zero secret leakage",
  () =>
    Effect.gen(function* () {
      const claudeId = ProviderInstanceId.make("claude-main");
      const codexId = ProviderInstanceId.make("codex-main");
      const geminiId = ProviderInstanceId.make("antigravity-main");
      botTeamTestState.providers = [
        {
          instanceId: claudeId,
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Code",
          enabled: true,
          installed: true,
          version: "2.1.0",
          status: "ready",
          availability: "available",
          auth: { status: "authenticated" },
          checkedAt: "2026-04-10T00:00:00.000Z",
          runtimePaths: {
            homePath: "C:\\Users\\secret\\.claude",
            shadowHomePath: null,
          },
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Claude Opus 4.6",
              isCustom: false,
              capabilities: null,
            },
          ],
          usageLimits: {
            checkedAt: "2026-01-15T15:00:00.000Z",
            credentialFingerprint: "secret-fp-claude",
            windows: [
              {
                id: "session",
                kind: "session",
                label: "5h Session",
                usedPercent: 25,
                resetsAt: "2026-01-15T20:00:00.000Z",
                windowDurationMins: 300,
              },
            ],
          },
        },
        {
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          availability: "available",
          auth: { status: "authenticated" },
          checkedAt: "2026-04-10T00:00:00.000Z",
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
        },
        {
          instanceId: geminiId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          availability: "available",
          auth: { status: "authenticated" },
          checkedAt: "2026-04-10T00:00:00.000Z",
          models: [
            { slug: "gemini-3-pro", name: "Gemini 3 Pro", isCustom: false, capabilities: null },
          ],
          usageLimits: {
            checkedAt: "2026-01-15T15:00:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed", message: "Quota probe timed out" },
          },
        },
        {
          instanceId: ProviderInstanceId.make("codex-unauth"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex Unauth",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          availability: "available",
          auth: { status: "unauthenticated", email: "codex-secret@example.com" },
          checkedAt: "2026-04-10T00:00:00.000Z",
          models: [
            { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null },
          ],
          usageLimits: {
            checkedAt: "2026-01-15T15:00:00.000Z",
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: 'Codex probe failed with CODEX_HOME set to "C:\\Users\\secret\\.codex-home"',
            },
          },
        },
      ] as unknown as ReadonlyArray<ServerProvider>;

      botTeamTestState.defaultModelSelection = { instanceId: claudeId, model: "claude-opus-4-6" };
      botTeamTestState.agentTeams = [
        {
          id: "team1",
          label: "T.Claude",
          assignments: {
            orchestrator: { instanceId: claudeId, model: "claude-opus-4-6" },
            coder: { instanceId: claudeId, model: "claude-opus-4-6" },
            reviewer: { instanceId: codexId, model: "gpt-5.4" },
          },
        },
        {
          id: "team2",
          label: "T.Gemini",
          assignments: {
            orchestrator: { instanceId: geminiId, model: "gemini-3-pro" },
            coder: { instanceId: codexId, model: "gpt-5.4" },
          },
        },
        {
          id: "team3",
          label: "T.Unauth",
          assignments: {
            orchestrator: { instanceId: geminiId, model: "gemini-3-pro" },
            coder: {
              instanceId: ProviderInstanceId.make("codex-unauth"),
              model: "gpt-5.4-mini",
            },
          },
        },
      ];

      const fixedDay = UsageDay.make("2026-01-15");

      botTeamTestState.usageSummary = {
        contractVersion: 6,
        readAt: "2026-01-15T15:00:00.000Z",
        timeZone: "America/New_York",
        sinceDay: fixedDay,
        untilDay: fixedDay,
        buckets: [
          {
            day: fixedDay,
            provider: "claude",
            model: "claude-opus-4-6",
            sourcePath: "C:\\Users\\secret\\.claude\\projects\\secret.jsonl",
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 50,
              cacheCreationTokens: 25,
              outputTokens: 40,
              reasoningTokens: 10,
            },
            costUsd: 1.5,
            cacheSavingsUsd: 0.2,
            costSource: "modelPriced",
            records: 3,
            unpricedRecords: 0,
            sessions: 1,
          },
          {
            day: fixedDay,
            provider: "codex",
            model: "gpt-5.4",
            totals: {
              uncachedInputTokens: 200,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 60,
              reasoningTokens: 0,
            },
            costUsd: 0.5,
            cacheSavingsUsd: 0,
            costSource: "modelPriced",
            records: 2,
            unpricedRecords: 0,
            sessions: 1,
          },
        ],
        sources: [],
        pricing: {
          status: "fresh",
          source: "litellm",
          fetchedAt: null,
          knownModels: 2,
        },
        scanDurationMs: 5,
      };

      botTeamTestState.limitSources = [
        {
          id: UsageLimitSourceId.make("hub-1"),
          kind: "cliproxy",
          label: "Hub 1",
          endpoint: "https://hub.internal",
          checkedAt: "2026-01-15T15:00:00.000Z",
          accounts: [
            {
              id: "acct-1",
              driver: ProviderDriverKind.make("codex"),
              email: "private-user@example.com",
              usageLimits: {
                checkedAt: "2026-01-15T15:00:00.000Z",
                credentialFingerprint: "secret-fp-codex",
                windows: [
                  {
                    id: "weekly",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 40,
                    resetsAt: "2026-01-20T15:00:00.000Z",
                  },
                ],
              },
            },
          ],
        },
      ];

      const handler = yield* Effect.sync(() => createBotTestHandler(true));
      yield* Effect.acquireUseRelease(
        Effect.succeed(handler),
        (env) =>
          Effect.promise(async () => {
            const unauth = await env.handler(new Request("http://127.0.0.1/bot/v1/teams"));
            expect(unauth.status).toBe(401);

            const { id: readId, token: readToken } = await mintReadBotToken((req) =>
              env.handler(req),
            );

            const nonLoopback = await env.handler(
              new Request("http://203.0.113.5/bot/v1/teams", {
                headers: { authorization: `Bearer ${readToken}`, host: "203.0.113.5" },
              }),
            );
            expect(nonLoopback.status).toBe(403);

            for (const [headerName, headerValue] of [
              ["x-forwarded-host", "evil.example.com"],
              ["x-forwarded-for", "203.0.113.5"],
              ["x-forwarded-proto", "https"],
              ["forwarded", "for=203.0.113.5"],
              ["cf-connecting-ip", "203.0.113.5"],
            ] as const) {
              const forwardedRes = await env.handler(
                new Request("http://127.0.0.1/bot/v1/teams", {
                  headers: {
                    authorization: `Bearer ${readToken}`,
                    [headerName]: headerValue,
                  },
                }),
              );
              expect(forwardedRes.status).toBe(403);
            }

            const spoofedHostReq = new Request("http://127.0.0.1/bot/v1/teams", {
              headers: { authorization: `Bearer ${readToken}`, host: "127.0.0.1" },
            });
            Object.defineProperty(spoofedHostReq, "socket", {
              value: { remoteAddress: "203.0.113.5", localAddress: "203.0.113.10" },
            });
            const spoofedHostRes = await env.handler(spoofedHostReq);
            expect(spoofedHostRes.status).toBe(403);

            const okRes = await env.handler(
              new Request("http://127.0.0.1/bot/v1/teams", {
                headers: { authorization: `Bearer ${readToken}` },
              }),
            );
            expect(okRes.status).toBe(200);
            const rawText = await okRes.text();
            expect(rawText).not.toContain(readToken);
            expect(rawText).not.toContain("private-user@example.com");
            expect(rawText).not.toContain("codex-secret@example.com");
            expect(rawText).not.toContain("secret-fp-");
            expect(rawText).not.toContain("C:\\\\Users\\\\secret");
            expect(rawText).not.toContain("CODEX_HOME");
            expect(rawText).not.toContain(".codex-home");
            expect(rawText).not.toContain("runtimePaths");
            expect(rawText).not.toContain("sourcePath");

            const body = JSON.parse(rawText) as {
              defaultTeamId: string | null;
              defaultTeamLabel: string | null;
              teams: Array<{
                id: string;
                label: string;
                isDefault: boolean;
                available: boolean;
                orchestrator: { instanceId: string; model: string } | null;
                roles: Array<{ roleId: string; instanceId: string; model: string }>;
                usage: {
                  tracked: boolean;
                  totals: {
                    window: string;
                    sinceDay: string;
                    untilDay: string;
                    calls: number;
                    inputTokens: number;
                    outputTokens: number;
                    totalTokens: number;
                    costUsd: number;
                  } | null;
                  quota: {
                    checkedAt: string | null;
                    windows: Array<{
                      id: string;
                      remainingPercent: number;
                      resetsAt: string | null;
                    }>;
                    unavailableReason: string | null;
                  };
                };
              }>;
              models: Array<{
                instanceId: string;
                model: string;
                isDefault: boolean;
                available: boolean;
              }>;
            };

            expect(body.defaultTeamId).toBe("team1");
            expect(body.defaultTeamLabel).toBe("T.Claude");
            expect(body.teams).toHaveLength(3);

            const claudeTeam = body.teams.find((team) => team.id === "team1")!;
            expect(claudeTeam.isDefault).toBe(true);
            expect(claudeTeam.available).toBe(true);
            expect(claudeTeam.roles).toHaveLength(3);
            expect(claudeTeam.usage.tracked).toBe(true);
            expect(claudeTeam.usage.totals).toMatchObject({
              window: "today_et",
              calls: 5,
              inputTokens: 375,
              outputTokens: 100,
              totalTokens: 475,
              costUsd: 2.0,
            });
            expect(claudeTeam.usage.totals?.sinceDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            expect(claudeTeam.usage.totals?.untilDay).toBe(claudeTeam.usage.totals?.sinceDay);
            expect(claudeTeam.usage.quota.windows).toHaveLength(2);
            expect(claudeTeam.usage.quota.windows[0]?.remainingPercent).toBe(75);
            expect(claudeTeam.usage.quota.windows[0]?.resetsAt).toBe(
              "2026-01-15T15:00:00.000-05:00",
            );
            expect(claudeTeam.usage.quota.unavailableReason).toBeNull();

            const geminiTeam = body.teams.find((team) => team.id === "team2")!;
            expect(geminiTeam.usage.quota.windows).toHaveLength(1);
            expect(geminiTeam.usage.quota.windows[0]?.id).toBe("weekly");

            const unauthTeam = body.teams.find((team) => team.id === "team3")!;
            expect(unauthTeam.available).toBe(false);
            expect(unauthTeam.usage.quota.windows).toHaveLength(0);
            expect(unauthTeam.usage.quota.unavailableReason).toBe("probeFailed");

            expect(body.models.find((m) => m.model === "claude-opus-4-6")?.isDefault).toBe(true);
            expect(body.models.find((m) => m.model === "gpt-5.4")?.isDefault).toBe(false);
            expect(body.models.find((m) => m.model === "gpt-5.4-mini")?.available).toBe(false);

            const cookie = await devCookie((req) => env.handler(req));
            await env.handler(
              new Request("http://127.0.0.1/api/auth/bot-credentials/revoke", {
                method: "POST",
                headers: { "content-type": "application/json", cookie },
                body: encodeJson({ id: readId }),
              }),
            );
            const revokedRes = await env.handler(
              new Request("http://127.0.0.1/bot/v1/teams", {
                headers: { authorization: `Bearer ${readToken}` },
              }),
            );
            expect(revokedRes.status).toBe(401);
          }),
        (env) => Effect.promise(() => env.dispose()),
      );
    }).pipe(
      Effect.ensuring(Effect.sync(() => disableBotTeamAssignments())),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
);

it.effect(
  "selects explicit or default team on create, reports team on read, and honors teamSlot on follow-up",
  () =>
    Effect.gen(function* () {
      launchState.launches.length = 0;
      launchState.launchedThreads.clear();
      postDispatchState.calls.length = 0;
      postDispatchState.failDispatch = false;
      const claudeId = ProviderInstanceId.make("claude-main");
      const codexId = ProviderInstanceId.make("codex-main");
      const geminiId = ProviderInstanceId.make("gemini-main");
      const offlineId = ProviderInstanceId.make("offline-main");

      botTeamTestState.providers = [
        readyTeamProvider(claudeId, "Claude", "claude-opus-4-6"),
        readyTeamProvider(codexId, "Codex", "gpt-5.4"),
        readyTeamProvider(geminiId, "Gemini", "gemini-3-pro"),
        {
          ...readyTeamProvider(offlineId, "Offline", "offline-1"),
          status: "error",
        },
      ] as unknown as ReadonlyArray<ServerProvider>;

      botTeamTestState.agentTeams = [
        {
          id: "team1",
          label: "T.Claude",
          assignments: {
            orchestrator: { instanceId: claudeId, model: "claude-opus-4-6" },
            coder: { instanceId: codexId, model: "gpt-5.4" },
          },
        },
        {
          id: "team2",
          label: "T.Gemini",
          assignments: {
            orchestrator: { instanceId: geminiId, model: "gemini-3-pro" },
            coder: { instanceId: codexId, model: "gpt-5.4" },
          },
        },
        {
          id: "team3",
          label: "T.Broken",
          assignments: {
            orchestrator: { instanceId: offlineId, model: "offline-1" },
            coder: { instanceId: codexId, model: "gpt-5.4" },
          },
        },
        {
          id: "team4",
          label: "T.OfflineTeammate",
          assignments: {
            orchestrator: { instanceId: claudeId, model: "claude-opus-4-6" },
            coder: { instanceId: offlineId, model: "offline-1" },
          },
        },
        {
          id: "team5",
          label: "T.Homogeneous",
          assignments: {
            orchestrator: { instanceId: claudeId, model: "claude-opus-4-6" },
            coder: { instanceId: claudeId, model: "claude-opus-4-6" },
          },
        },
      ];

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

      const handler = yield* Effect.sync(() => createBotTestHandler(true));
      yield* Effect.acquireUseRelease(
        Effect.succeed(handler),
        (env) =>
          Effect.promise(async () => {
            const { token } = await mintPostBotToken((req) => env.handler(req), "Procury");
            const postThread = (body: unknown) =>
              env.handler(
                new Request("http://127.0.0.1/bot/v1/threads", {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${token}`,
                    "content-type": "application/json",
                  },
                  body: encodeJson(body),
                }),
              );

            const conflict = await postThread({
              projectId: "project-bot",
              message: "hi",
              team: "T.Gemini",
              sendWithoutTeam: true,
            });
            expect(conflict.status).toBe(400);
            expect(await conflict.json()).toMatchObject({
              code: "invalid_request",
              reason: "invalid_command",
            });

            const notFound = await postThread({
              projectId: "project-bot",
              message: "hi",
              team: "T.Missing",
            });
            expect(notFound.status).toBe(404);
            expect(await notFound.json()).toMatchObject({
              code: "not_found",
              reason: "team_not_found",
            });

            const unavailable = await postThread({
              projectId: "project-bot",
              message: "hi",
              team: "T.Broken",
            });
            expect(unavailable.status).toBe(400);
            expect(await unavailable.json()).toMatchObject({
              code: "invalid_request",
              reason: "team_unavailable",
            });

            const offlineTeammate = await postThread({
              projectId: "project-bot",
              message: "hi",
              team: "T.OfflineTeammate",
            });
            expect(offlineTeammate.status).toBe(400);
            expect(await offlineTeammate.json()).toMatchObject({
              code: "invalid_request",
              reason: "team_unavailable",
            });

            for (const teamQuery of ["T.Gemini", "t.gemini", "team2"]) {
              launchState.launches.length = 0;
              const res = await postThread({
                projectId: "project-bot",
                message: `run with ${teamQuery}`,
                team: teamQuery,
              });
              expect(res.status).toBe(200);
              const created = (await res.json()) as {
                threadId: string;
                team: { id: string; label: string; isDefault: boolean } | null;
              };
              expect(created.team).toEqual({
                id: "team2",
                label: "T.Gemini",
                isDefault: false,
                orchestrator: { instanceId: geminiId, model: "gemini-3-pro" },
              });
              expect(launchState.launches[0]?.modelSelection).toEqual({
                instanceId: geminiId,
                model: "gemini-3-pro",
              });
              expect(launchState.launches[0]?.initialMessage?.teamSlot).toBe("team2");
              expect(launchState.launches[0]?.initialMessage?.text).toBe(
                `[Bot: Procury] run with ${teamQuery}`,
              );
            }

            launchState.launches.length = 0;
            const defaultRes = await postThread({
              projectId: "project-bot",
              message: "run default",
            });
            expect(defaultRes.status).toBe(200);
            expect(await defaultRes.json()).toMatchObject({
              team: {
                id: "team1",
                label: "T.Claude",
                isDefault: true,
                orchestrator: { instanceId: claudeId, model: "claude-opus-4-6" },
              },
            });
            expect(launchState.launches[0]?.initialMessage?.teamSlot).toBe("team1");

            botTeamTestState.threadMessagesOverride = [
              {
                id: "msg-1",
                threadId: botThreadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: "[Bot: Procury] start",
                teamSlot: "team2",
                streaming: false,
                attachments: [],
                createdAt: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
                updatedAt: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
              },
            ] as unknown as OrchestrationV2ThreadProjection["messages"];

            const readRes = await env.handler(
              new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}`, {
                headers: { authorization: `Bearer ${token}` },
              }),
            );
            expect(readRes.status).toBe(200);
            expect(await readRes.json()).toMatchObject({
              id: botThreadId,
              team: {
                id: "team2",
                label: "T.Gemini",
                isDefault: false,
                orchestrator: { instanceId: geminiId, model: "gemini-3-pro" },
              },
            });

            const msgRes = await env.handler(
              new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}/messages`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: encodeJson({ text: "follow up" }),
              }),
            );
            expect(msgRes.status).toBe(200);
            expect(postDispatchState.calls).toHaveLength(1);
            expect(postDispatchState.calls[0]?.teamSlot).toBe("team2");
            expect(postDispatchState.calls[0]?.text).toBe("[Bot: Procury] follow up");
            expect(postDispatchState.calls[0]?.modelSelection).toEqual({
              instanceId: geminiId,
              model: "gemini-3-pro",
            });

            postDispatchState.calls.length = 0;
            botTeamTestState.threadMessagesOverride = [
              {
                id: "msg-h1",
                threadId: botThreadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: "[Bot: Procury] start homogeneous",
                teamSlot: "team5",
                streaming: false,
                attachments: [],
                createdAt: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
                updatedAt: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
              },
            ] as unknown as OrchestrationV2ThreadProjection["messages"];

            const homogeneousMsgRes = await env.handler(
              new Request(`http://127.0.0.1/bot/v1/threads/${botThreadId}/messages`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: encodeJson({ text: "follow up homogeneous" }),
              }),
            );
            expect(homogeneousMsgRes.status).toBe(200);
            expect(postDispatchState.calls).toHaveLength(1);
            expect(postDispatchState.calls[0]?.teamSlot).toBe("team5");
            expect(postDispatchState.calls[0]?.text).toBe("[Bot: Procury] follow up homogeneous");
            expect(postDispatchState.calls[0]?.modelSelection).toEqual({
              instanceId: claudeId,
              model: "claude-opus-4-6",
            });
          }),
        (env) => Effect.promise(() => env.dispose()),
      );
    }).pipe(
      Effect.ensuring(Effect.sync(() => disableBotTeamAssignments())),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
);

it.effect(
  "blocks implicit native OpenAI account selection on bot thread creation while preserving deliberate accounts, pinned teams, and non-native controls",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-bot");
      const openAiDriver = ProviderDriverKind.make("openai");
      const codexDriver = ProviderDriverKind.make("codex");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const openAiWorkId = ProviderInstanceId.make("openai-work");
      const openAiPersonalId = ProviderInstanceId.make("openai-personal");
      const codexId = ProviderInstanceId.make("codex");
      const claudeId = ProviderInstanceId.make("claudeAgent");

      const makeProvider = (
        instanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
        model: string,
        overrides?: Partial<ServerProvider>,
      ): ServerProvider =>
        ({
          ...readyTeamProvider(instanceId, `${instanceId}`, model),
          driver,
          ...overrides,
        }) as unknown as ServerProvider;

      projectCatalogState.shells = [
        {
          id: projectId,
          title: "Project Bot",
          workspaceRoot: "/workspace/bot",
          archivedAt: null,
          pinnedAt: null,
          scripts: [],
          createdAt: threadNow,
          updatedAt: threadNow,
        },
      ];

      const handler = yield* Effect.sync(() => createBotTestHandler(true));
      yield* Effect.acquireUseRelease(
        Effect.succeed(handler),
        (env) =>
          Effect.promise(async () => {
            const { token } = await mintPostBotToken((req) => env.handler(req), "Procury");
            const createThread = (body: Record<string, unknown>) =>
              env.handler(
                new Request("http://127.0.0.1/bot/v1/threads", {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${token}`,
                    "content-type": "application/json",
                  },
                  body: encodeJson({ projectId: `${projectId}`, message: "run check", ...body }),
                }),
              );

            // 1) Two named native OpenAI accounts with no default -> refuse with zero launches.
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = null;
            botTeamTestState.providerInstances = {
              [openAiWorkId]: { driver: openAiDriver, enabled: true, config: {} },
              [openAiPersonalId]: { driver: openAiDriver, enabled: true, config: {} },
            };
            botTeamTestState.providers = [
              makeProvider(openAiWorkId, openAiDriver, "gpt-6.2-sol"),
              makeProvider(openAiPersonalId, openAiDriver, "gpt-6.2-mini"),
            ];
            const twoAccountsRes = await createThread({ commandId: "bot-openai-two-accounts" });
            expect(twoAccountsRes.status).toBe(400);
            expect(await twoAccountsRes.json()).toMatchObject({
              code: "invalid_request",
              reason: "invalid_command",
            });
            expect(launchState.launches).toHaveLength(0);

            // 2) Disabled project override over environment OpenAI default (two ready native accounts) -> refuse with zero launches.
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = {
              instanceId: openAiWorkId,
              model: "gpt-6.2-sol",
            };
            botTeamTestState.providerInstances = {
              [codexId]: { driver: codexDriver, enabled: false, config: {} },
              [openAiWorkId]: { driver: openAiDriver, enabled: true, config: {} },
              [openAiPersonalId]: { driver: openAiDriver, enabled: true, config: {} },
            };
            botTeamTestState.projectSettingsOverrides = {
              [projectId]: {
                defaultModelSelection: { instanceId: codexId, model: "gpt-5.4" },
              },
            };
            botTeamTestState.providers = [
              makeProvider(openAiPersonalId, openAiDriver, "gpt-6.2-mini"),
              makeProvider(openAiWorkId, openAiDriver, "gpt-6.2-sol"),
              makeProvider(codexId, codexDriver, "gpt-5.4", {
                enabled: false,
                status: "disabled",
              }),
            ];
            const disabledOverrideRes = await createThread({
              commandId: "bot-openai-disabled-override",
            });
            expect(disabledOverrideRes.status).toBe(400);
            expect(launchState.launches).toHaveLength(0);

            // 3) Hidden project override model over environment OpenAI default -> refuse with zero launches.
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = {
              instanceId: openAiWorkId,
              model: "gpt-6.2-sol",
            };
            botTeamTestState.providerInstances = {
              [codexId]: { driver: codexDriver, enabled: true, config: {} },
              [openAiWorkId]: { driver: openAiDriver, enabled: true, config: {} },
            };
            botTeamTestState.providerModelPreferences = {
              [codexId]: { hiddenModels: ["gpt-5.4"], modelOrder: [] },
            };
            botTeamTestState.projectSettingsOverrides = {
              [projectId]: {
                defaultModelSelection: { instanceId: codexId, model: "gpt-5.4" },
              },
            };
            botTeamTestState.providers = [
              makeProvider(openAiWorkId, openAiDriver, "gpt-6.2-sol"),
              makeProvider(codexId, codexDriver, "gpt-5.4"),
            ];
            const hiddenOverrideRes = await createThread({
              commandId: "bot-openai-hidden-override",
            });
            expect(hiddenOverrideRes.status).toBe(400);
            expect(launchState.launches).toHaveLength(0);

            // 4) No default and sole native OpenAI account -> refuse with zero launches (never picks providers[0] or hardcoded codex).
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = null;
            botTeamTestState.providerInstances = {
              [openAiWorkId]: { driver: openAiDriver, enabled: true, config: {} },
            };
            botTeamTestState.providers = [makeProvider(openAiWorkId, openAiDriver, "gpt-6.2-sol")];
            const soleNativeRes = await createThread({ commandId: "bot-openai-sole-native" });
            expect(soleNativeRes.status).toBe(400);
            expect(launchState.launches).toHaveLength(0);

            // 5) Built-in codex ID remapped to native OpenAI -> refuse when sole or when providers are empty; skip to safe non-native when available.
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = null;
            botTeamTestState.providerInstances = {
              [codexId]: { driver: openAiDriver, enabled: true, config: {} },
            };
            botTeamTestState.providers = [makeProvider(codexId, openAiDriver, "gpt-6.2-sol")];
            const remappedSoleRes = await createThread({ commandId: "bot-openai-codex-remapped" });
            expect(remappedSoleRes.status).toBe(400);
            expect(launchState.launches).toHaveLength(0);

            botTeamTestState.providers = [];
            const remappedEmptyRes = await createThread({
              commandId: "bot-openai-codex-remapped-empty",
            });
            expect(remappedEmptyRes.status).toBe(400);
            expect(launchState.launches).toHaveLength(0);

            botTeamTestState.providerInstances = {
              [codexId]: { driver: openAiDriver, enabled: true, config: {} },
              [claudeId]: { driver: claudeDriver, enabled: true, config: {} },
            };
            botTeamTestState.providers = [
              makeProvider(codexId, openAiDriver, "gpt-6.2-sol"),
              makeProvider(claudeId, claudeDriver, "claude-opus-4-6"),
            ];
            const remappedSkipsToClaudeRes = await createThread({
              commandId: "bot-openai-codex-remapped-safe-fallback",
            });
            expect(remappedSkipsToClaudeRes.status).toBe(200);
            expect(launchState.launches).toHaveLength(1);
            expect(launchState.launches[0]?.modelSelection).toEqual({
              instanceId: claudeId,
              model: "claude-opus-4-6",
            });

            // 6) Deliberate named native OpenAI account (environment default and project override) -> launches exact account and model.
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = {
              instanceId: openAiWorkId,
              model: "gpt-6.2-sol",
            };
            botTeamTestState.providerInstances = {
              [openAiWorkId]: { driver: openAiDriver, enabled: true, config: {} },
              [openAiPersonalId]: { driver: openAiDriver, enabled: true, config: {} },
            };
            botTeamTestState.projectSettingsOverrides = {
              [projectId]: {
                defaultModelSelection: { instanceId: openAiPersonalId, model: "gpt-6.2-mini" },
              },
            };
            botTeamTestState.providers = [
              makeProvider(openAiWorkId, openAiDriver, "gpt-6.2-sol"),
              makeProvider(openAiPersonalId, openAiDriver, "gpt-6.2-mini"),
            ];
            const deliberateRes = await createThread({ commandId: "bot-openai-deliberate" });
            expect(deliberateRes.status).toBe(200);
            expect(launchState.launches).toHaveLength(1);
            expect(launchState.launches[0]?.modelSelection).toEqual({
              instanceId: openAiPersonalId,
              model: "gpt-6.2-mini",
            });

            // 7) Pinned explicit team with native OpenAI orchestrator still launches exact team selection even when project default is disabled.
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = {
              instanceId: openAiWorkId,
              model: "gpt-6.2-sol",
            };
            botTeamTestState.providerInstances = {
              [codexId]: { driver: codexDriver, enabled: false, config: {} },
              [openAiWorkId]: { driver: openAiDriver, enabled: true, config: {} },
              [claudeId]: { driver: claudeDriver, enabled: true, config: {} },
            };
            botTeamTestState.projectSettingsOverrides = {
              [projectId]: {
                defaultModelSelection: { instanceId: codexId, model: "gpt-5.4" },
              },
            };
            botTeamTestState.agentTeams = [
              {
                id: "team1",
                label: "T.OpenAI",
                assignments: {
                  orchestrator: { instanceId: openAiWorkId, model: "gpt-6.2-sol" },
                  coder: { instanceId: claudeId, model: "claude-opus-4-6" },
                },
              },
            ];
            botTeamTestState.providers = [
              makeProvider(openAiWorkId, openAiDriver, "gpt-6.2-sol"),
              makeProvider(claudeId, claudeDriver, "claude-opus-4-6"),
            ];
            const pinnedTeamRes = await createThread({
              commandId: "bot-openai-pinned-team",
              team: "T.OpenAI",
            });
            expect(pinnedTeamRes.status).toBe(200);
            expect(launchState.launches).toHaveLength(1);
            expect(launchState.launches[0]?.modelSelection).toEqual({
              instanceId: openAiWorkId,
              model: "gpt-6.2-sol",
            });

            // 8) Ordinary non-native control: no default with OpenAI listed first skips OpenAI and launches safe non-native provider.
            disableBotTeamAssignments();
            launchState.launches.length = 0;
            botTeamTestState.defaultModelSelection = null;
            botTeamTestState.providerInstances = {
              [openAiWorkId]: { driver: openAiDriver, enabled: true, config: {} },
              [codexId]: { driver: codexDriver, enabled: true, config: {} },
            };
            botTeamTestState.providers = [
              makeProvider(openAiWorkId, openAiDriver, "gpt-6.2-sol"),
              makeProvider(codexId, codexDriver, "gpt-5.4"),
            ];
            const controlRes = await createThread({ commandId: "bot-non-native-control" });
            expect(controlRes.status).toBe(200);
            expect(launchState.launches).toHaveLength(1);
            expect(launchState.launches[0]?.modelSelection).toEqual({
              instanceId: codexId,
              model: "gpt-5.4",
            });
          }),
        (env) => Effect.promise(() => env.dispose()),
      );
    }).pipe(
      Effect.ensuring(Effect.sync(() => disableBotTeamAssignments())),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
);
