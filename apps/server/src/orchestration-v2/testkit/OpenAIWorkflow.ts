// @effect-diagnostics nodeBuiltinImport:off -- Uses Node HTTP server and crypto for loopback MCP and random synthetic proof markers.
// @effect-diagnostics globalFetch:off -- Live read proof wraps native fetch to enforce strict HTTPS origin, body validation, and redirect:error.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
  type ApplicationStoredEvent,
  type OrchestrationV2StoredEvent,
  type ProviderInstanceConfigMap,
  type RepositoryIdentity,
  type ServerProvider,
} from "@egresscode/contracts";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@egresscode/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@egresscode/provider-core/server/ProviderLatestVersions";
import {
  buildOpenAIInputTokenCountParams,
  classifyOpenAISdkError,
  createOpenAIClient,
  executeGatedOpenAIResponse,
  getOpenAIModelProfile,
  makeOpenAIMcpClient,
  makeOpenAIRequestId,
  OPENAI_API_BASE_URL,
  OpenAIAccounting as OpenAIAccountingServiceTag,
  OpenAIDriver,
  OpenAIGateError,
  OpenAIGateErrorCode,
  OpenAIHistoryStore,
  OpenAISdkError,
  OpenAISdkFailureKind,
  OpenAISdkTestTransport,
  type OpenAIAccountingService,
  type OpenAIConnectionTarget,
  type OpenAIRequestQuote,
  type OpenAISpendSnapshot,
} from "@egresscode/provider-openai/server";
import * as PtyAdapter from "@egresscode/shared/PtyAdapter";
import * as SourceControlRateLimit from "@egresscode/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as SqlClient from "effect/sql/SqlClient";

import * as NativeAppIconResolver from "../../assets/NativeAppIconResolver.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ScratchpadHandlers from "../../mcp/toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "../../mcp/toolkits/scratchpad/tools.ts";
import { WorkspaceRunState } from "../../mcp/WorkspaceRunState.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as PullRequestFilesViewed from "../../persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as AgentScopeLive from "../../process/agentScope.ts";
import * as NonBlockingSpawner from "../../process/NonBlockingSpawner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as EcProjectFileLoader from "../../project/EcProjectFileLoader.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as OpenAICommandHostLive from "../../provider/OpenAICommandHostLive.ts";
import { OpenAIKeySource } from "../../provider/OpenAICredentialProtection.ts";
import * as OpenAIHistoryLive from "../../provider/OpenAIHistoryLive.ts";
import * as OpenAIProviderHostLive from "../../provider/OpenAIProviderHostLive.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as PullRequestProviderRegistry from "../../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../../pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as SecretResolver from "../../secrets/SecretResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import { BUILT_IN_SOURCE_CONTROL_DRIVER_LIST } from "../../sourceControl/sourceControlDefinitions.ts";
import * as DesktopTelemetryReceiver from "../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as ProviderUsageAnalytics from "../../telemetry/ProviderUsageAnalytics.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as OpenAIAccountingLive from "../../usage/OpenAIAccounting.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as RunFinalizationService from "../RunFinalizationService.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";

export type OpenAIClientInstance = Effect.Success<ReturnType<typeof createOpenAIClient>>;
export type OpenAIResponseParams = Parameters<typeof executeGatedOpenAIResponse>[0]["params"];

export class OpenAIWorkflowError extends Schema.TaggedError<
  OpenAIWorkflowError,
  { readonly brand: unique symbol }
>()("OpenAIWorkflowError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export class OpenAIReadProofGuardError extends Schema.TaggedError<
  OpenAIReadProofGuardError,
  { readonly brand: unique symbol }
>()("OpenAIReadProofGuardError", {
  reasonCode: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const isOpenAIWorkflowError = Schema.is(OpenAIWorkflowError);
const isOpenAIReadProofGuardError = Schema.is(OpenAIReadProofGuardError);
const isOpenAIGateError = Schema.is(OpenAIGateError);
const isOpenAISdkError = Schema.is(OpenAISdkError);

const DEFAULT_OPENAI_WORKFLOW_INSTANCE_ID = ProviderInstanceId.make("openai-workflow");

export interface OpenAIWorkflowBudgetOptions {
  readonly monthlySpendLimitMicroUsd?: number | undefined;
  readonly monthlySpendLimitUsd?: number | undefined;
  readonly billingPeriodAnchorDay?: number | undefined;
  readonly maxConcurrentRequests?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
}

export interface OpenAIWorkflowOptions {
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly transport?: OpenAISdkTestTransport | undefined;
  readonly budget?: OpenAIWorkflowBudgetOptions | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly displayName?: string | undefined;
  readonly includeScratchpadTools?: boolean | undefined;
  /** Pass null to leave the instance unauthenticated; defaults to a synthetic loopback key. */
  readonly syntheticApiKey?: string | null | undefined;
}

export interface OpenAIWorkflowRuntime {
  readonly instanceId: ProviderInstanceId;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly mcpEndpoint: string;
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly effectWorker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly projects: ProjectService.ProjectService["Service"];
  readonly eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly providerInstances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly accounting: OpenAIAccountingService;
  readonly historyStore: OpenAIHistoryStore["Service"];
  readonly mcpSessionRegistry: McpSessionRegistry.McpSessionRegistry["Service"];
  readonly mcpProviderSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly httpServer: HttpServer.HttpServer["Service"];
  readonly authenticate: (apiKey: string) => Effect.Effect<ServerProvider, OpenAIWorkflowError>;
  readonly latestSequence: Effect.Effect<number, OpenAIWorkflowError>;
  readonly awaitPersistedAgentEvent: (
    afterSequence: number,
    predicate: (event: OrchestrationV2StoredEvent) => boolean,
  ) => Effect.Effect<OrchestrationV2StoredEvent, OpenAIWorkflowError>;
  readonly drainEffects: Effect.Effect<void, OpenAIWorkflowError>;
}

const isAgentStoredEvent = (event: ApplicationStoredEvent): event is OrchestrationV2StoredEvent =>
  "event" in event &&
  typeof event.event === "object" &&
  event.event !== null &&
  "threadId" in event.event;

function resolveHttpEndpoint(server: HttpServer.HttpServer["Service"]): string {
  const address = server.address;
  if (NetAddress.isInetAddress(address)) {
    const host = NetAddress.isUnspecified(address.address)
      ? "127.0.0.1"
      : NetAddress.formatUrlHostString(NetAddress.formatIp(address.address));
    return `http://${host}:${address.port}/mcp`;
  }
  return "http://127.0.0.1/mcp";
}

export const initDisposableGitRepo = Effect.fn("OpenAIWorkflow.initDisposableGitRepo")(function* (
  repoDir: string,
  files: Readonly<Record<string, string>>,
): Effect.fn.Return<
  void,
  OpenAIWorkflowError,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;

  yield* fs
    .makeDirectory(repoDir, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) =>
          new OpenAIWorkflowError({ detail: "Failed to create disposable git repo dir.", cause }),
      ),
    );
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(repoDir, relativePath);
    yield* fs
      .makeDirectory(path.dirname(fullPath), { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OpenAIWorkflowError({ detail: "Failed to create fixture subdirectory.", cause }),
        ),
      );
    yield* fs
      .writeFileString(fullPath, content)
      .pipe(
        Effect.mapError(
          (cause) => new OpenAIWorkflowError({ detail: `Failed to write ${relativePath}.`, cause }),
        ),
      );
  }

  const runGit = (args: ReadonlyArray<string>) =>
    runner
      .run({
        command: "git",
        args,
        cwd: repoDir,
        timeout: Duration.seconds(30),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OpenAIWorkflowError({ detail: `git ${args.join(" ")} process error.`, cause }),
        ),
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.succeed(result.stdout)
            : Effect.fail(
                new OpenAIWorkflowError({
                  detail: `git ${args.join(" ")} exited ${result.code}: ${result.stderr || result.stdout}`,
                }),
              ),
        ),
      );

  yield* runGit(["init", "-b", "main"]);
  yield* runGit(["config", "user.name", "OpenAI Workflow Test"]);
  yield* runGit(["config", "user.email", "workflow-test@example.invalid"]);
  yield* runGit(["config", "core.autocrlf", "false"]);
  yield* runGit(["add", "-A"]);
  yield* runGit(["commit", "-m", "initial fixture commit"]);
});

// Cold-restart fixtures reopen encrypted records without writing to the developer's OS keyring.
const workflowKey = NodeCrypto.randomBytes(32);

