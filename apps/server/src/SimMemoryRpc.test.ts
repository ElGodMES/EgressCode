import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bind an isolated WebSocket fixture.
import * as NodeHttp from "node:http";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  SimMemoryError,
  VcsProcessSpawnError,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type SimMemoryRecord,
} from "@egresscode/contracts";
import * as Metric from "effect/Metric";
import * as Rpc from "effect/rpc/Rpc";
import * as TracerModule from "effect/Tracer";
import type * as Tracer from "effect/Tracer";
import * as SecretResolver from "@egresscode/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { RpcMessage, RpcServer } from "effect/rpc";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@egresscode/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@egresscode/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as OrchestratorMcpService from "./mcp/OrchestratorMcpService.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@egresscode/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@egresscode/shared/relayClient";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ReviewVerificationService from "./review/ReviewVerificationService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as SurfaceView from "./surface/SurfaceViewService.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as ServerConfigModule from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as SimMemoryService from "./simMemory/SimMemoryService.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { RpcInstrumentation, rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ScratchThreadPromotion from "./project/ScratchThreadPromotion.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { layer as layerWs, layerWsRpc, WS_RPC_SERVER_OPTIONS } from "./ws.ts";

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ReviewVerificationService.ReviewVerificationService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(SurfaceView.SurfaceViewService)({ disconnect: () => Effect.void }),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "ec-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const projectAlpha = ProjectId.make("sim-alpha");
const projectBeta = ProjectId.make("sim-beta");
const projectRow = (projectId: ProjectId) =>
  ({
    projectId,
    workspaceRoot: `/work/${projectId}`,
  }) as ProjectStore.ProjectRow;

const simRecord = {
  id: "sim:record",
  lessonId: "sim-record",
  projectId: projectAlpha,
  scope: "project",
  text: "Run the focused test before the broad one.",
  rootCause: "The broad check hides the first failure.",
  date: "2026-11-29",
  updatedAt: "2026-11-29T00:00:00.000Z",
  occurrences: 1,
  revision: 1,
  status: "active",
  modelStats: [],
} as SimMemoryRecord;

const simMemoryRpcServices = (
  simMemory: Partial<SimMemoryService.SimMemoryService["Service"]>,
  projects: ReadonlyArray<ProjectId>,
) =>
  Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      list: (options) =>
        Effect.succeed(
          projects
            .filter((projectId) => options?.projectIds?.includes(projectId) ?? true)
            .map(projectRow),
        ),
    }),
    Layer.mock(SimMemoryService.SimMemoryService)(simMemory),
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
  );

type SimRpcMethod =
  | typeof WS_METHODS.simMemoryList
  | typeof WS_METHODS.simMemoryCreate
  | typeof WS_METHODS.simMemoryRevise
  | typeof WS_METHODS.simMemorySetScope
  | typeof WS_METHODS.simMemorySetStatus
  | typeof WS_METHODS.simMemoryRecordObservation;

const makeSimMemoryRpcServer = (options: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly service: Partial<SimMemoryService.SimMemoryService["Service"]>;
  readonly projects?: ReadonlyArray<ProjectId>;
  readonly sessionMethod?: "browser-session-cookie" | "bearer-access-token" | "dpop-access-token";
  readonly subject?: string;
}) =>
  Effect.gen(function* () {
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("sim-memory-test"),
            subject: options.subject ?? "sim-memory-test",
            method: options.sessionMethod ?? "browser-session-cookie",
            scopes: [...options.scopes],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(
            simMemoryRpcServices(options.service, options.projects ?? [projectAlpha, projectBeta]),
          ),
          Layer.merge(RpcAuthorization.layer(options.scopes)),
        ),
      ),
    );
    return { server, exits };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  );

const writeSimMemoryRpc = (
  options: Parameters<typeof makeSimMemoryRpcServer>[0] & {
    readonly method: SimRpcMethod;
    readonly payload: unknown;
  },
) =>
  Effect.gen(function* () {
    const { server, exits } = yield* makeSimMemoryRpcServer(options);
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId(`sim-memory-${options.method}`),
      tag: options.method,
      payload: options.payload,
      headers: Headers.empty,
    } as never);
    return yield* Queue.take(exits);
  });