export const makeOpenAIWorkflow = Effect.fn("OpenAIWorkflow.make")(function* (
  options: OpenAIWorkflowOptions,
): Effect.fn.Return<OpenAIWorkflowRuntime, OpenAIWorkflowError, Scope.Scope> {
  const scope = yield* Effect.scope;
  const instanceId = options.instanceId ?? DEFAULT_OPENAI_WORKFLOW_INSTANCE_ID;
  const displayName = options.displayName ?? "OpenAI API";
  const monthlySpendLimitMicroUsd =
    options.budget?.monthlySpendLimitMicroUsd ??
    Math.round((options.budget?.monthlySpendLimitUsd ?? 5) * 1_000_000);
  const billingPeriodAnchorDay = options.budget?.billingPeriodAnchorDay ?? 1;
  const maxConcurrentRequests = options.budget?.maxConcurrentRequests ?? 2;
  const maxOutputTokens = options.budget?.maxOutputTokens ?? 1_024;

  const instanceConfig = {
    driver: ProviderDriverKind.make("openai"),
    displayName,
    enabled: true,
    environment: [],
    config: {
      ...OpenAIDriver.defaultConfig(),
      enabled: true,
    },
  };

  const configMap: ProviderInstanceConfigMap = {
    [instanceId]: instanceConfig,
  };

  const layerPlatform = Layer.mergeAll(DocumentText.layer, ProcessRunner.layer).pipe(
    Layer.provideMerge(NonBlockingSpawner.layer),
    Layer.provideMerge(Layer.merge(NodeServices.layer, PlatformNodeCrypto.layer)),
  );

  const layerConfig = ServerConfig.ServerConfig.layerTest(
    options.workspaceRoot,
    options.stateDir,
  ).pipe(Layer.provide(layerPlatform));

  const layerSettings = ServerSettings.ServerSettingsService.layerTest({
    enableProviderUpdateChecks: false,
    providerInstances: configMap,
    openaiApiBudget: {
      monthlySpendLimitMicroUsd,
      billingPeriodAnchorDay,
      maxConcurrentRequests,
      maxOutputTokens,
    },
  });

  const layerSql = SqlitePersistence.layerConfig.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );

  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );

  const layerBackground = BackgroundPolicy.layer.pipe(
    Layer.provide(HostPowerMonitor.layer),
    Layer.provide(layerSettings),
  );

  const layerProviderHost = ProviderHostLive.layer.pipe(
    Layer.provide(Layer.succeed(OpenAIKeySource, async () => workflowKey)),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerBackground),
    Layer.provide(layerSecrets),
    Layer.provide(layerPlatform),
  );

  const layerSecretResolver = SecretResolver.layer.pipe(
    Layer.provide(layerSettings),
    Layer.provide(layerSecrets),
    Layer.provide(layerPlatform),
  );

  const layerServerEnvironment = ServerEnvironment.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerSecrets),
    Layer.provide(layerPlatform),
  );

  const layerHttpServer = NodeHttpServer.layer(NodeHttp.createServer, {
    host: "127.0.0.1",
    port: 0,
  });

  const layerMcpSessions = McpProviderSessions.layer;
  const layerMcpSessionRegistry = McpSessionRegistry.layer.pipe(
    Layer.provide(layerServerEnvironment),
    Layer.provide(layerHttpServer),
    Layer.provide(layerPlatform),
  );

  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(layerPlatform));
  const layerVcsProjectConfig = VcsProjectConfig.layer.pipe(Layer.provide(layerPlatform));
  const layerGitVcsDriver = GitVcsDriver.layer.pipe(
    Layer.provide(layerVcsProcess),
    Layer.provide(layerPlatform),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(layerVcsProjectConfig),
    Layer.provide(layerGitVcsDriver),
    Layer.provide(layerPlatform),
  );
  const layerSourceControlProviderRegistry = SourceControlProviderRegistry.layer.pipe(
    Layer.provideMerge(SourceControlBuiltInDrivers.layer),
    Layer.provideMerge(layerGitVcsDriver),
    Layer.provideMerge(layerVcsDriverRegistry),
    Layer.provide(layerPlatform),
  );

  const layerRepositoryIdentityResolver = Layer.effect(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    Effect.gen(function* () {
      const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
      return yield* RepositoryIdentityResolver.make({
        refine: Effect.fn(function* (identity: RepositoryIdentity) {
          for (const { kind } of BUILT_IN_SOURCE_CONTROL_DRIVER_LIST) {
            const provider = yield* registry.get(kind);
            if (provider.refineRepositoryIdentity === undefined) continue;
            const refined = yield* provider.refineRepositoryIdentity({
              identity,
              resolveContext: (input) =>
                registry.resolveHandle(input).pipe(Effect.map((handle) => handle.context)),
            });
            if (refined !== identity) return refined;
          }
          return identity;
        }),
      });
    }),
  ).pipe(Layer.provide(layerSourceControlProviderRegistry), Layer.provide(layerPlatform));

  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(layerPlatform));
  const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(
    Layer.provide(layerWorkspacePaths),
    Layer.provide(layerPlatform),
  );
  const layerProjectFaviconResolver = ProjectFaviconResolver.layer.pipe(
    Layer.provide(layerWorkspacePaths),
    Layer.provide(EcProjectFileLoader.layer.pipe(Layer.provide(layerPlatform))),
    Layer.provide(layerPlatform),
  );
  const layerNativeAppIconResolver = NativeAppIconResolver.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerProjectEnrichment = ProjectEnrichmentService.layer.pipe(
    Layer.provide(layerRepositoryIdentityResolver),
    Layer.provide(layerProjectFaviconResolver),
  );

  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerSql));
  const layerProjectionStore = ProjectionStore.layer.pipe(Layer.provide(layerSql));
  const layerEventInfra = RuntimeLayer.layerEventInfrastructure.pipe(Layer.provide(layerSql));
  const layerKnownWorkspaces = KnownWorkspaces.layer.pipe(
    Layer.provide(layerProjectStore),
    Layer.provide(layerGitVcsDriver),
    Layer.provide(layerPlatform),
  );
  const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
    Layer.provide(layerWorkspacePaths),
    Layer.provide(layerWorkspaceEntries),
    Layer.provide(layerKnownWorkspaces),
    Layer.provide(layerPlatform),
  );

  const layerOpenAIAccounting = OpenAIAccountingLive.layer.pipe(
    Layer.provide(layerSettings),
    Layer.provide(layerSql),
  );
  const layerOpenAIHistory = OpenAIHistoryLive.layer.pipe(Layer.provide(layerSql));
  const layerOpenAIProviderHost = OpenAIProviderHostLive.layer.pipe(
    Layer.provide(layerProjectionStore),
    Layer.provide(layerProjectStore),
    Layer.provide(layerPlatform),
  );
  const layerOpenAICommandHost = OpenAICommandHostLive.layer.pipe(
    Layer.provide(layerProjectionStore),
    Layer.provide(layerProjectStore),
    Layer.provide(layerMcpSessionRegistry),
    Layer.provide(layerPlatform),
  );

  const layerSdkTransport =
    options.transport !== undefined
      ? Layer.succeed(OpenAISdkTestTransport, options.transport)
      : Layer.empty;

  const layerProviderInstanceRegistry = ProviderInstanceRegistry.layer({
    drivers: [OpenAIDriver],
    configMap,
  }).pipe(
    Layer.provide(layerSecretResolver),
    Layer.provide(layerOpenAIAccounting),
    Layer.provide(layerOpenAIHistory),
    Layer.provide(layerOpenAIProviderHost),
    Layer.provide(layerOpenAICommandHost),
    Layer.provide(layerProviderHost),
    Layer.provide(layerMcpSessions),
    Layer.provide(layerSdkTransport),
    Layer.provide(layerPlatform),
  );

  const layerModelManifest = ModelManifest.layerTest.pipe(Layer.provide(layerPlatform));
  const layerProviderLatestVersions = ProviderLatestVersions.layer;
  const layerProviderEventLoggers = Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  );

  const layerProviderRegistry = ProviderRegistry.layer.pipe(
    Layer.provide(layerProviderInstanceRegistry),
    Layer.provide(layerModelManifest),
    Layer.provide(layerProviderLatestVersions),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );

  const layerProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerSql),
    Layer.provide(layerEventInfra),
    Layer.provide(layerProjectEnrichment),
    Layer.provide(layerProjectFaviconResolver),
    Layer.provide(layerNativeAppIconResolver),
    Layer.provide(layerSettings),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );

  const layerPullRequestService = PullRequestService.layer.pipe(
    Layer.provide(PullRequestProviderRegistry.layer),
    Layer.provide(PullRequestFilesViewed.layer.pipe(Layer.provide(layerSql))),
    Layer.provide(PullRequestReadCache.layer.pipe(Layer.provide(layerSql))),
    Layer.provide(layerSourceControlProviderRegistry),
    Layer.provide(SourceControlRateLimit.layer),
    Layer.provide(layerProjectService),
    Layer.provide(layerPlatform),
  );

  const layerTextGeneration = TextGeneration.layer.pipe(
    Layer.provide(ProviderInstallationGate.layer),
    Layer.provide(layerProviderInstanceRegistry),
    Layer.provide(layerSourceControlProviderRegistry),
    Layer.provide(layerSettings),
  );

  const layerTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const ptyAdapter = yield* PtyAdapter.PtyAdapter;
      return yield* TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter,
        env: {},
      });
    }),
  ).pipe(
    Layer.provide(NodePtyAdapter.layer),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );

  const layerGitManager = GitManager.layer.pipe(
    Layer.provide(Layer.merge(layerProjectionStore, layerProjectStore)),
    Layer.provide(layerPullRequestService),
    Layer.provideMerge(
      RuntimeLayer.layerProjectSetupScriptRunner.pipe(
        Layer.provide(layerProjectService),
        Layer.provide(layerProjectionStore),
        Layer.provide(layerTerminalManager),
        Layer.provide(layerConfig),
        Layer.provide(layerPlatform),
      ),
    ),
    Layer.provideMerge(WorktreeSetupTracker.layer),
    Layer.provideMerge(layerGitVcsDriver),
    Layer.provideMerge(layerSourceControlProviderRegistry),
    Layer.provideMerge(layerTextGeneration),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );

  const layerGitWorkflow = GitWorkflowService.layer.pipe(
    Layer.provideMerge(layerVcsDriverRegistry),
    Layer.provideMerge(layerGitManager),
    Layer.provideMerge(layerGitVcsDriver),
    Layer.provide(layerPlatform),
  );

  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerPlatform),
  );

  const layerNoopAnalytics = Layer.succeed(AnalyticsService.AnalyticsService, {
    record: () => Effect.void,
    flush: Effect.void,
    recordOwners: () => Effect.void,
  });

  const layerVcsStatusBroadcaster = VcsStatusBroadcaster.layer.pipe(
    Layer.provide(layerGitWorkflow),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerGitVcsDriver),
    Layer.provide(layerBackground),
    Layer.provide(layerSettings),
    Layer.provide(layerPlatform),
  );

  // Compose in dependency order with provideMerge so every downstream layer shares one memoized graph.
  // Keep each .pipe() chain within Effect's 20-argument overload limit.
  const layerLeaf = Layer.mergeAll(
    AgentScopeLive.layer,
    layerNoopAnalytics,
    DesktopTelemetryReceiver.layerTest(),
    FetchHttpClient.layer,
  ).pipe(
    Layer.provideMerge(layerSql),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerPlatform),
  );

  const layerFoundation = layerHttpServer.pipe(
    Layer.provideMerge(UsageLimitSources.layer),
    Layer.provideMerge(layerServerEnvironment),
    Layer.provideMerge(layerSecretResolver),
    Layer.provideMerge(layerProviderHost),
    Layer.provideMerge(layerBackground),
    Layer.provideMerge(layerSecrets),
    Layer.provideMerge(layerEventInfra),
    Layer.provideMerge(layerProjectionStore),
    Layer.provideMerge(layerProjectStore),
    Layer.provideMerge(layerLeaf),
  );

  const layerMidTier = Layer.mergeAll(
    layerOpenAIAccounting,
    layerOpenAIHistory,
    layerOpenAIProviderHost,
    layerOpenAICommandHost,
    layerKnownWorkspaces,
    layerWorkspaceEntries,
    layerWorkspacePaths,
    layerProjectEnrichment,
    layerProjectFaviconResolver,
    layerNativeAppIconResolver,
    layerRepositoryIdentityResolver,
    layerSourceControlProviderRegistry,
    layerVcsDriverRegistry,
    layerGitVcsDriver,
  ).pipe(
    Layer.provideMerge(layerVcsProcess),
    Layer.provideMerge(layerMcpSessionRegistry),
    Layer.provideMerge(layerMcpSessions),
    Layer.provideMerge(layerFoundation),
  );

  const layerProvidersAndGit = Layer.mergeAll(
    layerVcsStatusBroadcaster,
    layerCheckpointStore,
    layerWorkspaceFileSystem,
    layerProviderEventLoggers,
    ProviderInstallationGate.layer,
    ProviderUsageAnalytics.layer,
    UsageLimitSources.layerResetFallback,
    WorkspaceRunState.layerTest(),
  ).pipe(
    Layer.provideMerge(layerGitWorkflow),
    Layer.provideMerge(layerGitManager),
    Layer.provideMerge(layerTerminalManager),
    Layer.provideMerge(layerTextGeneration),
    Layer.provideMerge(layerPullRequestService),
    Layer.provideMerge(layerProjectService),
    Layer.provideMerge(layerProviderRegistry),
    Layer.provideMerge(layerModelManifest),
    Layer.provideMerge(layerProviderLatestVersions),
    Layer.provideMerge(layerProviderInstanceRegistry),
    Layer.provideMerge(layerMidTier),
  );

  const layerRuntimeDependencies = layerProvidersAndGit;

  const layerOrchestrationRuntime = RuntimeLayer.layer.pipe(
    Layer.provide(
      RunFinalizationService.layerObserver.pipe(
        Layer.provide(layerProjectionStore),
        Layer.provide(layerPullRequestService),
        Layer.provide(layerProjectService),
      ),
    ),
    Layer.provideMerge(layerRuntimeDependencies),
  );

  const layerMcpToolRegistrations =
    options.includeScratchpadTools === false
      ? Layer.mergeAll(McpHttpServer.layerWorkspaceToolkit, McpHttpServer.layerToolSearch)
      : Layer.mergeAll(
          McpHttpServer.layerWorkspaceToolkit,
          McpHttpServer.layerToolSearch,
          McpHttpServer.toolkitRegistration(ScratchpadToolkit, ScratchpadHandlers.layer),
        );

  const layerMcpHttp = HttpRouter.serve(
    McpHttpServer.layerMcpTransport(layerMcpToolRegistrations),
    { disableListenLog: true, disableLogger: true },
  );

  const fullLayer = layerMcpHttp.pipe(Layer.provideMerge(layerOrchestrationRuntime));

  const built = yield* Layer.buildWithScope(fullLayer, scope).pipe(
    Effect.mapError(
      (cause) =>
        new OpenAIWorkflowError({ detail: "Failed to build OpenAI workflow runtime.", cause }),
    ),
  );

  const orchestrator = Context.get(built, Orchestrator.OrchestratorV2);
  const effectWorker = Context.get(built, EffectWorker.OrchestrationEffectWorkerV2);
  const threads = Context.get(built, ThreadManagementService.ThreadManagementService);
  const projects = Context.get(built, ProjectService.ProjectService);
  const eventStore = Context.get(built, OrchestrationEventStore.OrchestrationEventStore);
  const projectionStore = Context.get(built, ProjectionStore.ProjectionStoreV2);
  const providerInstances = Context.get(built, ProviderInstanceRegistry.ProviderInstanceRegistry);
  const providerRegistry = Context.get(built, ProviderRegistry.ProviderRegistry);
  const accounting = Context.get(built, OpenAIAccountingServiceTag);
  const historyStore = Context.get(built, OpenAIHistoryStore);
  const mcpSessionRegistry = Context.get(built, McpSessionRegistry.McpSessionRegistry);
  const mcpProviderSessions = Context.get(built, McpProviderSessions.McpProviderSessions);
  const sql = Context.get(built, SqlClient.SqlClient);
  const httpServer = Context.get(built, HttpServer.HttpServer);
  const mcpEndpoint = resolveHttpEndpoint(httpServer);

  const authenticate = Effect.fn("OpenAIWorkflow.authenticate")(function* (
    apiKey: string,
  ): Effect.fn.Return<ServerProvider, OpenAIWorkflowError> {
    const instance = yield* providerInstances.getInstance(instanceId);
    const auth = instance?.auth;
    const respond = auth?.respond;
    if (instance === undefined || auth === undefined || respond === undefined) {
      return yield* new OpenAIWorkflowError({
        detail: `OpenAI instance ${instanceId} is missing interactive auth.`,
      });
    }
    const owner = `workflow-auth-${instanceId}`;
    type AuthState = Stream.Success<ReturnType<typeof auth.subscribe>>;
    const waitForPhase = (predicate: (state: AuthState) => boolean) =>
      Stream.runHead(auth.subscribe(owner).pipe(Stream.filter(predicate))).pipe(
        Effect.mapError(
          (cause) => new OpenAIWorkflowError({ detail: "OpenAI auth stream failed.", cause }),
        ),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new OpenAIWorkflowError({
                  detail: "OpenAI auth stream ended before expected phase.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

    const waitingFiber = yield* waitForPhase(
      (state) =>
        (state.phase === "waiting" && state.interaction?.type === "credentials") ||
        state.phase === "failed",
    ).pipe(Effect.forkChild({ startImmediately: true }));
    const succeededFiber = yield* waitForPhase(
      (state) => state.phase === "succeeded" || state.phase === "failed",
    ).pipe(Effect.forkChild({ startImmediately: true }));

    yield* auth
      .start(owner)
      .pipe(
        Effect.mapError(
          (cause) => new OpenAIWorkflowError({ detail: "OpenAI auth start failed.", cause }),
        ),
      );
    const waiting = yield* Fiber.join(waitingFiber);
    if (waiting.phase === "failed") {
      return yield* new OpenAIWorkflowError({
        detail: `OpenAI auth start failed: ${waiting.message ?? "unknown reason"}`,
      });
    }
    const flowId = waiting.flowId;
    const interaction = waiting.interaction;
    if (
      flowId === null ||
      flowId === undefined ||
      interaction === null ||
      interaction === undefined
    ) {
      return yield* new OpenAIWorkflowError({
        detail: "OpenAI auth flow did not emit a credentials interaction.",
      });
    }

    yield* respond(owner, {
      instanceId,
      flowId,
      interactionId: interaction.id,
      response: {
        type: "credentials",
        values: { apiKey },
      },
    }).pipe(
      Effect.mapError(
        (cause) => new OpenAIWorkflowError({ detail: "OpenAI auth respond failed.", cause }),
      ),
    );
    const outcome = yield* Fiber.join(succeededFiber);
    if (outcome.phase === "failed") {
      return yield* new OpenAIWorkflowError({
        detail: `OpenAI auth verification failed: ${outcome.message ?? "unknown reason"}`,
      });
    }

    const readySnapshot = yield* instance.snapshot.getSnapshot;
    if (readySnapshot.status !== "ready" || readySnapshot.auth.status !== "authenticated") {
      return yield* new OpenAIWorkflowError({
        detail: `Expected authenticated ready OpenAI snapshot, got status=${readySnapshot.status} auth=${readySnapshot.auth.status}`,
      });
    }
    return readySnapshot;
  });

  if (options.syntheticApiKey !== null) {
    yield* authenticate(options.syntheticApiKey ?? "sk-workflow-synthetic-key-1234567890");
  }

  const latestSequence = eventStore.latestApplicationSequence.pipe(
    Effect.mapError(
      (cause) =>
        new OpenAIWorkflowError({ detail: "Failed to read latest event sequence.", cause }),
    ),
  );

  const awaitPersistedAgentEvent = (
    afterSequence: number,
    predicate: (event: OrchestrationV2StoredEvent) => boolean,
  ): Effect.Effect<OrchestrationV2StoredEvent, OpenAIWorkflowError> =>
    Stream.runHead(
      eventStore
        .streamApplicationEvents({ afterSequence })
        .pipe(Stream.filter(isAgentStoredEvent), Stream.filter(predicate)),
    ).pipe(
      Effect.mapError(
        (cause) => new OpenAIWorkflowError({ detail: "Orchestration event stream failed.", cause }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new OpenAIWorkflowError({
                detail: "Orchestration event stream closed before matching event.",
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const drainEffects = effectWorker.drain().pipe(
    Effect.asVoid,
    Effect.mapError(
      (cause) => new OpenAIWorkflowError({ detail: "Orchestration effect drain failed.", cause }),
    ),
  );

  return {
    instanceId,
    stateDir: options.stateDir,
    workspaceRoot: options.workspaceRoot,
    mcpEndpoint,
    orchestrator,
    effectWorker,
    threads,
    projects,
    eventStore,
    projectionStore,
    providerInstances,
    providerRegistry,
    accounting,
    historyStore,
    mcpSessionRegistry,
    mcpProviderSessions,
    sql,
    httpServer,
    authenticate,
    latestSequence,
    awaitPersistedAgentEvent,
    drainEffects,
  };
});

export const READ_PROOF_MODEL_ID = "gpt-6-luna" as const;
const READ_PROOF_MAX_GENERATIONS = 2 as const;
const READ_PROOF_MAX_COUNTED_INPUT_TOKENS = 16_000 as const;
const READ_PROOF_MAX_OUTPUT_TOKENS = 512 as const;
export const READ_PROOF_AGGREGATE_CAP_MICRO_USD = 50_000 as const;
export const READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD = 1_000_000 as const;
export const READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD = 10_000_000 as const;
export const READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD = 4_682 as const;
const READ_PROOF_SYNTHETIC_PROMPT =
  "Call the ec_ws_read tool once with empty object arguments {} to read the synthetic proof marker.";
const READ_PROOF_FILE_NAME = "proof.txt" as const;

const PINNED_LUNA_PROFILE = {
  id: READ_PROOF_MODEL_ID,
  inputUsdPer1M: 0.1,
  cachedInputUsdPer1M: 0.01,
  outputUsdPer1M: 0.5,
  longContextInputThresholdTokens: 272_000,
  longContextInputMultiplier: 2,
  longContextCachedInputMultiplier: 2,
  longContextOutputMultiplier: 1.5,
  cacheWriteTtl30m: 1.25,
  cacheWriteTtl12h: 2.5,
} as const;

const CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MARKER_HEX_PATTERN = /^[0-9a-f]{32}$/;

const ALLOWED_SDK_HEADER_NAMES = new Set([
  "accept",
  "authorization",
  "content-length",
  "content-type",
  "openai-organization",
  "openai-project",
  "user-agent",
]);

function isAllowedSdkRequestHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return ALLOWED_SDK_HEADER_NAMES.has(lower) || lower.startsWith("x-stainless-");
}

function stableDeepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!stableDeepEqual(left[i], right[i])) return false;
    }
    return true;
  }
  if (Array.isArray(right)) return false;
  if (typeof left === "object" && typeof right === "object") {
    const leftEntries = Object.entries(left as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    const rightEntries = Object.entries(right as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (leftEntries.length !== rightEntries.length) return false;
    const rightMap = new Map(rightEntries);
    for (const [key, val] of leftEntries) {
      if (!rightMap.has(key)) return false;
      if (!stableDeepEqual(val, rightMap.get(key))) return false;
    }
    return true;
  }
  return false;
}

export function verifyPinnedLunaCatalogProfile(): void {
  const profile = getOpenAIModelProfile(READ_PROOF_MODEL_ID);
  if (profile === undefined) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "pinned_model_missing",
      detail: "Pinned model profile gpt-6-luna is missing from the local catalog.",
    });
  }
  const pricing = profile.pricing;
  const lc = pricing.longContext;
  const cw = pricing.cacheWriteMultipliers;
  const matches =
    profile.id === PINNED_LUNA_PROFILE.id &&
    profile.supportsResponses &&
    profile.supportsFunctionCalling &&
    profile.contextWindowTokens >= READ_PROOF_MAX_COUNTED_INPUT_TOKENS &&
    profile.maxOutputTokens >= READ_PROOF_MAX_OUTPUT_TOKENS &&
    profile.supportedReasoningEfforts.includes("none") &&
    pricing.inputUsdPer1M === PINNED_LUNA_PROFILE.inputUsdPer1M &&
    pricing.cachedInputUsdPer1M === PINNED_LUNA_PROFILE.cachedInputUsdPer1M &&
    pricing.outputUsdPer1M === PINNED_LUNA_PROFILE.outputUsdPer1M &&
    lc !== null &&
    lc.inputThresholdTokens === PINNED_LUNA_PROFILE.longContextInputThresholdTokens &&
    lc.inputMultiplier === PINNED_LUNA_PROFILE.longContextInputMultiplier &&
    lc.cachedInputMultiplier === PINNED_LUNA_PROFILE.longContextCachedInputMultiplier &&
    lc.outputMultiplier === PINNED_LUNA_PROFILE.longContextOutputMultiplier &&
    cw.ttl30m === PINNED_LUNA_PROFILE.cacheWriteTtl30m &&
    cw.ttl12h === PINNED_LUNA_PROFILE.cacheWriteTtl12h;

  if (!matches) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "pinned_pricing_drift",
      detail:
        "Local gpt-6-luna pricing or limits no longer match the pinned verification constants.",
    });
  }
}

export function buildReadProofStep1Params(): OpenAIResponseParams {
  return {
    model: READ_PROOF_MODEL_ID,
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: READ_PROOF_SYNTHETIC_PROMPT }],
      },
    ],
    tools: [
      {
        type: "function",
        name: "ec_ws_read",
        description: "Read the synthetic proof marker.",
        strict: true,
        parameters: {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    ],
    tool_choice: { type: "function", name: "ec_ws_read" },
    parallel_tool_calls: false,
    reasoning: { effort: "none" },
    service_tier: "default",
    store: false,
    stream: false,
    max_output_tokens: READ_PROOF_MAX_OUTPUT_TOKENS,
  };
}

function buildReadProofStep2Params(input: {
  readonly callId: string;
  readonly marker: string;
}): OpenAIResponseParams {
  return {
    model: READ_PROOF_MODEL_ID,
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: READ_PROOF_SYNTHETIC_PROMPT }],
      },
      {
        type: "function_call",
        call_id: input.callId,
        name: "ec_ws_read",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        call_id: input.callId,
        output: input.marker,
      },
    ],
    reasoning: { effort: "none" },
    service_tier: "default",
    store: false,
    stream: false,
    max_output_tokens: READ_PROOF_MAX_OUTPUT_TOKENS,
  };
}