const createInput = {
  requestId: "req-create",
  scope: "project" as const,
  projectId: projectAlpha,
  fields: {
    text: "Run the focused test before the broad one.",
    rootCause: "The broad check hides the first failure.",
    paths: ["apps/server/src/private-memory.ts"],
  },
};

it.effect.each([
  { sessionMethod: "browser-session-cookie" as const, subject: "sim-memory-local" },
  { sessionMethod: "bearer-access-token" as const, subject: "cloud-connect" },
  { sessionMethod: "dpop-access-token" as const, subject: "cloud-connect" },
])(
  "simMemory.list allows a read-scoped local or forwarded $sessionMethod caller at the destination",
  ({ sessionMethod, subject }) =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly canRead: boolean;
        readonly canOperate: boolean;
        readonly canManageGlobal: boolean;
        readonly projectIds: unknown;
      }> = [];
      const exit = yield* writeSimMemoryRpc({
        method: WS_METHODS.simMemoryList,
        payload: { projectIds: [projectAlpha] },
        scopes: [AuthOrchestrationReadScope],
        sessionMethod,
        subject,
        service: {
          list: (caller, _input) =>
            Effect.sync(() => {
              calls.push({
                canRead: caller.canRead,
                canOperate: caller.canOperate,
                canManageGlobal: caller.canManageGlobal,
                projectIds: caller.projectIds,
              });
              return { records: [] };
            }),
        },
      });
      assert.deepEqual(Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause), {
        records: [],
      });
      assert.deepEqual(calls, [
        {
          canRead: true,
          canOperate: false,
          canManageGlobal: false,
          projectIds: [projectAlpha, projectBeta],
        },
      ]);
    }),
);

it.effect("simMemory mutations require operate, which also carries memory read capability", () =>
  Effect.gen(function* () {
    const calls: Array<{
      readonly canRead: boolean;
      readonly canOperate: boolean;
      readonly canManageGlobal: boolean;
      readonly projectIds: unknown;
    }> = [];
    const service = {
      create: (caller: SimMemoryService.SimMemoryCaller, _input: unknown) =>
        Effect.sync(() => {
          calls.push({
            canRead: caller.canRead,
            canOperate: caller.canOperate,
            canManageGlobal: caller.canManageGlobal,
            projectIds: caller.projectIds,
          });
          return simRecord;
        }),
    } satisfies Partial<SimMemoryService.SimMemoryService["Service"]>;

    const denied = yield* writeSimMemoryRpc({
      method: WS_METHODS.simMemoryCreate,
      payload: createInput,
      scopes: [AuthOrchestrationReadScope],
      service,
    });
    assert.isTrue(Exit.isFailure(denied));
    if (Exit.isFailure(denied)) {
      assert.match(String(Cause.squash(denied.cause)), /orchestration:operate/);
    }
    assert.deepEqual(calls, []);

    const allowed = yield* writeSimMemoryRpc({
      method: WS_METHODS.simMemoryCreate,
      payload: createInput,
      scopes: [AuthOrchestrationOperateScope],
      service,
    });
    assert.deepEqual(
      Exit.isSuccess(allowed) ? allowed.value : Cause.squash(allowed.cause),
      simRecord,
    );
    assert.deepEqual(calls, [
      {
        canRead: true,
        canOperate: true,
        canManageGlobal: true,
        projectIds: [projectAlpha, projectBeta],
      },
    ]);
  }),
);