export interface ReadProofRunCapTracker {
  readonly attemptsUsed: () => number;
  readonly conservativeDebitedMicroUsd: () => number;
  readonly aggregateCapMicroUsd: number;
  readonly debitConservativeAttempt: () => Effect.Effect<void, OpenAIGateError>;
}

function validatePositiveSafeIntCap(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "invalid_aggregate_cap",
      detail: "Read proof aggregate spend cap configuration is invalid.",
    });
  }
  return value;
}

export function resolveReadProofAggregateCapMicroUsd(options?: {
  readonly aggregateCapMicroUsd?: number | undefined;
  readonly allowUsd1AggregateCap?: boolean | undefined;
  readonly allowUsd10AggregateCap?: boolean | undefined;
}): number {
  if (options?.allowUsd1AggregateCap === true && options?.allowUsd10AggregateCap === true) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "invalid_aggregate_cap",
      detail: "Read proof aggregate spend cap configuration is invalid.",
    });
  }
  const ceilingMicroUsd =
    options?.allowUsd10AggregateCap === true
      ? READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD
      : options?.allowUsd1AggregateCap === true
        ? READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD
        : READ_PROOF_AGGREGATE_CAP_MICRO_USD;
  return Math.min(
    validatePositiveSafeIntCap(options?.aggregateCapMicroUsd, ceilingMicroUsd),
    ceilingMicroUsd,
  );
}

export function makeBoundedReadProofAccounting(
  delegate: OpenAIAccountingService,
  options?: {
    readonly expectedInstanceId?: ProviderInstanceId | undefined;
    readonly expectedTarget?: OpenAIConnectionTarget | undefined;
    readonly aggregateCapMicroUsd?: number | undefined;
    readonly allowUsd1AggregateCap?: boolean | undefined;
    readonly allowUsd10AggregateCap?: boolean | undefined;
    readonly maxAttempts?: number | undefined;
    readonly conservativeDebitPerAttemptMicroUsd?: number | undefined;
  },
): {
  readonly accounting: OpenAIAccountingService;
  readonly tracker: ReadProofRunCapTracker;
} {
  const aggregateCapMicroUsd = resolveReadProofAggregateCapMicroUsd({
    aggregateCapMicroUsd: options?.aggregateCapMicroUsd,
    allowUsd1AggregateCap: options?.allowUsd1AggregateCap,
    allowUsd10AggregateCap: options?.allowUsd10AggregateCap,
  });
  const maxAttempts = Math.min(
    validatePositiveSafeIntCap(options?.maxAttempts, READ_PROOF_MAX_GENERATIONS),
    READ_PROOF_MAX_GENERATIONS,
  );
  const conservativeDebitPerAttemptMicroUsd = Math.max(
    validatePositiveSafeIntCap(
      options?.conservativeDebitPerAttemptMicroUsd,
      READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD,
    ),
    READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD,
  );
  const expectedOrg = options?.expectedTarget?.organizationId ?? null;
  const expectedProj = options?.expectedTarget?.projectId ?? null;

  let attemptsUsed = 0;
  let conservativeDebitedMicroUsd = 0;

  // Monotonic, nonresetting cap: never refunds on rollover, failure, abort, or settlement.
  const debitConservativeAttempt = (): Effect.Effect<void, OpenAIGateError> =>
    Effect.suspend(() => {
      if (attemptsUsed + 1 > maxAttempts) {
        return Effect.fail(
          new OpenAIGateError({
            code: "spend_limit_exceeded",
            detail: `Read proof generation limit (${maxAttempts}) exceeded.`,
          }),
        );
      }
      if (
        conservativeDebitedMicroUsd + conservativeDebitPerAttemptMicroUsd >
        aggregateCapMicroUsd
      ) {
        return Effect.fail(
          new OpenAIGateError({
            code: "spend_limit_exceeded",
            detail: "Read proof independent aggregate spend cap exceeded.",
          }),
        );
      }
      attemptsUsed += 1;
      conservativeDebitedMicroUsd += conservativeDebitPerAttemptMicroUsd;
      return Effect.void;
    });

  const wrapped: OpenAIAccountingService = {
    snapshot: (scope) => delegate.snapshot(scope),
    ...(delegate.budgetChanges !== undefined ? { budgetChanges: delegate.budgetChanges } : {}),
    scan: (input) => delegate.scan(input),
    listAttribution: (filter) => delegate.listAttribution(filter),
    reserve: (quote: OpenAIRequestQuote) =>
      Effect.gen(function* () {
        if (
          options?.expectedInstanceId !== undefined &&
          quote.instanceId !== options.expectedInstanceId
        ) {
          return yield* new OpenAIGateError({
            code: "invalid_request",
            detail: "Read proof accounting rejected mismatched provider instance.",
          });
        }
        if (quote.modelId !== READ_PROOF_MODEL_ID) {
          return yield* new OpenAIGateError({
            code: "invalid_request",
            detail: "Read proof accounting rejected non-pinned model.",
          });
        }
        if (
          !Number.isInteger(quote.countedInputTokens) ||
          quote.countedInputTokens < 1 ||
          quote.countedInputTokens > READ_PROOF_MAX_COUNTED_INPUT_TOKENS
        ) {
          return yield* new OpenAIGateError({
            code: "spend_limit_exceeded",
            detail: "Read proof counted input tokens outside 1..16000 bound.",
          });
        }
        if (quote.requestedMaxOutputTokens !== READ_PROOF_MAX_OUTPUT_TOKENS) {
          return yield* new OpenAIGateError({
            code: "invalid_request",
            detail: "Read proof requestedMaxOutputTokens must equal 512.",
          });
        }
        const quoteOrg = quote.attribution?.openaiOrganizationId ?? null;
        const quoteProj = quote.attribution?.openaiProjectId ?? null;
        if (quoteOrg !== expectedOrg || quoteProj !== expectedProj) {
          return yield* new OpenAIGateError({
            code: "invalid_request",
            detail: "Read proof target organization/project mismatch.",
          });
        }
        yield* debitConservativeAttempt();
        return yield* delegate.reserve(quote);
      }),
    settle: (id, outcome) => delegate.settle(id, outcome),
  };

  return {
    accounting: wrapped,
    tracker: {
      attemptsUsed: () => attemptsUsed,
      conservativeDebitedMicroUsd: () => conservativeDebitedMicroUsd,
      aggregateCapMicroUsd,
      debitConservativeAttempt,
    },
  };
}

export interface ReadProofFetchGuardState {
  readonly requestCount: () => number;
  readonly expectedStep2Params: (params: OpenAIResponseParams) => void;
}

export type GuardedReadProofFetchOptions = {
  readonly baseFetch: typeof globalThis.fetch;
  readonly allowedOrigin: string;
  readonly requireHttps: boolean;
  readonly expectedApiKey?: string | undefined;
  readonly expectedTarget?: OpenAIConnectionTarget | undefined;
  readonly abortSignal?: AbortSignal | undefined;
} & (
  | {
      readonly authOnly: true;
      readonly expectedStep1Params?: undefined;
    }
  | {
      readonly authOnly?: false | undefined;
      readonly expectedStep1Params: OpenAIResponseParams;
    }
);

export function makeGuardedReadProofFetch(options: GuardedReadProofFetchOptions): {
  readonly fetch: typeof globalThis.fetch;
  readonly state: ReadProofFetchGuardState;
} {
  const allowedOriginUrl = new URL(options.allowedOrigin);
  if (options.requireHttps) {
    if (
      allowedOriginUrl.protocol !== "https:" ||
      allowedOriginUrl.origin !== new URL(OPENAI_API_BASE_URL).origin
    ) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "unsafe_live_origin",
        detail: "Live verification fetch guard allows only https://api.openai.com.",
      });
    }
  }

  let stepIndex = 0;
  let step2Params: OpenAIResponseParams | null = null;
  const isAuthOnly = options.authOnly === true;
  const expectedStep1CountParams = isAuthOnly
    ? null
    : buildOpenAIInputTokenCountParams(options.expectedStep1Params);

  const expectedSequence: ReadonlyArray<{ readonly method: string; readonly path: string }> =
    isAuthOnly
      ? [{ method: "GET", path: "/v1/models" }]
      : [
          { method: "GET", path: "/v1/models" },
          { method: "POST", path: "/v1/responses/input_tokens" },
          { method: "POST", path: "/v1/responses" },
          { method: "POST", path: "/v1/responses/input_tokens" },
          { method: "POST", path: "/v1/responses" },
        ];

  const guardedFetch: typeof globalThis.fetch = async (input, init) => {
    if (options.abortSignal?.aborted || init?.signal?.aborted) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "interrupted",
        detail: "Read proof was interrupted by signal.",
      });
    }
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    if (options.requireHttps && parsed.protocol !== "https:") {
      throw new OpenAIReadProofGuardError({
        reasonCode: "non_https_destination",
        detail: "Rejected non-HTTPS destination in live verification.",
      });
    }
    if (parsed.origin !== allowedOriginUrl.origin) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "unexpected_origin",
        detail: "Rejected request to an unexpected origin.",
      });
    }
    if (parsed.search.length > 0 || parsed.hash.length > 0) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "unexpected_query_or_pagination",
        detail: "Rejected unexpected query string or pagination parameter.",
      });
    }

    const expected = expectedSequence[stepIndex];
    if (expected === undefined) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "excess_requests",
        detail: isAuthOnly
          ? "Rejected request beyond the strict 1-request auth-only envelope."
          : "Rejected request beyond the strict 5-request read proof envelope.",
      });
    }
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (method !== expected.method || parsed.pathname !== expected.path) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "unexpected_request_order",
        detail: `Rejected out-of-order request at step ${stepIndex + 1}.`,
      });
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    for (const [headerName] of headers.entries()) {
      if (!isAllowedSdkRequestHeader(headerName)) {
        throw new OpenAIReadProofGuardError({
          reasonCode: "unexpected_header",
          detail: "Rejected unexpected custom HTTP header.",
        });
      }
    }
    const authHeader = headers.get("authorization");
    if (authHeader === null || !authHeader.startsWith("Bearer ") || authHeader.length <= 7) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "unexpected_header",
        detail: "Rejected request missing Bearer authorization header.",
      });
    }
    if (options.expectedApiKey !== undefined && authHeader !== `Bearer ${options.expectedApiKey}`) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "auth_header_mismatch",
        detail: "Rejected request with mismatched Bearer authorization header.",
      });
    }
    const sentOrg = headers.get("openai-organization");
    const sentProj = headers.get("openai-project");
    if ((sentOrg ?? null) !== (options.expectedTarget?.organizationId ?? null)) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "target_header_mismatch",
        detail: "Rejected mismatched OpenAI-Organization header.",
      });
    }
    if ((sentProj ?? null) !== (options.expectedTarget?.projectId ?? null)) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "target_header_mismatch",
        detail: "Rejected mismatched OpenAI-Project header.",
      });
    }

    if (method === "POST") {
      if (isAuthOnly || expectedStep1CountParams === null) {
        throw new OpenAIReadProofGuardError({
          reasonCode: "unexpected_request_order",
          detail: "Rejected POST request in auth-only verification mode.",
        });
      }
      if (typeof init?.body !== "string") {
        throw new OpenAIReadProofGuardError({
          reasonCode: "non_json_body",
          detail: "Rejected non-string POST request body.",
        });
      }
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        throw new OpenAIReadProofGuardError({
          reasonCode: "invalid_json_body",
          detail: "Rejected invalid JSON body.",
        });
      }

      if (stepIndex === 1) {
        if (!stableDeepEqual(parsedBody, expectedStep1CountParams)) {
          throw new OpenAIReadProofGuardError({
            reasonCode: "step1_count_body_mismatch",
            detail: "Step 1 input token count payload did not match expected fixed shape.",
          });
        }
      } else if (stepIndex === 2) {
        if (!stableDeepEqual(parsedBody, options.expectedStep1Params)) {
          throw new OpenAIReadProofGuardError({
            reasonCode: "step1_generation_body_mismatch",
            detail: "Step 1 generation payload did not match expected fixed shape.",
          });
        }
      } else if (stepIndex === 3) {
        if (step2Params === null) {
          throw new OpenAIReadProofGuardError({
            reasonCode: "step2_unprepared",
            detail: "Step 2 count attempted before Step 1 marker verification.",
          });
        }
        const expectedStep2CountParams = buildOpenAIInputTokenCountParams(step2Params);
        if (!stableDeepEqual(parsedBody, expectedStep2CountParams)) {
          throw new OpenAIReadProofGuardError({
            reasonCode: "step2_count_body_mismatch",
            detail: "Step 2 input token count payload did not match expected fixed shape.",
          });
        }
      } else if (stepIndex === 4) {
        if (step2Params === null || !stableDeepEqual(parsedBody, step2Params)) {
          throw new OpenAIReadProofGuardError({
            reasonCode: "step2_generation_body_mismatch",
            detail: "Step 2 generation payload did not match expected fixed shape.",
          });
        }
      }
    }

    stepIndex += 1;

    const combinedSignal =
      options.abortSignal && init?.signal
        ? AbortSignal.any([options.abortSignal, init.signal])
        : (options.abortSignal ?? init?.signal);

    const response = await options.baseFetch(rawUrl, {
      ...init,
      ...(combinedSignal ? { signal: combinedSignal } : {}),
      redirect: "error",
    });

    if (response.status >= 300 && response.status < 400) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "redirect_rejected",
        detail: "Rejected HTTP redirect response.",
      });
    }

    if (stepIndex === 1 && response.ok) {
      const cloned = response.clone();
      let payload: unknown;
      try {
        payload = await cloned.json();
      } catch {
        throw new OpenAIReadProofGuardError({
          reasonCode: "malformed_models_response",
          detail: "Models discovery response was not valid JSON.",
        });
      }
      if (
        typeof payload !== "object" ||
        payload === null ||
        !Array.isArray((payload as { readonly data?: unknown }).data) ||
        (payload as { readonly has_more?: unknown }).has_more === true
      ) {
        throw new OpenAIReadProofGuardError({
          reasonCode: "models_pagination_or_shape_rejected",
          detail: "Models discovery response had pagination or invalid structure.",
        });
      }
    }

    return response;
  };

  return {
    fetch: guardedFetch,
    state: {
      requestCount: () => stepIndex,
      expectedStep2Params: (params) => {
        step2Params = params;
      },
    },
  };
}

export interface OpenAIReadProofResult {
  readonly outcome: "passed";
  readonly discoveredModelCount: number;
  readonly generationCount: number;
  readonly mcpReadCount: number;
  readonly step1CountedInputTokens: number;
  readonly step2CountedInputTokens: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly conservativeDebitedMicroUsd: number;
  readonly settledCostMicroUsd: number;
  readonly ledgerCommittedMicroUsd: number;
  readonly aggregateCapMicroUsd: number;
}

export interface RunOpenAIReadProofInput {
  readonly client: OpenAIClientInstance;
  readonly accounting: OpenAIAccountingService;
  readonly readMarker: () => Effect.Effect<string, OpenAIReadProofGuardError | OpenAIWorkflowError>;
  readonly expectedMarker: string;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly expectedTarget?: OpenAIConnectionTarget | undefined;
  readonly aggregateCapMicroUsd?: number | undefined;
  readonly allowUsd1AggregateCap?: boolean | undefined;
  readonly allowUsd10AggregateCap?: boolean | undefined;
  readonly onStep2Prepared?: ((params: OpenAIResponseParams) => void) | undefined;
  readonly skipPinnedCatalogCheck?: boolean | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

interface ParsedFunctionCallItem {
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
  readonly status?: string | undefined;
}

// Match only the documented gpt-6-luna alias or an exact YYYY-MM-DD dated snapshot.
const READ_PROOF_DOCUMENTED_MODEL_PATTERN =
  /^gpt-6-luna(?:-\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))?$/;

function validateModelMatch(actualModel: unknown): void {
  if (typeof actualModel !== "string" || !READ_PROOF_DOCUMENTED_MODEL_PATTERN.test(actualModel)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "unexpected_response_model",
      detail: "Response model did not match pinned gpt-6-luna (possible fallback).",
    });
  }
}

function validateSettledUsage(
  label: string,
  settled: boolean,
  usage: { readonly inputTokens: number; readonly outputTokens: number } | null,
): { readonly inputTokens: number; readonly outputTokens: number } {
  if (!settled) {
    throw new OpenAIReadProofGuardError({
      reasonCode: `${label}_unsettled`,
      detail: `Accounting settlement was not finalized for ${label}.`,
    });
  }
  if (usage === null) {
    throw new OpenAIReadProofGuardError({
      reasonCode: `${label}_missing_usage`,
      detail: `Response usage was missing for ${label}.`,
    });
  }
  if (
    usage.inputTokens < 0 ||
    usage.inputTokens > READ_PROOF_MAX_COUNTED_INPUT_TOKENS ||
    usage.outputTokens < 0 ||
    usage.outputTokens > READ_PROOF_MAX_OUTPUT_TOKENS
  ) {
    throw new OpenAIReadProofGuardError({
      reasonCode: `${label}_excessive_usage`,
      detail: `Reported token usage exceeded read proof bounds on ${label}.`,
    });
  }
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
}

function extractSingleEcWsReadCall(output: ReadonlyArray<unknown>): ParsedFunctionCallItem {
  const functionCalls: Array<ParsedFunctionCallItem> = [];
  for (const item of output) {
    if (typeof item !== "object" || item === null) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "step1_malformed_output_item",
        detail: "Step 1 response contained a malformed output item.",
      });
    }
    const record = item as Record<string, unknown>;
    const type = record.type;
    if (type === "function_call") {
      functionCalls.push({
        call_id: typeof record.call_id === "string" ? record.call_id : "",
        name: typeof record.name === "string" ? record.name : "",
        arguments: typeof record.arguments === "string" ? record.arguments : "",
        status: typeof record.status === "string" ? record.status : undefined,
      });
    } else if (type !== "reasoning" && type !== "message") {
      throw new OpenAIReadProofGuardError({
        reasonCode: "step1_unexpected_output_type",
        detail: "Step 1 response contained an unexpected output action type.",
      });
    }
  }
  if (functionCalls.length !== 1) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "step1_wrong_call_count",
      detail: `Step 1 expected exactly 1 function_call, received ${functionCalls.length}.`,
    });
  }
  const call = functionCalls[0]!;
  if (call.name !== "ec_ws_read") {
    throw new OpenAIReadProofGuardError({
      reasonCode: "step1_wrong_tool_name",
      detail: "Step 1 invoked an unexpected tool name.",
    });
  }
  if (call.status !== undefined && call.status !== "completed") {
    throw new OpenAIReadProofGuardError({
      reasonCode: "step1_call_incomplete",
      detail: "Step 1 function_call status was not completed.",
    });
  }
  if (!CALL_ID_PATTERN.test(call.call_id)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "step1_invalid_call_id",
      detail: "Step 1 function_call call_id failed validation.",
    });
  }
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(call.arguments);
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "step1_invalid_call_arguments",
      detail: "Step 1 function_call arguments were not valid JSON.",
    });
  }
  if (
    typeof parsedArgs !== "object" ||
    parsedArgs === null ||
    Array.isArray(parsedArgs) ||
    Object.keys(parsedArgs as Record<string, unknown>).length !== 0
  ) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "step1_non_empty_arguments",
      detail: "Step 1 function_call arguments must be an empty object {}.",
    });
  }
  return call;
}

function extractFinalMarkerText(output: ReadonlyArray<unknown>): string {
  const texts: Array<string> = [];
  for (const item of output) {
    if (typeof item !== "object" || item === null) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "step2_malformed_output_item",
        detail: "Step 2 response contained a malformed output item.",
      });
    }
    const record = item as {
      readonly type?: unknown;
      readonly role?: unknown;
      readonly status?: unknown;
      readonly content?: unknown;
    };
    if (record.type === "function_call") {
      throw new OpenAIReadProofGuardError({
        reasonCode: "step2_unexpected_tool_call",
        detail: "Step 2 response attempted an unexpected tool call.",
      });
    }
    if (record.type === "reasoning") continue;
    if (record.type !== "message" || record.role !== "assistant") {
      throw new OpenAIReadProofGuardError({
        reasonCode: "step2_unexpected_output_type",
        detail: "Step 2 response contained an unexpected output item type.",
      });
    }
    if (record.status !== undefined && record.status !== "completed") {
      throw new OpenAIReadProofGuardError({
        reasonCode: "step2_message_incomplete",
        detail: "Step 2 assistant message status was not completed.",
      });
    }
    if (!Array.isArray(record.content)) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "step2_missing_content",
        detail: "Step 2 assistant message had no content array.",
      });
    }
    for (const part of record.content) {
      if (
        typeof part === "object" &&
        part !== null &&
        (part as { readonly type?: unknown }).type === "output_text" &&
        typeof (part as { readonly text?: unknown }).text === "string"
      ) {
        texts.push((part as { readonly text: string }).text);
      } else {
        throw new OpenAIReadProofGuardError({
          reasonCode: "step2_unexpected_content_part",
          detail: "Step 2 assistant message contained a non-output_text content part.",
        });
      }
    }
  }
  if (texts.length !== 1) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "step2_wrong_text_part_count",
      detail: `Step 2 expected 1 completed text part, received ${texts.length}.`,
    });
  }
  return texts[0]!.trim();
}