it.effect.each([
  {
    name: "a stale revision",
    method: WS_METHODS.simMemoryRevise,
    payload: {
      requestId: "req-revise",
      id: simRecord.id,
      expectedRevision: 1,
      mode: "update_in_place" as const,
      fields: { text: "Run the focused test first." },
    },
    serviceKey: "revise" as const,
    reason: "revision_conflict" as const,
  },
  {
    name: "an access denial",
    method: WS_METHODS.simMemorySetScope,
    payload: {
      requestId: "req-scope",
      id: simRecord.id,
      expectedRevision: 1,
      scope: "global" as const,
    },
    serviceKey: "setScope" as const,
    reason: "unauthorized" as const,
  },
])("simMemory RPCs propagate $name without hiding it", ({ method, payload, serviceKey, reason }) =>
  Effect.gen(function* () {
    const service = {
      [serviceKey]: () =>
        Effect.fail(
          new SimMemoryError({
            reason,
            message: "Memory operation rejected.",
            recordId: simRecord.id,
          }),
        ),
    } as Partial<SimMemoryService.SimMemoryService["Service"]>;
    const exit = yield* writeSimMemoryRpc({
      method,
      payload,
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      service,
    });
    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.equal((Cause.squash(exit.cause) as SimMemoryError).reason, reason);
    }
  }),
);

it.effect("routes all six SIM memory methods through the same service instance", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const recordCall = (method: string) =>
      Effect.sync(() => {
        calls.push(method);
        return simRecord;
      });
    const service: Partial<SimMemoryService.SimMemoryService["Service"]> = {
      list: () =>
        Effect.sync(() => {
          calls.push("list");
          return { records: [] };
        }),
      create: () => recordCall("create"),
      revise: () => recordCall("revise"),
      setScope: () => recordCall("setScope"),
      setStatus: () => recordCall("setStatus"),
      recordObservation: () => recordCall("recordObservation"),
    };
    const { server, exits } = yield* makeSimMemoryRpcServer({
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      service,
    });
    const requests: ReadonlyArray<readonly [SimRpcMethod, unknown]> = [
      [WS_METHODS.simMemoryList, { projectIds: [projectAlpha] }],
      [WS_METHODS.simMemoryCreate, createInput],
      [
        WS_METHODS.simMemoryRevise,
        {
          requestId: "req-revise",
          id: simRecord.id,
          expectedRevision: 1,
          mode: "update_in_place",
          fields: { text: "Run the focused test first." },
        },
      ],
      [
        WS_METHODS.simMemorySetScope,
        { requestId: "req-scope", id: simRecord.id, expectedRevision: 1, scope: "global" },
      ],
      [
        WS_METHODS.simMemorySetStatus,
        { requestId: "req-status", id: simRecord.id, expectedRevision: 1, status: "retired" },
      ],
      [
        WS_METHODS.simMemoryRecordObservation,
        {
          requestId: "req-observation",
          id: simRecord.id,
          model: "test-model",
          result: "pass",
          summary: "The focused test caught it.",
        },
      ],
    ];
    for (const [index, [method, payload]] of requests.entries()) {
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId(`sim-memory-${index}`),
        tag: method,
        payload,
        headers: Headers.empty,
      } as never);
    }
    for (const _ of requests) {
      const exit = yield* Queue.take(exits);
      assert.isTrue(
        Exit.isSuccess(exit),
        Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : undefined,
      );
    }
    assert.deepEqual(calls, [
      "list",
      "create",
      "revise",
      "setScope",
      "setStatus",
      "recordObservation",
    ]);
  }),
);