const READ_PROOF_GUARD_REASON_MESSAGES: Readonly<Record<string, string>> = {
  unexpected_cli_arguments: "Command-line arguments are not accepted.",
  ambient_openai_env_rejected: "Ambient OpenAI environment variables are forbidden.",
  live_opt_in_required: "Explicit live opt-in is required.",
  invalid_max_usd_env:
    "Unsupported EC_OPENAI_VERIFY_MAX_USD value; omit it for the $0.05 default or set exactly 1 for the $1 cap or 10 for the $10 cap.",
  invalid_auth_only_env:
    "Unsupported EC_OPENAI_VERIFY_AUTH_ONLY value; omit it for the ordinary read proof or set it to exactly 1 for auth-only models verification.",
  live_mode_not_authorized: "Live HTTPS OpenAI calls require explicit lead opt-in.",
  missing_key_file_env: "One-use secret key file path environment variable is missing.",
  invalid_key_file_path: "One-use secret key file path is invalid.",
  relative_key_file_path: "One-use secret key file path must be absolute.",
  project_root_unresolvable: "Repository root could not be resolved.",
  key_file_inside_project: "One-use secret key file must be located outside the repository.",
  key_file_unreadable: "One-use secret key file could not be accessed.",
  key_file_not_regular_file: "One-use secret key file must be a regular non-symlink file.",
  key_file_hardlink_rejected: "One-use secret key file must not have multiple hard links.",
  key_file_permissions_too_broad: "One-use secret key file permissions must be owner-only.",
  key_file_invalid_size: "One-use secret key file size is outside valid bounds.",
  key_file_identity_changed: "One-use secret key file changed during validation.",
  invalid_api_key_format: "One-use secret key file did not contain a valid OpenAI API key.",
  key_file_unlink_failed: "Failed to unlink verified one-use secret key file before network.",
  interrupted: "Read proof was interrupted by signal.",
  invalid_expected_marker: "Expected synthetic marker format is invalid.",
  invalid_marker: "Synthetic marker format is invalid.",
  invalid_aggregate_cap: "Read proof aggregate spend cap configuration is invalid.",
  pinned_model_missing: "Pinned model profile is missing from the local catalog.",
  pinned_pricing_drift: "Pinned model pricing or limits drifted from verification constants.",
  unsafe_live_origin: "Live verification allows only https://api.openai.com.",
  non_https_destination: "Rejected non-HTTPS destination in live verification.",
  unexpected_origin: "Rejected request to an unexpected origin.",
  unexpected_query_or_pagination: "Rejected unexpected query string or pagination parameter.",
  excess_requests: "Rejected request beyond the strict 5-request envelope.",
  unexpected_request_order: "Rejected out-of-order HTTP request.",
  unexpected_header: "Rejected unexpected HTTP request header.",
  auth_header_mismatch: "Rejected mismatched Bearer authorization header.",
  target_header_mismatch: "Rejected mismatched OpenAI organization or project header.",
  non_json_body: "Rejected non-string POST request body.",
  invalid_json_body: "Rejected invalid JSON POST request body.",
  step1_count_body_mismatch: "Step 1 token count payload did not match expected fixed shape.",
  step1_generation_body_mismatch: "Step 1 generation payload did not match expected fixed shape.",
  step2_unprepared: "Step 2 count attempted before Step 1 verification.",
  step2_count_body_mismatch: "Step 2 token count payload did not match expected fixed shape.",
  step2_generation_body_mismatch: "Step 2 generation payload did not match expected fixed shape.",
  redirect_rejected: "Rejected HTTP redirect response.",
  malformed_models_response: "Model discovery response was not valid JSON.",
  models_pagination_or_shape_rejected:
    "Model discovery response had pagination or invalid structure.",
  models_pagination_rejected: "Model discovery returned multiple pages.",
  models_discovery_failed: "Model discovery request failed.",
  luna_model_not_discovered: "Pinned model was not present in discovered models.",
  luna_model_shut_down: "Pinned model reported a shutdown date.",
  unexpected_response_model: "Response model did not match pinned gpt-6-luna.",
  step1_not_completed: "Step 1 response status was not completed.",
  step1_unsettled: "Accounting settlement was not finalized for step 1.",
  step1_missing_usage: "Response usage was missing for step 1.",
  step1_excessive_usage: "Reported token usage exceeded bounds on step 1.",
  step1_malformed_output_item: "Step 1 response contained a malformed output item.",
  step1_unexpected_output_type: "Step 1 response contained an unexpected output type.",
  step1_wrong_call_count: "Step 1 did not return exactly one tool call.",
  step1_wrong_tool_name: "Step 1 invoked an unexpected tool name.",
  step1_call_incomplete: "Step 1 tool call status was not completed.",
  step1_invalid_call_id: "Step 1 tool call identifier failed validation.",
  step1_invalid_call_arguments: "Step 1 tool call arguments were not valid JSON.",
  step1_non_empty_arguments: "Step 1 tool call arguments must be an empty object.",
  step1_validation_failed: "Step 1 response validation failed.",
  mcp_initialize_failed: "Failed to initialize authenticated MCP session.",
  mcp_read_tool_missing: "Authenticated MCP catalog did not expose ec_ws_read.",
  excess_mcp_reads: "Refused second MCP read during read proof.",
  thread_authority_mismatch: "Isolated plan-mode thread authority check failed.",
  mcp_call_failed: "Authenticated MCP read call failed.",
  mcp_read_error: "Authenticated MCP read returned an error.",
  mcp_read_unexpected_blocks: "Authenticated MCP read did not return a single text block.",
  mcp_read_marker_mismatch: "Authenticated MCP read output did not match expected marker.",
  step2_not_completed: "Step 2 response status was not completed.",
  step2_unsettled: "Accounting settlement was not finalized for step 2.",
  step2_missing_usage: "Response usage was missing for step 2.",
  step2_excessive_usage: "Reported token usage exceeded bounds on step 2.",
  step2_malformed_output_item: "Step 2 response contained a malformed output item.",
  step2_unexpected_tool_call: "Step 2 response attempted an unexpected tool call.",
  step2_unexpected_output_type: "Step 2 response contained an unexpected output type.",
  step2_message_incomplete: "Step 2 assistant message status was not completed.",
  step2_missing_content: "Step 2 assistant message had no content array.",
  step2_unexpected_content_part: "Step 2 assistant message contained an unexpected content part.",
  step2_wrong_text_part_count: "Step 2 did not return exactly one text part.",
  step2_validation_failed: "Step 2 response validation failed.",
  step2_marker_mismatch: "Step 2 final text did not match expected marker.",
};

const READ_PROOF_SDK_REASON_MESSAGES: Readonly<Record<OpenAISdkFailureKind, string>> = {
  invalid_target: "OpenAI organization or project target configuration is invalid.",
  invalid_api_key: "OpenAI API key format is invalid.",
  corrupt_credentials: "Stored OpenAI credentials could not be read.",
  storage_error: "Local credential storage failed.",
  rejected: "OpenAI rejected the API key or organization/project authentication.",
  restricted: "OpenAI denied permission for this API key, organization, or project.",
  credit_exhausted: "OpenAI reported insufficient API credit balance.",
  spend_limit_reached: "OpenAI reported an API spend or usage limit was reached.",
  rate_limited: "OpenAI rate-limited the API request.",
  upstream_error: "OpenAI API returned a temporary server error.",
  unreachable: "Could not reach api.openai.com due to a network or timeout error.",
  aborted: "OpenAI API request was aborted.",
  unknown: "OpenAI API rejected the request.",
};

const ALLOWED_GATE_ERROR_CODES = new Set<string>(OpenAIGateErrorCode.literals);
const ALLOWED_SDK_ERROR_KINDS = new Set<string>(OpenAISdkFailureKind.literals);

interface ClassifiedReadProofError {
  readonly reasonCode: string;
  readonly message: string;
}

const READ_PROOF_SDK_REJECTED_INVALID_API_KEY: ClassifiedReadProofError = {
  reasonCode: "sdk_rejected_invalid_api_key",
  message: "OpenAI rejected the API key as invalid or revoked.",
};

const READ_PROOF_SDK_REJECTED_INVALID_ORGANIZATION: ClassifiedReadProofError = {
  reasonCode: "sdk_rejected_invalid_organization",
  message: "OpenAI rejected the organization scope for this API key.",
};

const READ_PROOF_SDK_REJECTED_INVALID_PROJECT: ClassifiedReadProofError = {
  reasonCode: "sdk_rejected_invalid_project",
  message: "OpenAI rejected the project scope for this API key.",
};

const READ_PROOF_SDK_REJECTED_IP_RESTRICTED: ClassifiedReadProofError = {
  reasonCode: "sdk_rejected_ip_restricted",
  message: "OpenAI rejected the request due to an IP allowlist or network restriction.",
};

// Fixed allowlist mapping known 401 structured codes to static non-secret categories.
const READ_PROOF_SDK_REJECTED_CODE_CATEGORIES: ReadonlyMap<string, ClassifiedReadProofError> =
  new Map<string, ClassifiedReadProofError>([
    ["invalid_api_key", READ_PROOF_SDK_REJECTED_INVALID_API_KEY],
    ["incorrect_api_key", READ_PROOF_SDK_REJECTED_INVALID_API_KEY],
    ["api_key_invalid", READ_PROOF_SDK_REJECTED_INVALID_API_KEY],
    ["revoked_api_key", READ_PROOF_SDK_REJECTED_INVALID_API_KEY],
    ["api_key_revoked", READ_PROOF_SDK_REJECTED_INVALID_API_KEY],
    ["expired_api_key", READ_PROOF_SDK_REJECTED_INVALID_API_KEY],
    ["api_key_expired", READ_PROOF_SDK_REJECTED_INVALID_API_KEY],
    ["invalid_organization", READ_PROOF_SDK_REJECTED_INVALID_ORGANIZATION],
    ["organization_not_found", READ_PROOF_SDK_REJECTED_INVALID_ORGANIZATION],
    ["mismatched_organization", READ_PROOF_SDK_REJECTED_INVALID_ORGANIZATION],
    ["invalid_project", READ_PROOF_SDK_REJECTED_INVALID_PROJECT],
    ["project_not_found", READ_PROOF_SDK_REJECTED_INVALID_PROJECT],
    ["mismatched_project", READ_PROOF_SDK_REJECTED_INVALID_PROJECT],
    ["ip_not_allowed", READ_PROOF_SDK_REJECTED_IP_RESTRICTED],
    ["ip_restricted", READ_PROOF_SDK_REJECTED_IP_RESTRICTED],
    ["invalid_ip", READ_PROOF_SDK_REJECTED_IP_RESTRICTED],
    ["ip_blocked", READ_PROOF_SDK_REJECTED_IP_RESTRICTED],
    ["ip_address_not_allowed", READ_PROOF_SDK_REJECTED_IP_RESTRICTED],
    ["unauthorized_ip", READ_PROOF_SDK_REJECTED_IP_RESTRICTED],
  ]);

function findNestedReadProofGuardError(cause: unknown): OpenAIReadProofGuardError | undefined {
  let current: unknown = cause;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (seen.has(current)) return undefined;
    seen.add(current);
    if (isOpenAIReadProofGuardError(current)) {
      return current;
    }
    if (typeof current !== "object" || !("cause" in current)) {
      return undefined;
    }
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

export function classifyReadProofError(cause: unknown): {
  readonly reasonCode: string;
  readonly message: string;
} {
  if (isOpenAIReadProofGuardError(cause)) {
    const fixedMessage = Object.hasOwn(READ_PROOF_GUARD_REASON_MESSAGES, cause.reasonCode)
      ? READ_PROOF_GUARD_REASON_MESSAGES[cause.reasonCode]
      : undefined;
    if (fixedMessage !== undefined) {
      return { reasonCode: cause.reasonCode, message: fixedMessage };
    }
    return {
      reasonCode: "unexpected_error",
      message: "Read proof failed with an unexpected error.",
    };
  }
  if (isOpenAIGateError(cause) && ALLOWED_GATE_ERROR_CODES.has(cause.code)) {
    return { reasonCode: `gate_${cause.code}`, message: "Local accounting gate refused request." };
  }
  if (isOpenAISdkError(cause) && ALLOWED_SDK_ERROR_KINDS.has(cause.kind)) {
    if (cause.kind === "unknown" && (cause.status === 400 || cause.status === 422)) {
      return {
        reasonCode: "sdk_bad_request",
        message: "OpenAI API rejected the request as malformed.",
      };
    }
    if (cause.kind === "rejected" && (cause.status === undefined || cause.status === 401)) {
      const normalizedCode =
        typeof cause.code === "string" ? cause.code.trim().toLowerCase() : undefined;
      const allowlisted =
        normalizedCode !== undefined
          ? READ_PROOF_SDK_REJECTED_CODE_CATEGORIES.get(normalizedCode)
          : undefined;
      if (allowlisted !== undefined) {
        return allowlisted;
      }
    }
    const fixedMessage = Object.hasOwn(READ_PROOF_SDK_REASON_MESSAGES, cause.kind)
      ? READ_PROOF_SDK_REASON_MESSAGES[cause.kind]
      : undefined;
    if (fixedMessage !== undefined) {
      return { reasonCode: `sdk_${cause.kind}`, message: fixedMessage };
    }
    return {
      reasonCode: "unexpected_error",
      message: "Read proof failed with an unexpected error.",
    };
  }
  if (isOpenAIWorkflowError(cause)) {
    return {
      reasonCode: "workflow_error",
      message: "Isolated read proof workflow failed.",
    };
  }
  return {
    reasonCode: "unexpected_error",
    message: "Read proof failed with an unexpected error.",
  };
}

export type OpenAIReadProofError =
  | OpenAIReadProofGuardError
  | OpenAIWorkflowError
  | OpenAIGateError
  | OpenAISdkError;

export const runOpenAIReadProof = Effect.fn("OpenAIWorkflow.runOpenAIReadProof")(function* (
  input: RunOpenAIReadProofInput,
): Effect.fn.Return<OpenAIReadProofResult, OpenAIReadProofError, Scope.Scope> {
  if (!MARKER_HEX_PATTERN.test(input.expectedMarker)) {
    return yield* new OpenAIReadProofGuardError({
      reasonCode: "invalid_expected_marker",
      detail: "Expected marker must be a 128-bit lowercase hex string.",
    });
  }

  if (!input.skipPinnedCatalogCheck) {
    yield* Effect.try({
      try: () => verifyPinnedLunaCatalogProfile(),
      catch: (cause) =>
        isOpenAIReadProofGuardError(cause)
          ? cause
          : new OpenAIReadProofGuardError({
              reasonCode: "pinned_pricing_drift",
              detail: "Pinned catalog verification failed.",
            }),
    });
  }

  const assertNotAborted = (): Effect.Effect<void, OpenAIReadProofGuardError> =>
    input.abortSignal?.aborted
      ? Effect.fail(
          new OpenAIReadProofGuardError({
            reasonCode: "interrupted",
            detail: "Read proof was interrupted by signal.",
          }),
        )
      : Effect.void;

  yield* assertNotAborted();

  const instanceId = input.instanceId ?? ProviderInstanceId.make("openai-read-proof");
  const proofAttemptId = `read-proof-${NodeCrypto.randomBytes(6).toString("hex")}`;
  const { accounting, tracker } = yield* Effect.try({
    try: () =>
      makeBoundedReadProofAccounting(input.accounting, {
        expectedInstanceId: instanceId,
        expectedTarget: input.expectedTarget,
        aggregateCapMicroUsd: input.aggregateCapMicroUsd,
        allowUsd1AggregateCap: input.allowUsd1AggregateCap,
        allowUsd10AggregateCap: input.allowUsd10AggregateCap,
      }),
    catch: (cause) =>
      isOpenAIReadProofGuardError(cause)
        ? cause
        : new OpenAIReadProofGuardError({
            reasonCode: "invalid_aggregate_cap",
            detail: "Read proof aggregate spend cap configuration is invalid.",
          }),
  });

  // 1) Single-page model discovery requiring gpt-6-luna without shutdown date.
  const discoveredModels = yield* Effect.tryPromise({
    try: async (signal) => {
      const combinedSignal = input.abortSignal
        ? AbortSignal.any([input.abortSignal, signal])
        : signal;
      const page = await input.client.models.list({ signal: combinedSignal });
      const rawData: ReadonlyArray<{ readonly id: string; readonly shutdown_date?: unknown }> =
        Array.isArray(page.data) ? page.data : [];
      if (page.hasNextPage()) {
        throw new OpenAIReadProofGuardError({
          reasonCode: "models_pagination_rejected",
          detail: "Model discovery returned multiple pages.",
        });
      }
      return rawData;
    },
    catch: (cause) => {
      if (input.abortSignal?.aborted) {
        return new OpenAIReadProofGuardError({
          reasonCode: "interrupted",
          detail: "Read proof was interrupted by signal.",
        });
      }
      const nestedGuard = findNestedReadProofGuardError(cause);
      if (nestedGuard !== undefined) {
        return nestedGuard;
      }
      return classifyOpenAISdkError(cause);
    },
  });

  const lunaEntry = discoveredModels.find((entry) => entry.id === READ_PROOF_MODEL_ID);
  if (lunaEntry === undefined) {
    return yield* new OpenAIReadProofGuardError({
      reasonCode: "luna_model_not_discovered",
      detail: "Model gpt-6-luna was not present in the discovered model list.",
    });
  }
  if (typeof lunaEntry.shutdown_date === "string" && lunaEntry.shutdown_date.trim().length > 0) {
    return yield* new OpenAIReadProofGuardError({
      reasonCode: "luna_model_shut_down",
      detail: "Model gpt-6-luna reported a shutdown date.",
    });
  }

  // Snapshot ledger policy fingerprint before Step 1.
  const preSnapshot: OpenAISpendSnapshot = yield* accounting.snapshot({ scope: "application" });
  const policyFingerprint = preSnapshot.policyFingerprint;
  const attribution = {
    openaiOrganizationId: input.expectedTarget?.organizationId ?? null,
    openaiProjectId: input.expectedTarget?.projectId ?? null,
  };

  // 2) Generation 1: fixed synthetic prompt with forced zero-arg ec_ws_read tool.
  yield* assertNotAborted();
  const step1Params = buildReadProofStep1Params();
  const step1Result = yield* executeGatedOpenAIResponse({
    client: input.client,
    accounting,
    requestId: makeOpenAIRequestId({
      threadId: "read-proof",
      runAttemptId: proofAttemptId,
      logicalStep: 0,
    }),
    instanceId,
    params: step1Params,
    expectedPolicyFingerprint: policyFingerprint,
    attribution,
  });

  if (step1Result.response.status !== "completed") {
    return yield* new OpenAIReadProofGuardError({
      reasonCode: "step1_not_completed",
      detail: "Step 1 response status was not completed.",
    });
  }
  const { step1Usage, call } = yield* Effect.try({
    try: () => {
      validateModelMatch(step1Result.response.model);
      const usage = validateSettledUsage("step1", step1Result.settled, step1Result.usage);
      const parsedCall = extractSingleEcWsReadCall(
        Array.isArray(step1Result.response.output) ? step1Result.response.output : [],
      );
      return { step1Usage: usage, call: parsedCall };
    },
    catch: (cause) =>
      isOpenAIReadProofGuardError(cause)
        ? cause
        : new OpenAIReadProofGuardError({
            reasonCode: "step1_validation_failed",
            detail: "Step 1 response validation failed.",
          }),
  });

  // 3) Invoke MCP read exactly once and strictly verify exact proof marker text.
  yield* assertNotAborted();
  const readText = yield* input.readMarker();
  const expectedReadBlock = `${READ_PROOF_FILE_NAME} L1-1/1 (text, 33B)\n1| ${input.expectedMarker}`;
  if (readText !== expectedReadBlock) {
    return yield* new OpenAIReadProofGuardError({
      reasonCode: "mcp_read_marker_mismatch",
      detail:
        "MCP ec_ws_read output did not exactly match the expected synthetic proof marker block.",
    });
  }

  // 4) Generation 2: stateless continuation with fixed prompt, matching call_id, and marker only.
  yield* assertNotAborted();
  const step2Params = buildReadProofStep2Params({
    callId: call.call_id,
    marker: input.expectedMarker,
  });
  input.onStep2Prepared?.(step2Params);

  const step2Result = yield* executeGatedOpenAIResponse({
    client: input.client,
    accounting,
    requestId: makeOpenAIRequestId({
      threadId: "read-proof",
      runAttemptId: proofAttemptId,
      logicalStep: 1,
    }),
    instanceId,
    params: step2Params,
    expectedPolicyFingerprint: policyFingerprint,
    attribution,
  });

  if (step2Result.response.status !== "completed") {
    return yield* new OpenAIReadProofGuardError({
      reasonCode: "step2_not_completed",
      detail: "Step 2 response status was not completed.",
    });
  }
  const { step2Usage, finalText } = yield* Effect.try({
    try: () => {
      validateModelMatch(step2Result.response.model);
      const usage = validateSettledUsage("step2", step2Result.settled, step2Result.usage);
      const text = extractFinalMarkerText(
        Array.isArray(step2Result.response.output) ? step2Result.response.output : [],
      );
      return { step2Usage: usage, finalText: text };
    },
    catch: (cause) =>
      isOpenAIReadProofGuardError(cause)
        ? cause
        : new OpenAIReadProofGuardError({
            reasonCode: "step2_validation_failed",
            detail: "Step 2 response validation failed.",
          }),
  });
  if (finalText !== input.expectedMarker) {
    return yield* new OpenAIReadProofGuardError({
      reasonCode: "step2_marker_mismatch",
      detail: "Step 2 final text did not match the expected synthetic marker.",
    });
  }

  const finalSnapshot = yield* accounting.snapshot({ scope: "application" });

  return {
    outcome: "passed",
    discoveredModelCount: discoveredModels.length,
    generationCount: tracker.attemptsUsed(),
    mcpReadCount: 1,
    step1CountedInputTokens: step1Result.reservation.countedInputTokens,
    step2CountedInputTokens: step2Result.reservation.countedInputTokens,
    totalInputTokens: step1Usage.inputTokens + step2Usage.inputTokens,
    totalOutputTokens: step1Usage.outputTokens + step2Usage.outputTokens,
    conservativeDebitedMicroUsd: tracker.conservativeDebitedMicroUsd(),
    settledCostMicroUsd: finalSnapshot.settledSpendMicroUsd,
    ledgerCommittedMicroUsd: finalSnapshot.totalCommittedMicroUsd,
    aggregateCapMicroUsd: tracker.aggregateCapMicroUsd,
  };
});

export interface IsolatedOpenAIReadProofOptions {
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly apiKey: string;
  readonly target?: OpenAIConnectionTarget | undefined;
  /** Must be true ONLY from the lead-only CLI after opt-in; offline tests pass fixture transport. */
  readonly allowLiveHttps?: boolean | undefined;
  readonly fixtureTransport?: OpenAISdkTestTransport | undefined;
  readonly aggregateCapMicroUsd?: number | undefined;
  readonly allowUsd1AggregateCap?: boolean | undefined;
  readonly allowUsd10AggregateCap?: boolean | undefined;
  readonly fixedMarkerHex?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export const runIsolatedOpenAIReadProof = Effect.fn("OpenAIWorkflow.runIsolatedOpenAIReadProof")(
  function* (
    options: IsolatedOpenAIReadProofOptions,
  ): Effect.fn.Return<
    OpenAIReadProofResult,
    OpenAIReadProofError,
    Scope.Scope | FileSystem.FileSystem | Path.Path
  > {
    if (options.fixtureTransport === undefined && options.allowLiveHttps !== true) {
      return yield* new OpenAIReadProofGuardError({
        reasonCode: "live_mode_not_authorized",
        detail: "Live HTTPS OpenAI calls require explicit lead opt-in.",
      });
    }

    const resolvedAggregateCapMicroUsd = yield* Effect.try({
      try: () =>
        resolveReadProofAggregateCapMicroUsd({
          aggregateCapMicroUsd: options.aggregateCapMicroUsd,
          allowUsd1AggregateCap: options.allowUsd1AggregateCap,
          allowUsd10AggregateCap: options.allowUsd10AggregateCap,
        }),
      catch: (cause) =>
        isOpenAIReadProofGuardError(cause)
          ? cause
          : new OpenAIReadProofGuardError({
              reasonCode: "invalid_aggregate_cap",
              detail: "Read proof aggregate spend cap configuration is invalid.",
            }),
    });

    yield* Effect.try({
      try: () => verifyPinnedLunaCatalogProfile(),
      catch: (cause) =>
        isOpenAIReadProofGuardError(cause)
          ? cause
          : new OpenAIReadProofGuardError({
              reasonCode: "pinned_pricing_drift",
              detail: "Pinned catalog verification failed.",
            }),
    });

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const marker =
      options.fixedMarkerHex ?? NodeCrypto.randomBytes(16).toString("hex").toLowerCase();
    if (!MARKER_HEX_PATTERN.test(marker)) {
      return yield* new OpenAIReadProofGuardError({
        reasonCode: "invalid_marker",
        detail: "Synthetic marker must be 32 lowercase hex characters.",
      });
    }

    yield* fs
      .makeDirectory(options.workspaceRoot, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OpenAIWorkflowError({ detail: "Failed to create proof workspace.", cause }),
        ),
      );
    const proofFilePath = path.join(options.workspaceRoot, READ_PROOF_FILE_NAME);
    yield* fs
      .writeFileString(proofFilePath, `${marker}\n`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new OpenAIWorkflowError({ detail: "Failed to write synthetic proof file.", cause }),
        ),
      );

    const instanceId = ProviderInstanceId.make("openai-read-proof");
    const workflow = yield* makeOpenAIWorkflow({
      stateDir: options.stateDir,
      workspaceRoot: options.workspaceRoot,
      instanceId,
      includeScratchpadTools: false,
      syntheticApiKey: null,
      budget: {
        monthlySpendLimitMicroUsd: resolvedAggregateCapMicroUsd,
        billingPeriodAnchorDay: 1,
        maxConcurrentRequests: 1,
        maxOutputTokens: READ_PROOF_MAX_OUTPUT_TOKENS,
      },
    });
    const initialLedgerSnapshot = yield* workflow.accounting.snapshot({ scope: "application" });
    if (initialLedgerSnapshot.monthlySpendLimitMicroUsd !== resolvedAggregateCapMicroUsd) {
      return yield* new OpenAIReadProofGuardError({
        reasonCode: "invalid_aggregate_cap",
        detail: "Isolated ledger monthly spend limit did not match resolved read proof cap.",
      });
    }

    // Create isolated project and plan-mode thread (no chat dispatch).
    const projectId = ProjectId.make(
      `proj-read-proof-${NodeCrypto.randomBytes(6).toString("hex")}`,
    );
    const project = yield* workflow.projects
      .create({
        commandId: CommandId.make(`cmd-proj-create-${projectId}`),
        projectId,
        workspaceRoot: options.workspaceRoot,
        title: "OpenAI Read Proof",
        defaultModelSelection: {
          instanceId,
          model: READ_PROOF_MODEL_ID,
        },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OpenAIWorkflowError({ detail: "Failed to create isolated proof project.", cause }),
        ),
      );

    const threadId = ThreadId.make(`thr-read-proof-${NodeCrypto.randomBytes(6).toString("hex")}`);
    yield* workflow.orchestrator
      .dispatch({
        type: "thread.create",
        createdBy: "system",
        creationSource: "server",
        commandId: CommandId.make(`cmd-thr-create-${threadId}`),
        threadId,
        projectId: project.id,
        title: "OpenAI Read Proof",
        modelSelection: {
          instanceId,
          model: READ_PROOF_MODEL_ID,
        },
        runtimeMode: "approval-required",
        interactionMode: "plan",
        branch: null,
        worktreePath: null,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OpenAIWorkflowError({ detail: "Failed to create isolated proof thread.", cause }),
        ),
      );

    // Issue and bind a local registry credential for the isolated plan-mode thread.
    const issued = yield* workflow.mcpSessionRegistry.issue({
      threadId,
      providerInstanceId: instanceId,
      browserToolsAvailable: false,
      capabilities: new Set(),
    });
    yield* workflow.mcpProviderSessions.set(issued.config);

    const mcpClient = yield* makeOpenAIMcpClient({
      threadId,
      instanceId,
    }).pipe(
      Effect.provideService(McpProviderSessions.McpProviderSessions, workflow.mcpProviderSessions),
    );

    yield* Scope.addFinalizer(
      yield* Effect.scope,
      Effect.all([
        mcpClient.close.pipe(Effect.ignore),
        workflow.mcpProviderSessions.clear(threadId).pipe(Effect.ignore),
        workflow.mcpSessionRegistry.revokeThread(threadId).pipe(Effect.ignore),
      ]).pipe(Effect.asVoid),
    );

    const { tools: mcpTools } = yield* mcpClient.ensureInitialized().pipe(
      Effect.mapError(
        () =>
          new OpenAIReadProofGuardError({
            reasonCode: "mcp_initialize_failed",
            detail: "Failed to initialize authenticated MCP session for read proof.",
          }),
      ),
    );
    if (!mcpTools.some((tool) => tool.name === "ec_ws_read")) {
      return yield* new OpenAIReadProofGuardError({
        reasonCode: "mcp_read_tool_missing",
        detail: "Authenticated MCP catalog did not expose ec_ws_read.",
      });
    }

    const baseFetch = options.fixtureTransport?.fetch ?? globalThis.fetch;
    const baseURL = options.fixtureTransport?.baseURL ?? OPENAI_API_BASE_URL;
    const allowedOrigin = new URL(baseURL).origin;
    const isOfficialHttpsTarget = baseURL.replace(/\/+$/, "") === OPENAI_API_BASE_URL;
    const step1Params = buildReadProofStep1Params();
    const guarded = makeGuardedReadProofFetch({
      baseFetch,
      allowedOrigin,
      requireHttps: options.fixtureTransport === undefined || isOfficialHttpsTarget,
      expectedStep1Params: step1Params,
      expectedApiKey: options.apiKey,
      expectedTarget: options.target,
      abortSignal: options.abortSignal,
    });

    const client = yield* createOpenAIClient({
      apiKey: options.apiKey,
      target: options.target ?? {},
    }).pipe(
      Effect.provideService(OpenAISdkTestTransport, {
        baseURL,
        fetch: guarded.fetch,
        timeoutMs: options.fixtureTransport?.timeoutMs ?? 15_000,
      }),
    );

    let mcpReadCount = 0;
    const readMarker = Effect.fn("OpenAIWorkflow.readProofMarker")(function* () {
      mcpReadCount += 1;
      if (mcpReadCount > 1) {
        return yield* new OpenAIReadProofGuardError({
          reasonCode: "excess_mcp_reads",
          detail: "Refused second MCP read during read proof.",
        });
      }
      // Verify live project/thread authority immediately before invoking MCP.
      const projection = yield* workflow.projectionStore
        .getThread(threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OpenAIWorkflowError({ detail: "Failed to read isolated proof thread.", cause }),
          ),
        );
      if (
        projection === null ||
        projection.projectId !== project.id ||
        projection.interactionMode !== "plan"
      ) {
        return yield* new OpenAIReadProofGuardError({
          reasonCode: "thread_authority_mismatch",
          detail: "Isolated plan-mode thread authority check failed.",
        });
      }
      const { result } = yield* mcpClient
        .callTool({
          name: "ec_ws_read",
          arguments: { path: READ_PROOF_FILE_NAME, start_line: 1, end_line: 1 },
          expectedCredential: issued.config,
        })
        .pipe(
          Effect.mapError(
            () =>
              new OpenAIReadProofGuardError({
                reasonCode: "mcp_call_failed",
                detail: "MCP ec_ws_read call failed.",
              }),
          ),
        );
      if (result.isError === true) {
        return yield* new OpenAIReadProofGuardError({
          reasonCode: "mcp_read_error",
          detail: "MCP ec_ws_read returned an error.",
        });
      }
      const firstBlock = result.content[0];
      const textBlock =
        result.content.length === 1 &&
        typeof firstBlock === "object" &&
        firstBlock !== null &&
        (firstBlock as { readonly type?: unknown }).type === "text" &&
        typeof (firstBlock as { readonly text?: unknown }).text === "string"
          ? (firstBlock as { readonly text: string }).text
          : null;
      if (textBlock === null) {
        return yield* new OpenAIReadProofGuardError({
          reasonCode: "mcp_read_unexpected_blocks",
          detail: "MCP ec_ws_read did not return a single text block.",
        });
      }
      return textBlock;
    });

    return yield* runOpenAIReadProof({
      client,
      accounting: workflow.accounting,
      readMarker,
      expectedMarker: marker,
      instanceId,
      expectedTarget: options.target,
      aggregateCapMicroUsd: resolvedAggregateCapMicroUsd,
      allowUsd1AggregateCap: options.allowUsd1AggregateCap,
      allowUsd10AggregateCap: options.allowUsd10AggregateCap,
      onStep2Prepared: guarded.state.expectedStep2Params,
      skipPinnedCatalogCheck: true,
      abortSignal: options.abortSignal,
    });
  },
);