it.effect("SIM memory RPC telemetry keeps bodies, paths, and causal text out of labels", () =>
  Effect.gen(function* () {
    const secretText = "causal details that must stay out of telemetry";
    const secretPath = "apps/server/src/private-memory.ts";
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = TracerModule.make({
      span: (options) => {
        const span = new TracerModule.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const middleware = yield* RpcInstrumentation;
    yield* middleware(Effect.void as never, {
      client: new Rpc.ServerClient(0),
      requestId: RpcMessage.RequestId(99),
      remoteParentSpan: undefined,
      rpc: Rpc.make(WS_METHODS.simMemoryCreate),
      payload: {
        ...createInput,
        fields: { ...createInput.fields, rootCause: secretText, paths: [secretPath] },
      },
      headers: Headers.empty,
    }).pipe(Effect.withTracer(tracer), Effect.orDie);

    const rpcSpan = spans.find((span) => span.name === "ws.rpc.simMemory.create");
    assert.isDefined(rpcSpan);
    const telemetry = JSON.stringify({
      spans: spans.map((span) => [span.name, ...Array.from(span.attributes.values(), String)]),
      metrics: (yield* Metric.snapshot)
        .filter(
          (snapshot) =>
            snapshot.id.startsWith("ec_rpc_") && snapshot.attributes?.method === "simMemory.create",
        )
        .map((snapshot) => [snapshot.id, snapshot.attributes]),
    });
    assert.include(telemetry, "simMemory.create");
    assert.include(telemetry, '"orchestration"');
    assert.notInclude(telemetry, secretText);
    assert.notInclude(telemetry, secretPath);
  }).pipe(Effect.provide(rpcInstrumentationLayer)),
);

it.live(
  "Ws.layer captures build-time SimMemoryService and routes live /ws simMemory.list requests to it",
  () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly canRead: boolean;
        readonly canOperate: boolean;
        readonly canManageGlobal: boolean;
        readonly projectIds: unknown;
      }> = [];
      const mockService: SimMemoryService.SimMemoryService["Service"] = {
        list: (caller) =>
          Effect.sync(() => {
            calls.push({
              canRead: caller.canRead,
              canOperate: caller.canOperate,
              canManageGlobal: caller.canManageGlobal,
              projectIds: caller.projectIds,
            });
            return { records: [simRecord] };
          }),
        create: () => Effect.die("unused"),
        revise: () => Effect.die("unused"),
        setScope: () => Effect.die("unused"),
        setStatus: () => Effect.die("unused"),
        recordObservation: () => Effect.die("unused"),
        readRegisteredProjectLessons: () => Effect.die("unused"),
        recordInjection: () => Effect.die("unused"),
        recordRunOutcome: () => Effect.die("unused"),
      };
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ProjectStore.ProjectStoreV2)({
          list: (options) =>
            Effect.succeed(
              [projectAlpha]
                .filter((projectId) => options?.projectIds?.includes(projectId) ?? true)
                .map(projectRow),
            ),
        }),
        Layer.mock(ServerBrowser.ServerBrowser)({
          profileReporter: Effect.succeed(() => Effect.void),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("sim-memory-ws-test"),
              subject: "local-browser",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "sim-memory-ws-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(AnalyticsService.AnalyticsService)({
          recordOwners: () => Effect.void,
          record: () => Effect.void,
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.fail(
              new VcsProcessSpawnError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                cause: "No VCS commands in the sim memory ws fixture",
              }),
            ),
        }),
        ProviderInstallationGate.layer,
        FetchHttpClient.layer,
      );
      const context = yield* Layer.build(
        HttpRouter.serve(
          layerWs.pipe(
            Layer.provide(Layer.succeed(SimMemoryService.SimMemoryService, mockService)),
          ),
          { disableListenLog: true },
        ).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
            }),
          ),
          Layer.provide(services),
          Layer.provide(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
              {
                origin: "eccode://app",
              },
            ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          }),
      );
      const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        socket.on("message", (data) => {
          const parsed = JSON.parse(data.toString()) as
            | Record<string, unknown>
            | Array<Record<string, unknown>>;
          const messages = Array.isArray(parsed) ? parsed : [parsed];
          const exitMsg = messages.find(
            (msg) => msg._tag === "Exit" && msg.requestId === "sim-ws-1",
          );
          if (exitMsg) {
            resolve(exitMsg);
          }
        });
        socket.once("error", reject);
      });
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "sim-ws-1",
          tag: WS_METHODS.simMemoryList,
          payload: { projectIds: [projectAlpha] },
          headers: [],
        }),
      );
      const exitMsg = yield* Effect.promise(() => responsePromise);
      const exit = exitMsg.exit as { readonly _tag: string; readonly value?: unknown };
      assert.equal(exit._tag, "Success", JSON.stringify(exitMsg));
      assert.deepEqual(exit.value, { records: [simRecord] });
      assert.deepEqual(calls, [
        {
          canRead: true,
          canOperate: true,
          canManageGlobal: true,
          projectIds: [projectAlpha],
        },
      ]);
    }).pipe(Effect.scoped),
);