export interface OpenAIAuthCheckResult {
  readonly outcome: "passed";
  readonly mode: "auth_only";
  readonly discoveredModelCount: number;
  readonly generationCount: 0;
}

export interface IsolatedOpenAIAuthCheckOptions {
  readonly apiKey: string;
  readonly target?: OpenAIConnectionTarget | undefined;
  /** Must be true ONLY from the lead-only CLI after opt-in; offline tests pass fixture transport. */
  readonly allowLiveHttps?: boolean | undefined;
  readonly fixtureTransport?: OpenAISdkTestTransport | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export const runIsolatedOpenAIAuthCheck = Effect.fn("OpenAIWorkflow.runIsolatedOpenAIAuthCheck")(
  function* (
    options: IsolatedOpenAIAuthCheckOptions,
  ): Effect.fn.Return<OpenAIAuthCheckResult, OpenAIReadProofError> {
    if (options.fixtureTransport === undefined && options.allowLiveHttps !== true) {
      return yield* new OpenAIReadProofGuardError({
        reasonCode: "live_mode_not_authorized",
        detail: "Live HTTPS OpenAI calls require explicit lead opt-in.",
      });
    }

    if (options.abortSignal?.aborted) {
      return yield* new OpenAIReadProofGuardError({
        reasonCode: "interrupted",
        detail: "Read proof was interrupted by signal.",
      });
    }

    const baseFetch = options.fixtureTransport?.fetch ?? globalThis.fetch;
    const baseURL = options.fixtureTransport?.baseURL ?? OPENAI_API_BASE_URL;
    const isOfficialHttpsTarget = baseURL.replace(/\/+$/, "") === OPENAI_API_BASE_URL;

    const guarded = yield* Effect.try({
      try: () =>
        makeGuardedReadProofFetch({
          baseFetch,
          allowedOrigin: new URL(baseURL).origin,
          requireHttps: options.fixtureTransport === undefined || isOfficialHttpsTarget,
          authOnly: true,
          expectedApiKey: options.apiKey,
          expectedTarget: options.target,
          abortSignal: options.abortSignal,
        }),
      catch: (cause) =>
        isOpenAIReadProofGuardError(cause)
          ? cause
          : new OpenAIReadProofGuardError({
              reasonCode: "unexpected_origin",
              detail: "Invalid base URL configured for auth-only verification.",
            }),
    });

    const client = yield* createOpenAIClient({
      apiKey: options.apiKey,
      target: options.target ?? {},
    }).pipe(
      Effect.provideService(OpenAISdkTestTransport, {
        baseURL,
        fetch: guarded.fetch,
        timeoutMs: options.fixtureTransport?.timeoutMs ?? 15_000,
      }),
    );

    const discoveredModels = yield* Effect.tryPromise({
      try: async (signal) => {
        const combinedSignal = options.abortSignal
          ? AbortSignal.any([options.abortSignal, signal])
          : signal;
        const page = await client.models.list({ signal: combinedSignal });
        const rawData: ReadonlyArray<unknown> = Array.isArray(page.data) ? page.data : [];
        if (page.hasNextPage()) {
          throw new OpenAIReadProofGuardError({
            reasonCode: "models_pagination_rejected",
            detail: "Model discovery returned multiple pages.",
          });
        }
        return rawData;
      },
      catch: (cause) => {
        if (options.abortSignal?.aborted) {
          return new OpenAIReadProofGuardError({
            reasonCode: "interrupted",
            detail: "Read proof was interrupted by signal.",
          });
        }
        const nestedGuard = findNestedReadProofGuardError(cause);
        if (nestedGuard !== undefined) {
          return nestedGuard;
        }
        return classifyOpenAISdkError(cause);
      },
    });

    if (guarded.state.requestCount() !== 1) {
      return yield* new OpenAIReadProofGuardError({
        reasonCode: "excess_requests",
        detail: "Auth-only verification did not execute exactly one models request.",
      });
    }

    return {
      outcome: "passed",
      mode: "auth_only",
      discoveredModelCount: discoveredModels.length,
      generationCount: 0,
    };
  },
);

export { NonNegativeInt, ProjectId, TrimmedNonEmptyString };
