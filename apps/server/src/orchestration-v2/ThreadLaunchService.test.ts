import * as DocumentText from "../provider/DocumentText.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as ServerConfig from "../config.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import {
  clearThreadMarketplaceScope,
  readThreadMarketplaceScope,
} from "../mcp/marketplaceMcpScope.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ChatAttachmentId,
  CompletionReceiptSummary,
  ComposerContextId,
  type ChatAttachment,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  GitCommandError,
  MessageId,
  NodeId,
  RunId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  OrchestrationV2ThreadProjectionJson,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  TextGenerationError,
  ServerSettingsError,
  VcsProcessExitError,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Recovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import { ChildProcessSpawner } from "effect/process";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  compareDelegatedTaskGitBaseline,
  resolveDelegatedTaskGitWorktree,
} from "../mcp/delegatedTaskReceiptGitState.ts";
import {
  readTeamDelegatedTaskContext,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  removeUncommittedTeamDelegatedTaskIntent,
  sealTeamWorktreeReceipt,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const decodeCompletionReceiptSummary = Schema.decodeSync(CompletionReceiptSummary);
const dispatchIntakeCommand = (
  command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
) => ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const claudeAdapter = {
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

interface HarnessOptions {
  readonly database?: typeof SqlitePersistence.layerMemory;
  readonly closeTerminal?: TerminalManager.TerminalManager["Service"]["close"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly getLaunchSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
  readonly listWorktreePaths?: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"];
  readonly executeReceiptGit?: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly realPath?: FileSystem.FileSystem["realPath"];
  readonly topLevel?: string;
  readonly readBranch?: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly workspaceRoot?: string;
  readonly pathLayer?: typeof NodePath.layerPosix;
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = options.database ?? SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const checkouts = new Map<string, { repository: string; branch: string }>();
  const create: NonNullable<HarnessOptions["createWorktree"]> =
    options.createWorktree ??
    ((input) =>
      Effect.succeed({
        worktree: {
          path: "/repo-worktrees/feature",
          refName: input.newRefName ?? input.refName,
          headSha: "abc",
        },
      }));
  const createWorktree = vi.fn((...args: Parameters<typeof create>) =>
    create(...args).pipe(
      Effect.tap(({ worktree }) =>
        Effect.sync(() => {
          checkouts.set(worktree.path, { repository: args[0].cwd, branch: worktree.refName });
        }),
      ),
    ),
  );
  const rename: NonNullable<HarnessOptions["renameBranch"]> =
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch }));
  const renameBranch = vi.fn((...args: Parameters<typeof rename>) =>
    rename(...args).pipe(
      Effect.tap(({ branch }) =>
        Effect.sync(() => {
          const checkout = checkouts.get(args[0].cwd);
          if (checkout) checkout.branch = branch;
        }),
      ),
    ),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const closeTerminal = vi.fn(options.closeTerminal ?? (() => Effect.void));
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const testProject =
    options.workspaceRoot === undefined
      ? project
      : { ...project, workspaceRoot: options.workspaceRoot };
  const readBranch =
    options.readBranch ?? ((cwd: string) => Effect.succeed(checkouts.get(cwd)?.branch ?? null));
  const layerExternalServices = Layer.mergeAll(
    NodeServices.layer,
    options.pathLayer ?? Layer.empty,
    options.realPath ? FileSystem.layerNoop({ realPath: options.realPath }) : Layer.empty,
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(testProject)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(testProject),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      execute: (input) => {
        if (
          options.executeReceiptGit &&
          (input.operation === "DelegatedTaskReceiptGitState" ||
            input.operation === "ThreadLaunchService.resolvePinnedBase" ||
            input.operation === "ThreadLaunchService.verifyPinnedBaseCommit")
        ) {
          return options.executeReceiptGit(input);
        }
        return Effect.gen(function* () {
          const { cwd, args } = input;
          if (
            (input.operation === "ThreadLaunchService.resolvePinnedBase" ||
              input.operation === "ThreadLaunchService.verifyPinnedBaseCommit") &&
            args[0] === "rev-parse" &&
            args[1] === "--verify"
          ) {
            const target = args.at(-1)?.replace(/\^\{commit\}$/, "") ?? "";
            if (/^[0-9a-f]{40,64}$/i.test(target)) {
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: `${target}\n`,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }
          }
          const branch = args[0] === "symbolic-ref" ? yield* readBranch(cwd) : null;
          return {
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout:
              branch !== null
                ? `refs/heads/${branch}\n`
                : (checkouts.get(cwd)?.repository ?? cwd) +
                  "/.git\n" +
                  (args.includes("--show-toplevel")
                    ? (options.topLevel ?? cwd.replaceAll("\\", "/")) + "\n"
                    : ""),
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        });
      },
      listWorktreePaths:
        options.listWorktreePaths ??
        ((cwd) => {
          const repository = checkouts.get(cwd)?.repository ?? cwd;
          return Effect.succeed([
            repository,
            ...Array.from(checkouts)
              .filter(([, checkout]) => checkout.repository === repository)
              .map(([root]) => root),
            "/repo-worktrees/existing ",
            "W:/Listed",
          ]);
        }),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(testProject.workspaceRoot),
      createWorktree,
      renameBranch,
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree,
      deleteLocalBranch,
      currentBranch: (cwd) => readBranch(cwd).pipe(Effect.map((branch) => branch?.trim() || null)),
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    layerServerSettings,
    ProviderRegistryMock.layer(options.providers),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => interceptDispatch(command, threads.dispatch),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        layerOrchestrator,
        IdAllocator.layer,
        options.getLaunchSettings === undefined
          ? Layer.empty
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: options.getLaunchSettings,
            }),
      ),
    ),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              pinnedAt: null,
              archivedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = ThreadTitleRegeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        layerExternalServices,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerTitleRegeneration,
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      layerOutbox,
      layerDatabase,
      layerExternalServices,
    ),
    createWorktree,
    checkouts,
    removeWorktree,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
    closeTerminal,
  };
}

function launchInput(input: {
  readonly command: string;
  readonly thread: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}) {
  return {
    commandId: CommandId.make(input.command),
    threadId: ThreadId.make(input.thread),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: input.workspace ?? { type: "root" as const },
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${input.message}:id`),
            text: input.message,
            attachments: [],
          },
        }),
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
}

it.effect.each(
  (["new", "existing"] as const).flatMap((target) =>
    (["user", "agent"] as const).map((createdBy) => ({ target, createdBy })),
  ),
)(
  "attributes $createdBy-configured automations in $target threads without changing their prompt",
  ({ target, createdBy }) => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const existing =
        target === "existing"
          ? yield* launches.launch(
              launchInput({ command: "command:existing", thread: "thread:existing" }),
            )
          : null;
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:attribution"),
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: existing?.threadId ?? null,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy,
        creationSource: createdBy === "agent" ? "mcp" : "web",
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "succeeded");
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      const thread =
        projectThreads.find((candidate) => candidate.id === existing?.threadId) ??
        projectThreads[0];
      assert.isDefined(thread);
      assert.equal(result.threadId, thread!.id);
      const projection = yield* threads.getThreadProjection(thread!.id);
      const wire = yield* encodeThreadProjection(projection);
      assert.equal(wire.messages[0]?.text, task.prompt);
      assert.equal(wire.messages[0]?.scheduledTaskId, task.id);
      assert.equal(wire.messages[0]?.createdBy, createdBy);
      const turnItem = wire.turnItems.find(
        (item): item is Extract<typeof item, { type: "user_message" }> =>
          item.type === "user_message",
      );
      assert.equal(turnItem?.text, task.prompt);
      assert.equal(turnItem?.scheduledTaskId, task.id);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect(
  "returns no dispatched thread when sending an automation to a missing thread fails",
  () => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:missing", thread: "thread:missing" }),
      );
      const { task } = yield* tasks.upsert({
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:missing:delete"),
        threadId,
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "failed");
      assert.isNull(result.threadId);
      assert.equal(result.task.threadId, threadId);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect("leaves a task delegated from a linked environment out of the top-level list", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* launches.launch(
      launchInput({ command: "command:top-level", thread: "thread:top-level" }),
    );
    const delegated = yield* launches.launch({
      ...launchInput({ command: "command:delegated", thread: "thread:delegated" }),
      createdBy: "agent",
      creationSource: "mcp",
      linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:linked"),
        threadId: ThreadId.make("thread:remote-parent"),
        title: "Remote parent",
      },
    });
    const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.deepEqual(
      listed.map((thread) => thread.id),
      [ThreadId.make("thread:top-level")],
    );
    const all = yield* threads.listProjectThreads({ projectId, includeSubagents: true });
    assert.include(
      all.map((thread) => thread.id),
      delegated.threadId,
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("records marketplaceScope and delegatedFrom scope on thread launch", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const explicitThread = yield* launches.launch({
      ...launchInput({ command: "command:mkt-explicit", thread: "thread:mkt-explicit" }),
      marketplaceScope: {
        subagent: true,
        role: "coder",
        allowedMarketplaceIds: ["filesystem", "postgres"],
      },
    });
    const delegatedThread = yield* launches.launch({
      ...launchInput({ command: "command:mkt-delegated", thread: "thread:mkt-delegated" }),
      createdBy: "agent",
      creationSource: "mcp",
      initialMessage: {
        text: "Act as the reviewer sub-agent for this task.\nCheck the diff.",
        attachments: [],
      },
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:linked"),
        threadId: ThreadId.make("thread:remote-parent-mkt"),
        title: "Remote parent",
      },
    });
    yield* Effect.sync(() => {
      assert.deepEqual(readThreadMarketplaceScope(explicitThread.threadId), {
        subagent: true,
        role: "coder",
        allowedMarketplaceIds: ["filesystem", "postgres"],
      });
      assert.deepEqual(readThreadMarketplaceScope(delegatedThread.threadId), {
        subagent: true,
        role: "reviewer",
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          clearThreadMarketplaceScope(explicitThread.threadId);
          clearThreadMarketplaceScope(delegatedThread.threadId);
        }),
      ),
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("runs a thread-bound automation on the provider the thread uses now", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:switched", thread: "thread:switched" }),
    );
    const { task } = yield* tasks.upsert({
      id: ScheduledTaskId.make("scheduled-task:switched"),
      title: "Hourly check",
      prompt: "Check on the delegated workers.",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: launched.threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* threads.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("command:switch-selection"),
      threadId: launched.threadId,
      modelSelection: claudeModelSelection,
    });

    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.scheduledTaskId === task.id);
    const run = projection.runs.find((item) => item.id === message?.runId);
    assert.deepStrictEqual(run?.modelSelection, claudeModelSelection);
    assert.deepStrictEqual(projection.thread.modelSelection, claudeModelSelection);
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
});

it.effect("retains automation and sender attribution while a message waits in the queue", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:automation:queue",
        thread: "thread:automation:queue",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    const scheduledTaskId = ScheduledTaskId.make("scheduled-task:queued");
    const senderThreadId = ThreadId.make("thread:agent-sender");
    const queued = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued"),
      scheduledTaskId,
      senderThreadId,
      text: "Run the audit",
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(queued.delivery, "queued");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.id === queued.message.id);
    assert.equal(message?.scheduledTaskId, scheduledTaskId);
    assert.equal(message?.senderThreadId, senderThreadId);
    assert.equal(message?.text, "Run the audit");
    // A fresh send queues instead of steering, so it needs no steerable run.
    const fresh = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued-fresh"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued-fresh"),
      text: "Start over",
      attachments: [],
      mode: "steer",
      freshContext: true,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(fresh.delivery, "queued");
    assert.isTrue(fresh.run.freshContext);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("provisions independent launches concurrently instead of behind a global semaphore", () =>
  Effect.gen(function* () {
    const setupCount = yield* Ref.make(0);
    const bothEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Ref.updateAndGet(setupCount, (count) => count + 1).pipe(
          Effect.tap((count) =>
            count === 2 ? Deferred.succeed(bothEntered, undefined) : Effect.void,
          ),
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const results = yield* Effect.all(
        [
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-a",
              thread: "thread:launch:concurrent-a",
              message: "First",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-b",
              thread: "thread:launch:concurrent-b",
              message: "Second",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        results.map((result) => result.projection.runs[0]?.status),
        ["preparing", "preparing"],
      );
      yield* Deferred.await(bothEntered);
      assert.equal(yield* Ref.get(setupCount), 2);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([" /COMPACT "])(
  "uses the first conversation message for a title after %s",
  (nativeCommand) =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const launched = yield* launches.launch({
          ...launchInput({
            command: "compact-title",
            thread: "compact-title-thread",
            message: nativeCommand,
          }),
          generateTitle: true,
        });
        assert.isUndefined(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration,
        );
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.lastVisitedAt);
        assert.isFalse(
          (yield* outbox.listByCommandId(CommandId.make("compact-title"))).some(
            (effect) => effect.request.type === "thread-title.generate",
          ),
        );
        const commandId = CommandId.make("compact-title-conversation");
        const messageId = MessageId.make("compact-title-conversation-message");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId,
          createdBy: "user",
          creationSource: "web",
          text: "Fix the failing parser",
          attachments: [],
          dispatchMode: { type: "defer_start" },
        });
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration
            ?.requestId,
          commandId,
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId))
            .filter((effect) => effect.request.type === "thread-title.generate")
            .map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "initial", messageId } }],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("keeps native maintenance commands out of steering and restart messages", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      for (const scenario of [
        {
          name: "compact-steer",
          first: "Fix the parser",
          next: " /COMPACT ",
          mode: "steer_active",
        },
        {
          name: "compact-restart",
          first: "Fix the parser",
          next: "/compact",
          mode: "restart_active",
        },
        {
          name: "logout-steer",
          first: "Fix the parser",
          next: "/logout",
          mode: "steer_active",
        },
        {
          name: "logout-restart",
          first: "Fix the parser",
          next: "/logout",
          mode: "restart_active",
        },
        {
          name: "steer-logout",
          first: "/logout",
          next: "Continue with the parser",
          mode: "steer_active",
        },
        {
          name: "steer-compaction",
          first: "/compact",
          next: "Continue with the parser",
          mode: "steer_active",
        },
      ] as const) {
        const launched = yield* launches.launch(
          launchInput({
            command: `${scenario.name}:launch`,
            thread: scenario.name,
            message: scenario.first,
          }),
        );
        const before = yield* threads.getThreadProjection(launched.threadId);
        const targetRun = before.runs[0];
        if (targetRun === undefined) return yield* Effect.die("Launch must create a run");
        const commandId = CommandId.make(`${scenario.name}:message`);
        const dispatch = threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId: MessageId.make(`${scenario.name}:message`),
          createdBy: "user",
          creationSource: "web",
          text: scenario.next,
          attachments: [],
          dispatchMode: { type: scenario.mode, targetRunId: targetRun.id },
        });
        if (scenario.name.startsWith("steer-")) {
          yield* dispatch;
          const queued = (yield* threads.getThreadProjection(launched.threadId)).runs[1];
          assert.equal(queued?.status, "queued");
          assert.equal(queued?.userMessageId, MessageId.make(`${scenario.name}:message`));
          continue;
        }
        const failure = yield* dispatch.pipe(Effect.flip);
        assert.include(
          String(failure.cause).toLowerCase(),
          scenario.name.includes("logout") ? "sign" : "context compaction",
        );
        const after = yield* threads.getThreadProjection(launched.threadId);
        assert.deepEqual(after.messages, before.messages);
        assert.deepEqual(after.thread.titleRegeneration, before.thread.titleRegeneration);
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      }
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("arms durable title generation after accepting the first message", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateTitle: (input) =>
        Effect.succeed({
          title: input.previousTitle === undefined ? "Generated title" : "Regenerated title",
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
      const input = {
        ...launchInput({
          command: "command:launch:title-generation",
          thread: "thread:launch:title-generation",
          message: "Generate my title",
        }),
        title: "Generate my title",
        generateTitle: true,
      };
      const launched = yield* launches.launch(input);
      const generationCommandId = input.commandId;

      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.thread.title, "Generate my title");
      assert.equal(projection.thread.titleRegeneration?.requestId, generationCommandId);
      assert.deepEqual(
        (yield* outbox.listByCommandId(generationCommandId)).map((effect) => effect.request),
        [
          {
            type: "thread-title.generate",
            kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
          },
        ],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: generationCommandId,
        kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
      });
      const generated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(generated.thread.title, "Generated title");
      assert.deepEqual(
        harness.generateThreadTitle.mock.calls[0]?.[0]?.modelSelection,
        DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      );

      const manualRequestId = CommandId.make("command:title-generation:manual");
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: manualRequestId,
        threadId: launched.threadId,
        regenerateTitle: true,
      });
      assert.deepEqual(
        (yield* outbox.listByCommandId(manualRequestId)).map((effect) => effect.request),
        [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: manualRequestId,
        kind: { type: "regenerate" },
      });
      const regenerated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(regenerated.thread.title, "Regenerated title");
      assert.equal(
        harness.generateThreadTitle.mock.calls[1]?.[0]?.previousTitle,
        "Generated title",
      );

      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:title-generation:user-rename"),
        threadId: launched.threadId,
        title: "Keep my title",
      });
      const renamed = yield* threads.getThreadProjection(launched.threadId);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* threads.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make("command:title-generation:stale-completion"),
        threadId: launched.threadId,
        requestId: generationCommandId,
        title: "Stale generated title",
      });
      const afterStaleCompletion = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(afterStaleCompletion.thread.title, "Keep my title");
      assert.equal(
        DateTime.toEpochMillis(afterStaleCompletion.thread.updatedAt),
        DateTime.toEpochMillis(renamed.thread.updatedAt),
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a rejected initial message leaves no title change and no new thread", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:launch:reused-title-failure");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:launch:reused-title-failure:create"),
        threadId,
        projectId,
        title: "Original title",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const commandId = CommandId.make("command:launch:reused-title-failure");
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: commandId,
            thread: threadId,
            message: "Generate a provisional title",
          }),
          reuseExistingThread: true,
          title: "Generate a provisional title",
          generateTitle: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("missing-provider"),
            model: "missing-model",
          },
        })
        .pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(failed));
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Original title");
      assert.isUndefined(projection.thread.titleRegeneration);
      assert.isEmpty(projection.messages);
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${commandId}:initial-message`)));

      // The orchestrator refuses this goal command, after the launch's own checks pass.
      const newThreadId = ThreadId.make("thread:launch:rejected-new-thread");
      const rejected = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:rejected-new-thread",
            thread: newThreadId,
            message: "/goal pause",
          }),
          modelSelection: claudeModelSelection,
        })
        .pipe(Effect.flip);
      if (rejected._tag !== "ThreadLaunchError") {
        assert.fail(`expected ThreadLaunchError, got ${rejected._tag}`);
      }
      assert.equal(rejected.operation, "create-thread");
      assert.isNull(yield* threads.getThreadShell(newThreadId));
    }).pipe(Effect.provide(harness.layer));
  }),
);

// Stands `projectId` in for a plain folder, not a Git repository, so Git fails
// there with the error a real one raises. It is the Scratch project unless
// `scratch` is false.
function scratchHarness({ scratch = true }: { readonly scratch?: boolean } = {}) {
  const claimed: Array<ThreadId> = [];
  const scratchRoot = project.workspaceRoot;
  const notARepository = (operation: string, cwd: string) =>
    new GitCommandError({
      operation,
      command: "vcs-route",
      cwd,
      detail: "Failed to resolve the VCS driver for this Git command.",
    });
  const harness = makeHarness({
    managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: (id) => Effect.succeed(scratch && id === projectId),
      folderForThread: (input) =>
        Effect.sync(() => {
          if (!scratch || input.projectId !== projectId) return Option.none();
          claimed.push(input.threadId);
          return Option.some(`/scratch/folder-${claimed.length}`);
        }),
    }),
    git: { repositoryRoot: (cwd) => Effect.succeed(cwd === scratchRoot ? null : cwd) },
    // The other project is a repository Git cannot read, which must not count as none.
    isGitRepository: (cwd) =>
      cwd === scratchRoot
        ? Effect.succeed(false)
        : Effect.fail(
            new VcsProcessExitError({
              operation: "GitVcsDriver.probeWorkTree",
              command: "git rev-parse",
              cwd,
              exitCode: 128,
              detail: "fatal: bad config line 1",
            }),
          ),
    remoteExists: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.remoteExists", input.cwd))
        : Effect.succeed(true),
    createWorktree: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.createWorktree", input.cwd))
        : Effect.succeed({
            worktree: {
              path: "/other-repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
  });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return {
    ...harness,
    claimed,
    layer: Layer.mergeAll(harness.layer, layerScheduledTasks),
  };
}

const worktreeStrategy = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;

/** Settles once preparation releases the run, or fails it. */
const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.effect.each([
  { prefix: "my-prefix", collision: null, expected: /^my-prefix\/[0-9a-f]{8}$/ },
  { prefix: "my-prefix", collision: "my-prefix", expected: /^my-prefix-[0-9a-f]{8}$/ },
  { prefix: "team/topic", collision: "team", expected: /^team-topic-[0-9a-f]{8}$/ },
])("keeps prefix '$prefix' with collision '$collision' when naming fails", (scenario) =>
  Effect.gen(function* () {
    const namingAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      serverSettings: {
        branchNamePrefix: "global-prefix",
        projectSettingsOverrides: {
          [projectId]: { branchNamingMode: "static", branchNamePrefix: scenario.prefix },
        },
      },
      hasCommit: ({ refName }) => Effect.succeed(refName === `refs/heads/${scenario.collision}`),
      generateBranchName: () =>
        Deferred.succeed(namingAttempted, undefined).pipe(
          Effect.andThen(
            Effect.fail(
              new TextGenerationError({ operation: "generateBranchName", detail: "Unavailable" }),
            ),
          ),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "prefix-launch",
          thread: "prefix-thread",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.match(projection.thread.branch!, scenario.expected);
      yield* Deferred.await(namingAttempted);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "starts a worktree with the default temporary name when settings secrets cannot be read",
  () => {
    const harness = makeHarness({
      getLaunchSettings: Effect.fail(
        new ServerSettingsError({ settingsPath: "/settings.json", operation: "read-secret" }),
      ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "settings-fallback",
          thread: "settings-fallback-thread",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.match(projection.thread.branch!, /^ec\/[0-9a-f]{8}$/);
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("renames a temporary branch with a configured prefix when generation succeeds", () => {
  const harness = makeHarness({
    serverSettings: { branchNamingMode: "static", branchNamePrefix: "my-prefix" },
    generateBranchName: () => Effect.succeed({ branch: "my-prefix/fix-parser" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "prefix-rename",
        thread: "prefix-rename-thread",
        message: "Fix the parser",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter((stored) => stored.commandId === "prefix-rename:branch-rename"),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.thread.branch, "my-prefix/fix-parser");
    assert.match(
      harness.renameBranch.mock.calls[0]?.[0]?.oldBranch ?? "",
      /^my-prefix\/[0-9a-f]{8}$/,
    );
  }).pipe(Effect.provide(harness.layer));
});

function scheduledTaskInput(id: string, targetProjectId: ProjectId) {
  return {
    id: ScheduledTaskId.make(id),
    title: "Daily summary",
    prompt: "Summarize the day.",
    enabled: false,
    schedule: { type: "interval" as const, everyMs: 60_000 },
    projectId: targetProjectId,
    threadId: null,
    workspaceStrategy: worktreeStrategy,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };
}

it.effect.each([false, true])(
  "binds the provisioned checkout when a retry wins preparation after commit (draft %s)",
  (reuseExistingThread) =>
    Effect.gen(function* () {
      const committed = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const harness = makeHarness({
        dispatch: (command, dispatch) =>
          dispatch(command).pipe(
            Effect.tap((result) =>
              command.commandId === "competing-launch" &&
              !result.replayed &&
              (command.type === "thread.create" ||
                (command.type === "thread.metadata.update" && command.expectedEmpty))
                ? Deferred.succeed(committed, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                  )
                : Effect.void,
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const input = launchInput({
          command: "competing-launch",
          thread: "competing-launch",
          message: "Inspect",
          workspace: worktreeStrategy,
        });
        if (reuseExistingThread) {
          yield* launches.launch(
            launchInput({ command: "empty-draft", thread: "competing-launch" }),
          );
        }
        const original = yield* launches
          .launch({ ...input, reuseExistingThread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(committed);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const claimed = yield* threads.getThreadProjection(input.threadId);
        assert.deepEqual(
          claimed.runs.map((run) => run.worktreeBindingProjectId),
          [projectId],
        );
        const replay = yield* launches.launch({
          ...input,
          reuseExistingThread,
          workspaceStrategy: { type: "root" },
        });
        assert.deepEqual(claimed.runs[0]?.workspacePreparation, worktreeStrategy);
        assert.isTrue(replay.resumed);
        const settled = yield* preparationSettled(input.threadId);
        yield* Deferred.succeed(resume, undefined);
        const first = yield* Fiber.join(original);
        assert.isFalse(first.resumed);
        assert.equal(first.sequence, replay.sequence);
        assert.equal(settled.messages.length, 1);
        assert.equal(harness.createWorktree.mock.calls.length, 1);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.deepEqual(settled.runs[0]?.lessonRootBinding, {
          projectId,
          root: "/repo-worktrees/feature",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([
  { path: null, branch: null },
  { path: "/repo-worktrees/feature", branch: "feature", gitOnly: true },
  { path: "/other-checkout", branch: "other" },
  { path: "/repo-worktrees/feature", branch: null },
])(
  "invalidates the resumed checkout on cancellation with competing metadata $path / $branch",
  (competing) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let attempts = 0;
      let actualBranch = "feature";
      const harness = makeHarness({
        readBranch: () => Effect.succeed(actualBranch),
        runSetup: () =>
          ++attempts === 1
            ? Effect.die("first setup failed")
            : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const input = launchInput({
          command: "cancel-resumed",
          thread: "cancel-resumed",
          message: "Inspect",
          workspace: { ...worktreeStrategy, branch: "feature" },
        });
        yield* launches.launch(input);
        const failed = yield* preparationSettled(input.threadId);
        const run = failed.runs[0]!;
        assert.equal(run.preparedWorktreeRoot, "/repo-worktrees/feature");
        yield* launches.retryPreparation({
          commandId: CommandId.make("cancel-resumed-retry"),
          threadId: input.threadId,
          runId: run.id,
        });
        yield* Deferred.await(entered);
        if (competing.gitOnly) actualBranch = "replacement";
        else if (competing.path !== null) {
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("move-checkout"),
            threadId: input.threadId,
            worktreePath: competing.path,
            branch: competing.branch,
          });
        }
        assert.isTrue(yield* tracker.cancel(input.threadId));
        const stopped = yield* threads.getThreadProjection(input.threadId);
        assert.isUndefined(stopped.runs[0]?.preparedWorktreeRoot);
        assert.equal(stopped.thread.worktreePath, competing.path);
        assert.equal(stopped.thread.branch, competing.branch);
        assert.isEmpty(harness.removeWorktree.mock.calls);
        assert.isEmpty(harness.deleteLocalBranch.mock.calls);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["startup", "shutdown", "legacy"] as const)(
  "recovers a recorded preparation at %s",
  (scenario) =>
    Effect.gen(function* () {
      const recorded = yield* Deferred.make<void>();
      const harness = makeHarness({
        runSetup: () => Deferred.succeed(recorded, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "restart",
          thread: "restart",
          message: "Inspect",
          workspace: { ...worktreeStrategy, branch: "feature" },
        });
        yield* launches.launch(input);
        yield* Deferred.await(recorded);
        const before = yield* threads.getThreadProjection(input.threadId);
        const run = before.runs[0]!;
        assert.equal(run.status, "preparing");
        assert.equal(run.preparedWorktreeRoot, "/repo-worktrees/feature");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "checkout-recovery-" });
        const databasePath = path.join(directory, "snapshot.sqlite");
        const original = yield* SqlClient.SqlClient;
        yield* original`VACUUM INTO ${databasePath}`;
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const fresh = makeHarness({
          database: SqlitePersistence.layerFromPath(databasePath).pipe(
            Layer.provide(NodeServices.layer),
            Layer.orDie,
          ),
          runSetup: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.as({ status: "no-script" as const }),
            ),
        });
        fresh.checkouts.set("/repo-worktrees/feature", { repository: "/repo", branch: "feature" });
        yield* Effect.gen(function* () {
          assert.notStrictEqual(yield* ThreadLaunch.ThreadLaunchService, launches);
          const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
          const sql = yield* SqlClient.SqlClient;
          if (scenario === "legacy") {
            yield* sql`UPDATE orchestration_v2_projection_runs
            SET payload_json = json_remove(payload_json, '$.preparedWorktreeBranch')
            WHERE run_id = ${run.id}`;
          }
          if (scenario !== "startup") {
            const result = yield* recovery.reconcile(
              scenario === "shutdown" ? "shutdown" : "startup",
            );
            assert.equal(result.terminalizedRuns, 1);
            const current = yield* ThreadManagement.ThreadManagementService.use((service) =>
              service.getThreadProjection(input.threadId),
            );
            assert.equal(current.runs[0]?.status, "cancelled");
            assert.equal(current.thread.branch, before.thread.branch);
            assert.isEmpty(fresh.runSetup.mock.calls);
            assert.isEmpty(fresh.removeWorktree.mock.calls);
            assert.isEmpty(fresh.deleteLocalBranch.mock.calls);
            return;
          }
          assert.equal((yield* recovery.recover).terminalizedRuns, 0);
          yield* Deferred.await(entered);
          assert.equal((yield* recovery.recover).terminalizedRuns, 0);
          yield* Deferred.succeed(finish, undefined);
          const after = yield* preparationSettled(input.threadId);
          assert.lengthOf(after.messages, 1);
          assert.lengthOf(after.runs, 1);
          assert.equal(after.runs[0]?.status, "starting");
          assert.deepEqual(after.runs[0]?.lessonRootBinding, {
            projectId,
            root: run.preparedWorktreeRoot,
          });
          assert.lengthOf(harness.createWorktree.mock.calls, 1);
          const history = yield* EventStore.EventStoreV2.use((events) =>
            events
              .read({ threadId: input.threadId, eventType: "run.updated" })
              .pipe(Stream.runCollect),
          );
          const statuses = history.flatMap(({ event }) =>
            event.type === "run.updated" && event.payload.id === run.id
              ? [event.payload.status]
              : [],
          );
          assert.include(statuses, "preparing");
          assert.include(statuses, "starting");
          assert.notInclude(statuses, "cancelled");
          const starts = yield* sql`SELECT status FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${input.threadId} AND effect_type = 'provider-turn.start'`;
          assert.deepEqual(starts, [{ status: "pending" }]);
          assert.equal(after.messages[0]?.id, before.messages[0]?.id);
          assert.equal(after.runs[0]?.id, run.id);
          assert.lengthOf(fresh.createWorktree.mock.calls, 0);
          assert.lengthOf(fresh.runSetup.mock.calls, 1);
        }).pipe(
          Effect.provide(
            Layer.fresh(Recovery.layerWithPreparation.pipe(Layer.provideMerge(fresh.layer))),
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["metadata", "git", "repository", "unavailable", "during setup"])(
  "preserves a competing branch at the same checkout (%s)",
  (drift) => {
    let actualBranch = "feature";
    let setups = 0;
    const harness = makeHarness({
      ...(drift === "repository"
        ? { listWorktreePaths: () => Effect.succeed(["/repo", "/repo-worktrees/feature"]) }
        : {}),
      readBranch: () => Effect.succeed(actualBranch),
      runSetup: () => {
        if (++setups === 2 && drift === "during setup") actualBranch = "replacement";
        return Effect.succeed({ status: "no-script" as const });
      },
      dispatch: (command, dispatch) =>
        command.commandId === "branch-race:release"
          ? Effect.die("release failed")
          : dispatch(command),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "branch-race",
        thread: "branch-race",
        message: "Inspect",
        workspace: { ...worktreeStrategy, branch: "feature" },
      });
      yield* launches.launch(input);
      const failed = yield* preparationSettled(input.threadId);
      const run = failed.runs[0]!;
      if (drift === "metadata") {
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("change-owner"),
          threadId: input.threadId,
          branch: "replacement",
        });
      } else if (drift === "git") actualBranch = "replacement";
      else if (drift === "repository")
        harness.checkouts.get(run.preparedWorktreeRoot!)!.repository = "/other-repository";
      else if (drift === "unavailable") harness.checkouts.clear();
      yield* launches.retryPreparation({
        commandId: CommandId.make("retry-branch-race"),
        threadId: input.threadId,
        runId: run.id,
      });
      yield* threads.streamStoredEventsFrom({ threadId: input.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.commandId === "retry-branch-race:release" ||
            stored.commandId === "retry-branch-race:fail",
        ),
        Stream.runHead,
      );
      const after = yield* threads.getThreadProjection(input.threadId);
      assert.equal(after.runs[0]?.status, "failed");
      assert.equal(after.thread.branch, drift === "metadata" ? "replacement" : "feature");
      assert.equal(after.thread.worktreePath, run.preparedWorktreeRoot);
      assert.lengthOf(harness.removeWorktree.mock.calls, 0);
      assert.lengthOf(harness.deleteLocalBranch.mock.calls, 0);
      assert.lengthOf(harness.runSetup.mock.calls, drift === "during setup" ? 2 : 1);
      const sql = yield* SqlClient.SqlClient;
      assert.isEmpty(
        yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${input.threadId} AND effect_type = 'provider-turn.start'`,
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["same", "different listed", "different top-level"] as const)(
  "resumes setup against a Windows checkout with %s filesystem identity",
  (identity) => {
    const recorded = "W:\\trees\\feature";
    const listed = "W:/Trees/Feature";
    const topLevel = "W:/TREES/Feature";
    let retrying = false;
    const harness = makeHarness({
      pathLayer: NodePath.layerWin32,
      createWorktree: () =>
        Effect.succeed({ worktree: { path: recorded, refName: "feature", headSha: "abc" } }),
      listWorktreePaths: () => Effect.succeed(["W:/repo", listed]),
      topLevel,
      realPath: (candidate) => {
        assert.include([recorded, listed, topLevel], candidate);
        if (
          (identity === "different listed" && candidate === listed) ||
          (identity === "different top-level" && candidate === topLevel)
        ) {
          return Effect.succeed("W:\\TREES\\Feature");
        }
        return Effect.succeed("W:\\Trees\\Feature");
      },
      runSetup: () =>
        retrying ? Effect.succeed({ status: "no-script" }) : Effect.die("setup failed"),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "win-identity",
        thread: "win-identity",
        message: "Inspect",
        workspace: { ...worktreeStrategy, branch: "feature" },
      });
      yield* launches.launch(input);
      const before = yield* preparationSettled(input.threadId);
      const run = before.runs[0]!;
      assert.equal(run.preparedWorktreeRoot, recorded);
      retrying = true;
      yield* launches.retryPreparation({
        commandId: CommandId.make("win-retry"),
        threadId: input.threadId,
        runId: run.id,
      });
      yield* threads.streamStoredEventsFrom({ threadId: input.threadId }).pipe(
        Stream.filter(
          ({ commandId }) => commandId === "win-retry:release" || commandId === "win-retry:fail",
        ),
        Stream.runHead,
      );
      const after = yield* threads.getThreadProjection(input.threadId);
      const matches = identity === "same";
      assert.equal(after.runs[0]?.status, matches ? "starting" : "failed");
      assert.equal(after.runs[0]?.lessonRootBinding?.root, matches ? recorded : undefined);
      assert.lengthOf(harness.runSetup.mock.calls, matches ? 2 : 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("recovers a recorded checkout after release fails", () => {
  const harness = makeHarness({
    dispatch: (command, dispatch) =>
      command.commandId === "recorded:release"
        ? Effect.die("release unavailable")
        : dispatch(command),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = launchInput({
      command: "recorded",
      thread: "recorded",
      message: "Inspect",
      workspace: worktreeStrategy,
    });
    yield* launches.launch(input);
    const failed = yield* preparationSettled(input.threadId);
    const run = failed.runs[0]!;
    assert.equal(run.status, "failed");
    assert.equal(run.preparedWorktreeRoot, "/repo-worktrees/feature");
    assert.isUndefined(run.lessonRootBinding);
    const recorded = yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("recorded:workspace"),
      threadId: input.threadId,
    });
    assert.isTrue(recorded.replayed);
    assert.includeMembers(
      recorded.storedEvents.map(({ event }) => event.type),
      ["thread.metadata-updated", "run.updated"],
    );
    yield* Effect.gen(function* () {
      const restarted = yield* ThreadLaunch.ThreadLaunchService;
      assert.notStrictEqual(restarted, launches);
      yield* restarted.retryPreparation({
        commandId: CommandId.make("recorded-retry"),
        threadId: input.threadId,
        runId: run.id,
      });
      yield* threads.streamStoredEventsFrom({ threadId: input.threadId }).pipe(
        Stream.filter((stored) => stored.commandId === "recorded-retry:release"),
        Stream.runHead,
      );
    }).pipe(Effect.provide(Layer.fresh(ThreadLaunch.layer)));
    yield* threads.dispatch({
      type: "prepared-run.release",
      commandId: CommandId.make("recorded-retry:release"),
      threadId: input.threadId,
      runId: run.id,
    });
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    assert.lengthOf(
      (yield* outbox.listByCommandId(CommandId.make("recorded-retry:release"))).filter(
        (effect) => effect.request.type === "provider-turn.start",
      ),
      1,
    );
    yield* ProjectionReplay.ProjectionReplay.use((replay) => replay.rebuild).pipe(
      Effect.provide(
        ProjectionReplay.layer.pipe(
          Layer.provide(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
        ),
      ),
    );
    const recovered = yield* threads.getThreadProjection(input.threadId);
    assert.deepEqual(recovered.runs[0]?.lessonRootBinding, {
      projectId,
      root: "/repo-worktrees/feature",
    });
    assert.equal(harness.createWorktree.mock.calls.length, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.live.each([
  "unregistered",
  "unregistered inherited",
  "malformed",
  "missing",
  "resume without baseline",
  "resume without identity",
  "resume with missing entries",
  "resume with altered preimage",
  "resume with altered mode",
  "resume with altered content digest",
  "resume with cleared ignored inventory",
  "resume with omitted ignored inventory",
  "resume with altered ignored truncation",
  "valid resume",
  "valid inherited",
  "resume with damaged receipt store after admission",
  "resume after source history pressure",
] as const)(
  "captures the original launch baseline and checks release of a reused worktree with %s receipt context",
  (reuseFailure) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const { execute, listWorktreePaths } = yield* GitVcsDriver.GitVcsDriver;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-launch-receipt-" });
      const root = path.join(tmp, "repo");
      const linked = path.join(tmp, "linked");
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({ cwd, args, operation: "ThreadLaunchTest.git" });
      yield* fs.makeDirectory(root);
      yield* git(root, "init");
      yield* git(
        root,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      );
      const revision = (yield* git(root, "rev-parse", "HEAD")).stdout.trim();
      yield* git(root, "worktree", "add", "-b", "feature", linked, revision);

      const owner = launchInput({
        command: "receipt:owner",
        thread: "receipt:owner",
        message: "Start",
      });
      const commandId = CommandId.make("receipt:delegate");
      const scratchpad = yield* teamScratchpadScope(owner.threadId);
      const taskId = yield* Deferred.make<NodeId>();
      const readBaseline = Effect.gen(function* () {
        const task = yield* Deferred.await(taskId);
        return (yield* readTeamDelegatedTaskContext(scratchpad, task))?.receiptGitBaseline;
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const baselineAtRelease = yield* Deferred.make<Effect.Success<typeof readBaseline>>();
      const releasedThreads = new Set<ThreadId>();
      const harness = makeHarness({
        workspaceRoot: root,
        executeReceiptGit: execute,
        listWorktreePaths,
        createWorktree: () =>
          Effect.succeed({ worktree: { path: linked, refName: "feature", headSha: revision } }),
        runSetup: () =>
          Effect.succeed({
            status: "started" as const,
            async: false,
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "generate setup file",
            terminalId: "setup",
            cwd: linked,
            completion: fs
              .writeFileString(path.join(linked, "setup.txt"), "setup\n")
              .pipe(Effect.orDie, Effect.as({ exitCode: 0, durationMs: 0 })),
          }),
        dispatch: (command, dispatch) => {
          if (command.type === "prepared-run.release") {
            releasedThreads.add(command.threadId);
          }
          return command.type === "prepared-run.release" && command.threadId !== owner.threadId
            ? readBaseline.pipe(
                Effect.orDie,
                Effect.flatMap((baseline) => Deferred.succeed(baselineAtRelease, baseline)),
                Effect.andThen(dispatch(command)),
              )
            : dispatch(command);
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.launch(owner);
        const parent = yield* threads.getThreadProjection(owner.threadId);
        const parentRun = parent.runs[0]!;
        const request = {
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId,
          parentThreadId: owner.threadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Edit the worktree",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "main", branch: "feature" },
        } as const;
        yield* threads.dispatch(request);
        const task = (yield* threads.getThreadProjection(owner.threadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const child = yield* threads.getThreadProjection(childThreadId);
        assert.equal(child.thread.lineage.parentThreadId, owner.threadId);
        assert.equal(child.thread.forkedFrom?.type, "node");
        const childRun = child.runs[0]!;
        yield* recordTeamDelegatedTaskContext(scratchpad, {
          taskId: task.id,
          childThreadId,
          baseSha: revision,
          receiptGitBaseline: { state: "pending" },
        });
        yield* Deferred.succeed(taskId, task.id);
        yield* launches.prepareRun({ commandId, threadId: childThreadId, runId: childRun.id });
        const released = yield* preparationSettled(childThreadId);
        assert.equal(released.runs[0]?.status, "starting");
        const baseline = yield* Deferred.await(baselineAtRelease);
        if (baseline?.state !== "captured") {
          return assert.fail(`Expected a captured release baseline, got ${baseline?.state}`);
        }
        assert.deepEqual(
          baseline.entries.map((entry) => entry.path),
          ["setup.txt"],
        );
        yield* fs.writeFileString(path.join(linked, "child.txt"), "implementation\n");
        const delta = yield* compareDelegatedTaskGitBaseline(execute, linked, baseline);
        assert.deepEqual(delta.files, ["child.txt"]);

        const reuseCommandId = CommandId.make("receipt:reused");
        yield* threads.dispatch({
          ...request,
          commandId: reuseCommandId,
          workspaceStrategy: { type: "existing_worktree", worktreePath: linked, branch: "feature" },
        });
        const reuseTask = (yield* threads.getThreadProjection(owner.threadId)).subagents.find(
          (entry) => entry.id !== task.id,
        )!;
        const reuseChild = reuseTask.childThreadId!;
        const reuseRun = (yield* threads.getThreadProjection(reuseChild)).runs[0]!;
        const identity = yield* resolveDelegatedTaskGitWorktree(execute, linked);
        const agedResume = reuseFailure === "resume after source history pressure";
        const resume =
          agedResume ||
          reuseFailure === "resume without baseline" ||
          reuseFailure === "resume without identity" ||
          reuseFailure === "resume with missing entries" ||
          reuseFailure === "resume with altered preimage" ||
          reuseFailure === "resume with altered mode" ||
          reuseFailure === "resume with altered content digest" ||
          reuseFailure === "resume with cleared ignored inventory" ||
          reuseFailure === "resume with omitted ignored inventory" ||
          reuseFailure === "resume with altered ignored truncation" ||
          reuseFailure === "resume with damaged receipt store after admission" ||
          reuseFailure === "valid resume";
        const { ignored: _, ...baselineWithoutIgnored } = baseline;
        const sourceBaseline =
          reuseFailure === "resume with cleared ignored inventory" ||
          reuseFailure === "resume with omitted ignored inventory"
            ? { ...baseline, ignored: ["preexisting-ignored.txt"] }
            : reuseFailure === "resume with altered ignored truncation"
              ? { ...baselineWithoutIgnored, ignoredTruncated: true }
              : baseline;
        const resumeBaseline =
          reuseFailure === "resume with missing entries"
            ? { ...baseline, entries: [] }
            : reuseFailure === "resume with altered preimage"
              ? {
                  ...baseline,
                  entries: baseline.entries.map((entry) => ({ ...entry, preimage: "wrong" })),
                }
              : reuseFailure === "resume with altered mode"
                ? {
                    ...baseline,
                    entries: baseline.entries.map((entry) => ({
                      ...entry,
                      mode: "120000" as const,
                    })),
                  }
                : reuseFailure === "resume with altered content digest"
                  ? {
                      ...baseline,
                      entries: baseline.entries.map((entry) => ({
                        ...entry,
                        contentDigest: "a".repeat(64),
                      })),
                    }
                  : reuseFailure === "resume with cleared ignored inventory" ||
                      reuseFailure === "resume with altered ignored truncation"
                    ? { ...baseline, ignored: [] }
                    : reuseFailure === "resume with omitted ignored inventory"
                      ? baselineWithoutIgnored
                      : baseline;
        const ancestorId = NodeId.make("node:resume-ancestor");
        if (agedResume) {
          yield* recordTeamDelegatedTaskContext(scratchpad, {
            taskId: ancestorId,
            childThreadId,
            baseSha: null,
          });
        }
        if (resume) {
          yield* recordTeamDelegatedTaskContext(scratchpad, {
            taskId: task.id,
            childThreadId,
            baseSha: revision,
            ...(agedResume ? { resumedFromTaskId: ancestorId } : {}),
            receiptGitBaseline: sourceBaseline,
            receiptWorktree: { ...identity, kind: "reused" },
          });
        }
        if (agedResume) {
          const terminalKey = "source:failed";
          yield* recordTeamCompletionReceipt(
            scratchpad,
            decodeCompletionReceiptSummary({
              id: "receipt:source",
              taskId: task.id,
              childThreadId,
              baseSha: revision,
              headSha: revision,
              root: linked,
              files: delta.files,
              additions: delta.additions,
              deletions: delta.deletions,
              status: "failed",
              checks: [],
              completedAt: "2026-11-23T00:00:00.000Z",
            }),
            { terminalKey, patch: delta.patch },
          );
          for (let index = 0; index < 200; index++) {
            yield* recordTeamDelegatedTaskContext(scratchpad, {
              taskId: NodeId.make(`node:newer-${index}`),
              childThreadId,
              baseSha: null,
              registrationState: "bound",
            });
          }
          assert.isDefined(yield* readTeamDelegatedTaskContext(scratchpad, task.id));
          yield* recordTeamDelegatedTaskContext(scratchpad, {
            taskId: reuseTask.id,
            childThreadId: reuseChild,
            baseSha: revision,
            resumedFromTaskId: task.id,
            registrationState: "intent",
          });
          assert.isTrue(yield* sealTeamWorktreeReceipt(scratchpad, task.id, terminalKey));
        }
        yield* recordTeamDelegatedTaskContext(scratchpad, {
          taskId: reuseTask.id,
          childThreadId: reuseChild,
          baseSha: revision,
          ...(resume ? { resumedFromTaskId: task.id, registrationState: "bound" as const } : {}),
          ...(reuseFailure === "resume without baseline"
            ? {}
            : {
                receiptGitBaseline: resume ? resumeBaseline : { state: "pending" },
              }),
          ...(reuseFailure === "resume without identity"
            ? {}
            : {
                receiptWorktree: {
                  ...identity,
                  kind:
                    reuseFailure === "unregistered inherited" || reuseFailure === "valid inherited"
                      ? "inherited"
                      : "reused",
                },
              }),
        });
        if (agedResume) {
          yield* recordTeamDelegatedTaskContext(scratchpad, {
            taskId: NodeId.make("node:intervening-settlement"),
            childThreadId,
            baseSha: null,
          });
        }
        assert.include(
          (yield* listWorktreePaths(root)).map((entry) => path.normalize(entry)),
          linked,
        );
        const history = path.join(scratchpad.dir, "delegated-tasks.json");
        const raw = yield* fs.readFileString(history);
        const malformed = raw.replace('"state": "pending"', '"state": "invalid"');
        if (reuseFailure === "resume with damaged receipt store after admission") {
          yield* fs.writeFileString(scratchpad.receiptsPath, '{"receipts":[');
        } else if (reuseFailure === "malformed") {
          assert.notEqual(malformed, raw);
          yield* fs.writeFileString(history, malformed);
        } else if (reuseFailure === "missing") {
          yield* fs.writeFileString(history, '{"tasks":[]}');
        } else if (reuseFailure === "unregistered" || reuseFailure === "unregistered inherited") {
          yield* fs.writeFileString(
            path.join(identity.gitDir, "gitdir"),
            path.join(tmp, "unregistered", ".git") + "\n",
          );
          assert.notInclude(
            (yield* listWorktreePaths(root)).map((entry) => path.normalize(entry)),
            linked,
          );
          assert.deepEqual(yield* resolveDelegatedTaskGitWorktree(execute, linked), identity);
        }
        yield* launches.prepareRun({
          commandId: reuseCommandId,
          threadId: reuseChild,
          runId: reuseRun.id,
        });
        const prepared = yield* preparationSettled(reuseChild);
        const expectedStarting =
          reuseFailure === "valid resume" || reuseFailure === "valid inherited" || agedResume;
        assert.equal(prepared.runs[0]?.status, expectedStarting ? "starting" : "failed");
        assert.equal(releasedThreads.has(reuseChild), expectedStarting);
        if (agedResume) {
          assert.isDefined(yield* readTeamDelegatedTaskContext(scratchpad, ancestorId));
        }
        if (reuseFailure === "malformed") {
          const mutation = yield* Effect.result(
            recordTeamDelegatedTaskContext(scratchpad, {
              taskId: task.id,
              childThreadId,
              baseSha: revision,
              registrationState: "intent",
            }),
          );
          assert.equal(mutation._tag, "Failure");
          const removal = yield* Effect.result(
            removeUncommittedTeamDelegatedTaskIntent(scratchpad, {
              taskId: NodeId.make("node:unrelated"),
              commandId: "unrelated",
            }),
          );
          assert.equal(removal._tag, "Failure");
          assert.equal(yield* fs.readFileString(history), malformed);
        }
      }).pipe(
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(ServerConfig.ServerConfig, config),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-launch-receipt-" }),
          ),
          Layer.provide(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.live(
  "checks project registration across additionalWorkspaceRoots before releasing an inherited worktree",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const { execute, listWorktreePaths } = yield* GitVcsDriver.GitVcsDriver;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-launch-inherited-additional-" });
      const primary = path.join(tmp, "primary");
      const secondary = path.join(tmp, "secondary");
      const linked = path.join(tmp, "secondary-linked");
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({ cwd, args, operation: "ThreadLaunchTest.git" });
      for (const repo of [primary, secondary]) {
        yield* fs.makeDirectory(repo);
        yield* git(repo, "init");
        yield* git(
          repo,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "Initial",
        );
      }
      const revision = (yield* git(secondary, "rev-parse", "HEAD")).stdout.trim();
      yield* git(secondary, "worktree", "add", "-b", "feature", linked, revision);
      const identity = yield* resolveDelegatedTaskGitWorktree(execute, linked);

      const owner = launchInput({
        command: "receipt:additional:owner",
        thread: "receipt:additional:owner",
        message: "Start",
      });
      const scratchpad = yield* teamScratchpadScope(owner.threadId);
      const releasedThreads = new Set<ThreadId>();
      const harness = makeHarness({
        workspaceRoot: primary,
        serverSettings: {
          projectSettingsFolded: true,
          projectSettingsOverrides: {
            [projectId]: { additionalWorkspaceRoots: [secondary] },
          },
        },
        executeReceiptGit: execute,
        listWorktreePaths,
        dispatch: (command, dispatch) => {
          if (command.type === "prepared-run.release") {
            releasedThreads.add(command.threadId);
          }
          return dispatch(command);
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.launch(owner);
        const parent = yield* threads.getThreadProjection(owner.threadId);
        const parentRun = parent.runs[0]!;
        const prepareInherited = (commandKey: string) =>
          Effect.gen(function* () {
            const commandId = CommandId.make(commandKey);
            yield* threads.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: owner.threadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              task: "Inherit additional workspace root worktree",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: {
                type: "existing_worktree",
                worktreePath: linked,
                branch: "feature",
              },
            });
            const task = (yield* threads.getThreadProjection(owner.threadId)).subagents.at(-1)!;
            const childThreadId = task.childThreadId!;
            const childRun = (yield* threads.getThreadProjection(childThreadId)).runs[0]!;
            yield* recordTeamDelegatedTaskContext(scratchpad, {
              taskId: task.id,
              childThreadId,
              baseSha: revision,
              receiptGitBaseline: { state: "pending" },
              receiptWorktree: { ...identity, kind: "inherited" },
            });
            yield* launches.prepareRun({ commandId, threadId: childThreadId, runId: childRun.id });
            const settled = yield* preparationSettled(childThreadId);
            return { childThreadId, settled };
          });

        const registeredRun = yield* prepareInherited("receipt:additional:registered");
        assert.equal(registeredRun.settled.runs[0]?.status, "starting");
        assert.isTrue(releasedThreads.has(registeredRun.childThreadId));

        yield* fs.writeFileString(
          path.join(identity.gitDir, "gitdir"),
          path.join(tmp, "unregistered", ".git") + "\n",
        );
        assert.notInclude(
          (yield* listWorktreePaths(secondary)).map((entry) => path.normalize(entry)),
          linked,
        );
        assert.deepEqual(yield* resolveDelegatedTaskGitWorktree(execute, linked), identity);

        const unregisteredRun = yield* prepareInherited("receipt:additional:unregistered");
        assert.equal(unregisteredRun.settled.runs[0]?.status, "failed");
        assert.isFalse(releasedThreads.has(unregisteredRun.childThreadId));
      }).pipe(
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(ServerConfig.ServerConfig, config),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-launch-inherited-additional-" }),
          ),
          Layer.provide(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.live(
  "rejects a listed worktree path whose directory identity differs from the captured root",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const { execute, listWorktreePaths } = yield* GitVcsDriver.GitVcsDriver;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-launch-listed-identity-" });
      const primary = path.join(tmp, "primary");
      const linked = path.join(tmp, "linked");
      const backup = path.join(tmp, "backup");
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({ cwd, args, operation: "ThreadLaunchTest.git" });
      yield* fs.makeDirectory(primary);
      yield* git(primary, "init");
      yield* git(
        primary,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      );
      const revision = (yield* git(primary, "rev-parse", "HEAD")).stdout.trim();
      yield* git(primary, "worktree", "add", "-b", "feature", linked, revision);
      const identity = yield* resolveDelegatedTaskGitWorktree(execute, linked);

      let swapped = false;
      let failedMessage: string | undefined;
      const owner = launchInput({
        command: "receipt:identity:owner",
        thread: "receipt:identity:owner",
        message: "Start",
      });
      const scratchpad = yield* teamScratchpadScope(owner.threadId);
      const releasedThreads = new Set<ThreadId>();
      const harness = makeHarness({
        workspaceRoot: primary,
        executeReceiptGit: (input) =>
          swapped
            ? Effect.gen(function* () {
                swapped = false;
                yield* fs.remove(linked, { recursive: true });
                yield* fs.rename(backup, linked);
              }).pipe(Effect.orDie, Effect.andThen(execute(input)))
            : execute(input),
        listWorktreePaths: (cwd) =>
          !swapped
            ? Effect.gen(function* () {
                swapped = true;
                yield* fs.rename(linked, backup);
                yield* fs.makeDirectory(linked);
                return [primary, linked];
              }).pipe(Effect.orDie)
            : listWorktreePaths(cwd),
        dispatch: (command, dispatch) => {
          if (command.type === "prepared-run.release") {
            releasedThreads.add(command.threadId);
          } else if (command.type === "prepared-run.fail") {
            failedMessage = command.failure.message;
          }
          return dispatch(command);
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.launch(owner);
        const parent = yield* threads.getThreadProjection(owner.threadId);
        const parentRun = parent.runs[0]!;
        const commandId = CommandId.make("receipt:identity:check");
        yield* threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId,
          parentThreadId: owner.threadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Verify listed worktree directory identity",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: {
            type: "existing_worktree",
            worktreePath: linked,
            branch: "feature",
          },
        });
        const task = (yield* threads.getThreadProjection(owner.threadId)).subagents.at(-1)!;
        const childThreadId = task.childThreadId!;
        const childRun = (yield* threads.getThreadProjection(childThreadId)).runs[0]!;
        yield* recordTeamDelegatedTaskContext(scratchpad, {
          taskId: task.id,
          childThreadId,
          baseSha: revision,
          receiptGitBaseline: { state: "pending" },
          receiptWorktree: { ...identity, kind: "inherited" },
        });
        yield* launches.prepareRun({ commandId, threadId: childThreadId, runId: childRun.id });
        const settled = yield* preparationSettled(childThreadId);
        assert.equal(settled.runs[0]?.status, "failed");
        assert.isFalse(releasedThreads.has(childThreadId));
        assert.include(failedMessage ?? "", "no longer registered to the project");
      }).pipe(
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(ServerConfig.ServerConfig, config),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-launch-listed-identity-" }),
          ),
          Layer.provide(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.live(
  "marks a pending inherited receipt baseline as aborted_before_release when preparation fails before release",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const { execute, listWorktreePaths } = yield* GitVcsDriver.GitVcsDriver;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-launch-abort-pre-release-" });
      const primary = path.join(tmp, "primary");
      const linked = path.join(tmp, "linked");
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({ cwd, args, operation: "ThreadLaunchTest.git" });
      yield* fs.makeDirectory(primary);
      yield* git(primary, "init");
      yield* git(
        primary,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      );
      const revision = (yield* git(primary, "rev-parse", "HEAD")).stdout.trim();
      yield* git(primary, "worktree", "add", "-b", "feature", linked, revision);
      const identity = yield* resolveDelegatedTaskGitWorktree(execute, linked);

      const owner = launchInput({
        command: "receipt:abort:owner",
        thread: "receipt:abort:owner",
        message: "Start",
      });
      const scratchpad = yield* teamScratchpadScope(owner.threadId);
      const releasedThreads = new Set<ThreadId>();
      const harness = makeHarness({
        workspaceRoot: primary,
        executeReceiptGit: (input) =>
          input.args.includes("ls-files")
            ? Effect.succeed({
                exitCode: 128,
                stdout: "",
                stderr: "fatal: simulated pre-release baseline failure",
              } as never)
            : execute(input),
        listWorktreePaths,
        dispatch: (command, dispatch) => {
          if (command.type === "prepared-run.release") {
            releasedThreads.add(command.threadId);
          }
          return dispatch(command);
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.launch(owner);
        const parent = yield* threads.getThreadProjection(owner.threadId);
        const parentRun = parent.runs[0]!;

        const firstCommandId = CommandId.make("receipt:abort:first");
        yield* threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: firstCommandId,
          parentThreadId: owner.threadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Inherited task that fails before release",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "existing_worktree", worktreePath: linked, branch: "feature" },
        });
        const firstTask = (yield* threads.getThreadProjection(owner.threadId)).subagents.at(-1)!;
        const firstChildId = firstTask.childThreadId!;
        const firstRun = (yield* threads.getThreadProjection(firstChildId)).runs[0]!;
        yield* recordTeamDelegatedTaskContext(scratchpad, {
          taskId: firstTask.id,
          childThreadId: firstChildId,
          baseSha: revision,
          receiptGitBaseline: { state: "pending" },
          receiptWorktree: { ...identity, kind: "inherited" },
        });
        yield* launches.prepareRun({
          commandId: firstCommandId,
          threadId: firstChildId,
          runId: firstRun.id,
        });
        const settled = yield* preparationSettled(firstChildId);
        assert.equal(settled.runs[0]?.status, "failed");
        assert.isFalse(releasedThreads.has(firstChildId));
        assert.deepEqual(
          (yield* readTeamDelegatedTaskContext(scratchpad, firstTask.id))?.receiptGitBaseline,
          { state: "aborted_before_release" },
        );

        const directAbortedCommandId = CommandId.make("receipt:abort:direct");
        yield* threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: directAbortedCommandId,
          parentThreadId: owner.threadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Reject already aborted baseline",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "existing_worktree", worktreePath: linked, branch: "feature" },
        });
        const directTask = (yield* threads.getThreadProjection(owner.threadId)).subagents.at(-1)!;
        const directChildId = directTask.childThreadId!;
        const directRun = (yield* threads.getThreadProjection(directChildId)).runs[0]!;
        yield* recordTeamDelegatedTaskContext(scratchpad, {
          taskId: directTask.id,
          childThreadId: directChildId,
          baseSha: revision,
          receiptGitBaseline: { state: "aborted_before_release" },
          receiptWorktree: { ...identity, kind: "inherited" },
        });
        yield* launches.prepareRun({
          commandId: directAbortedCommandId,
          threadId: directChildId,
          runId: directRun.id,
        });
        const directSettled = yield* preparationSettled(directChildId);
        assert.equal(directSettled.runs[0]?.status, "failed");
        assert.isFalse(releasedThreads.has(directChildId));

        const resumeAbortedCommandId = CommandId.make("receipt:abort:resume");
        yield* threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: resumeAbortedCommandId,
          parentThreadId: owner.threadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Reject resuming aborted source task",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "existing_worktree", worktreePath: linked, branch: "feature" },
        });
        const resumeTask = (yield* threads.getThreadProjection(owner.threadId)).subagents.at(-1)!;
        const resumeChildId = resumeTask.childThreadId!;
        const resumeRun = (yield* threads.getThreadProjection(resumeChildId)).runs[0]!;
        yield* recordTeamDelegatedTaskContext(scratchpad, {
          taskId: resumeTask.id,
          childThreadId: resumeChildId,
          baseSha: revision,
          resumedFromTaskId: firstTask.id,
          receiptGitBaseline: { state: "pending" },
          receiptWorktree: { ...identity, kind: "inherited" },
        });
        yield* launches.prepareRun({
          commandId: resumeAbortedCommandId,
          threadId: resumeChildId,
          runId: resumeRun.id,
        });
        const resumeSettled = yield* preparationSettled(resumeChildId);
        assert.equal(resumeSettled.runs[0]?.status, "failed");
        assert.isFalse(releasedThreads.has(resumeChildId));
      }).pipe(
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(ServerConfig.ServerConfig, config),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-launch-abort-pre-release-" }),
          ),
          Layer.provide(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.live(
  "releases a read_only inherited worktree after verifying registration without capturing a git baseline",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const { execute, listWorktreePaths } = yield* GitVcsDriver.GitVcsDriver;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-launch-read-only-ro-" });
      const primary = path.join(tmp, "primary");
      const linked = path.join(tmp, "linked");
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({ cwd, args, operation: "ThreadLaunchTest.git" });
      yield* fs.makeDirectory(primary);
      yield* git(primary, "init");
      yield* git(
        primary,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      );
      const revision = (yield* git(primary, "rev-parse", "HEAD")).stdout.trim();
      yield* git(primary, "worktree", "add", "-b", "feature", linked, revision);
      const identity = yield* resolveDelegatedTaskGitWorktree(execute, linked);

      let baselineCaptureCalled = false;
      let failedMessage: string | undefined;
      const owner = launchInput({
        command: "receipt:readonly:owner",
        thread: "receipt:readonly:owner",
        message: "Start",
      });
      const scratchpad = yield* teamScratchpadScope(owner.threadId);
      const releasedThreads = new Set<ThreadId>();
      const harness = makeHarness({
        workspaceRoot: primary,
        executeReceiptGit: (input) => {
          if (input.args.includes("ls-files")) {
            baselineCaptureCalled = true;
          }
          return execute(input);
        },
        listWorktreePaths,
        dispatch: (command, dispatch) => {
          if (command.type === "prepared-run.release") {
            releasedThreads.add(command.threadId);
          } else if (command.type === "prepared-run.fail") {
            failedMessage = command.failure.message;
          }
          return dispatch(command);
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.launch(owner);
        const parent = yield* threads.getThreadProjection(owner.threadId);
        const parentRun = parent.runs[0]!;

        const runReadOnly = (commandKey: string) =>
          Effect.gen(function* () {
            const commandId = CommandId.make(commandKey);
            yield* threads.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: owner.threadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              task: "Read-only inherited review",
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              workspaceStrategy: {
                type: "existing_worktree",
                worktreePath: linked,
                branch: "feature",
              },
            });
            const task = (yield* threads.getThreadProjection(owner.threadId)).subagents.at(-1)!;
            const childThreadId = task.childThreadId!;
            const childRun = (yield* threads.getThreadProjection(childThreadId)).runs[0]!;
            yield* recordTeamDelegatedTaskContext(scratchpad, {
              taskId: task.id,
              childThreadId,
              baseSha: revision,
              receiptGitBaseline: { state: "read_only" },
              receiptWorktree: { ...identity, kind: "inherited" },
            });
            yield* launches.prepareRun({ commandId, threadId: childThreadId, runId: childRun.id });
            const settled = yield* preparationSettled(childThreadId);
            return { task, childThreadId, settled };
          });

        const released = yield* runReadOnly("receipt:readonly:ok");
        assert.equal(released.settled.runs[0]?.status, "starting");
        assert.isTrue(releasedThreads.has(released.childThreadId));
        assert.isFalse(baselineCaptureCalled);
        assert.deepEqual(
          (yield* readTeamDelegatedTaskContext(scratchpad, released.task.id))?.receiptGitBaseline,
          { state: "read_only" },
        );

        yield* fs.writeFileString(
          path.join(identity.gitDir, "gitdir"),
          path.join(tmp, "unregistered", ".git") + "\n",
        );
        const unregistered = yield* runReadOnly("receipt:readonly:unregistered");
        assert.equal(unregistered.settled.runs[0]?.status, "failed");
        assert.isFalse(releasedThreads.has(unregistered.childThreadId));
        assert.include(failedMessage ?? "", "no longer registered to the project");
      }).pipe(
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(ServerConfig.ServerConfig, config),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-launch-read-only-ro-" }),
          ),
          Layer.provide(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("rejects a draft claim whose trusted project differs from the thread", () => {
  const harness = makeHarness({
    dispatch: (command, dispatch) =>
      command.type !== "thread.metadata.update" || !command.expectedEmpty
        ? dispatch(command)
        : Effect.gen(function* () {
            const draft = yield* Orchestrator.DraftLaunchMessageContext;
            assert.isDefined(draft);
            return yield* dispatch(command).pipe(
              Effect.provideService(Orchestrator.DraftLaunchMessageContext, {
                ...draft!,
                projectId: otherProjectId,
              }),
            );
          }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const draft = yield* launches.launch(launchInput({ command: "draft", thread: "wrong-owner" }));
    const failed = yield* launches
      .launch({
        ...launchInput({ command: "claim", thread: "wrong-owner", message: "Inspect" }),
        reuseExistingThread: true,
      })
      .pipe(Effect.flip);
    assert.equal(failed._tag, "ThreadLaunchError");
    const projection = yield* threads.getThreadProjection(draft.threadId);
    assert.isEmpty(projection.runs);
    assert.isEmpty(projection.messages);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  "branch drift",
  "significant whitespace",
  "Git read failure",
  "matching checkout",
] as const)("checks the live checkout at serialized release with %s", (scenario) => {
  let releasing = false;
  let releaseReads = 0;
  const harness = makeHarness({
    readBranch: (cwd) => {
      if (!releasing) return Effect.succeed("feature");
      releaseReads++;
      if (scenario === "Git read failure") {
        return Effect.fail(
          new GitCommandError({
            operation: "currentBranch",
            command: "git",
            cwd,
            detail: "offline",
          }),
        );
      }
      if (scenario === "significant whitespace") return Effect.succeed("feature\u00a0");
      return Effect.succeed(scenario === "branch drift" ? "replacement" : "feature");
    },
    dispatch: (command, dispatch) => {
      if (command.type !== "prepared-run.release") return dispatch(command);
      releasing = true;
      return dispatch(command);
    },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const input = launchInput({
      command: "serialized",
      thread: "serialized",
      message: "Inspect",
      workspace: { ...worktreeStrategy, branch: "feature" },
    });
    yield* launches.launch(input);
    const settled = yield* preparationSettled(input.threadId);
    const run = settled.runs[0]!;
    const matches = scenario === "matching checkout";
    assert.equal(run.status, matches ? "starting" : "failed");
    if (matches) {
      assert.equal(run.lessonRootBinding?.root, "/repo-worktrees/feature");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const receipt = yield* threads
        .dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make("serialized:release"),
          threadId: input.threadId,
          runId: run.id,
        })
        .pipe(
          Effect.provideService(Orchestrator.VerifiedReleaseCheckout, {
            projectId,
            runId: run.id,
            root: run.preparedWorktreeRoot!,
            repository: run.preparedWorktreeRepository!,
            branch: run.preparedWorktreeBranch!,
            verify: () => Effect.die("Receipt replay repeated Git verification"),
          }),
        );
      assert.isTrue(receipt.replayed);
    } else {
      assert.isUndefined(run.lessonRootBinding);
      assert.isEmpty(harness.removeWorktree.mock.calls);
      assert.isEmpty(harness.deleteLocalBranch.mock.calls);
    }
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effects = yield* outbox.listByCommandId(CommandId.make("serialized:release"));
    assert.lengthOf(
      effects.filter(({ request }) => request.type === "provider-turn.start"),
      matches ? 1 : 0,
    );
    assert.equal(releaseReads, 1);
    assert.isTrue(harness.createWorktree.mock.calls[0]?.[1]?.retainOnUnclaimedFailure);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rejects release after the recorded destination changes", () => {
  const harness = makeHarness({
    dispatch: (command, dispatch) =>
      command.type !== "prepared-run.release"
        ? dispatch(command)
        : dispatch({
            type: "thread.metadata.update",
            threadId: command.threadId,
            commandId: CommandId.make("changed-path"),
            worktreePath: "/other-checkout",
          }).pipe(Effect.andThen(dispatch(command))),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const input = launchInput({
      command: "moved",
      thread: "moved",
      message: "Inspect",
      workspace: worktreeStrategy,
    });
    yield* launches.launch(input);
    const failed = yield* preparationSettled(input.threadId);
    const run = failed.runs[0]!;
    assert.equal(run.status, "failed");
    assert.equal(run.preparedWorktreeRoot, "/repo-worktrees/feature");
    assert.isUndefined(run.lessonRootBinding);
    const setups = harness.runSetup.mock.calls.length;
    yield* launches.retryPreparation({
      threadId: input.threadId,
      runId: run.id,
      commandId: CommandId.make("retry-moved"),
    });
    const threads = yield* ThreadManagement.ThreadManagementService;
    const retried = yield* threads.getThreadProjection(input.threadId);
    assert.equal(retried.runs[0]?.status, "failed");
    assert.equal(harness.runSetup.mock.calls.length, setups);
    assert.equal(harness.createWorktree.mock.calls.length, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["project", "run", "path", "branch"] as const)(
  "rejects checkout recording with a mismatched %s",
  (mismatch) => {
    const harness = makeHarness({
      dispatch: (command, dispatch) => {
        if (command.commandId !== "mismatch:workspace") return dispatch(command);
        return Effect.gen(function* () {
          yield* dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("competing-checkout"),
            threadId: ThreadId.make("mismatch"),
            worktreePath: "/other-checkout",
            branch: "other",
          }).pipe(Effect.provideService(Orchestrator.PreparedWorktreeContext, undefined));
          const binding = yield* Orchestrator.PreparedWorktreeContext;
          assert.isDefined(binding);
          return yield* dispatch(command).pipe(
            Effect.provideService(Orchestrator.PreparedWorktreeContext, {
              repository: binding!.repository,
              projectId: mismatch === "project" ? otherProjectId : binding!.projectId,
              runId: mismatch === "run" ? RunId.make("other-run") : binding!.runId,
              root: mismatch === "path" ? "/other-path" : binding!.root,
              branch: mismatch === "branch" ? "another-branch" : binding!.branch,
            }),
          );
        });
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({
        command: "mismatch",
        thread: "mismatch",
        message: "Inspect",
        workspace: worktreeStrategy,
      });
      yield* launches.launch(input);
      const failed = yield* preparationSettled(input.threadId);
      assert.equal(failed.runs[0]?.status, "failed");
      assert.isUndefined(failed.runs[0]?.preparedWorktreeRoot);
      assert.equal(failed.thread.worktreePath, "/other-checkout");
      assert.equal(failed.thread.branch, "other");
      assert.isEmpty(harness.removeWorktree.mock.calls);
      assert.isEmpty(harness.deleteLocalBranch.mock.calls);
      assert.isEmpty(harness.runSetup.mock.calls);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("reopens a checkout provisioned under a secondary repository", () => {
  const harness = makeHarness({
    pathLayer: NodePath.layerPosix,
    serverSettings: {
      projectSettingsFolded: true,
      projectSettingsOverrides: { [projectId]: { additionalWorkspaceRoots: ["/secondary"] } },
    },
    listWorktreePaths: (root) =>
      Effect.succeed(
        ["/secondary", "/secondary-wt"].includes(root) ? ["/secondary", "/secondary-wt"] : [],
      ),
    createWorktree: (input) =>
      Effect.succeed({
        worktree: { path: "/secondary-wt", refName: input.newRefName ?? input.refName },
      }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const created = yield* launches.launch(
      launchInput({
        command: "secondary-create",
        thread: "secondary-create",
        message: "Inspect",
        workspace: { ...worktreeStrategy, root: "/secondary" },
      }),
    );
    const settled = yield* preparationSettled(created.threadId);
    assert.equal(harness.createWorktree.mock.calls[0]?.[0].cwd, "/secondary");
    assert.deepEqual(settled.runs[0]?.lessonRootBinding, { projectId, root: "/secondary-wt" });
    const reopened = yield* launches.launch(
      launchInput({
        command: "secondary-reopen",
        thread: "secondary-reopen",
        message: "Inspect",
        workspace: { type: "existing_worktree", worktreePath: "/secondary-wt" },
      }),
    );
    assert.deepEqual(reopened.projection.runs[0]?.lessonRootBinding, {
      projectId,
      root: "/secondary-wt",
    });
    const foreign = yield* launches
      .launch({
        ...launchInput({
          command: "foreign-reopen",
          thread: "foreign-reopen",
          workspace: { type: "existing_worktree", worktreePath: "/secondary-wt" },
        }),
        projectId: otherProjectId,
      })
      .pipe(Effect.flip);
    assert.equal(foreign._tag, "ThreadLaunchError");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("persists the literal registered lesson root on the initial run", () => {
  const harness = makeHarness({ workspaceRoot: "/repo ", pathLayer: NodePath.layerPosix });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({ command: "literal-launch", thread: "literal-launch", message: "Read lessons" }),
    );
    const explicit = yield* launches.launch(
      launchInput({
        command: "explicit-binding",
        thread: "explicit-binding",
        message: "Read explicit lessons",
        workspace: { type: "root", root: "/repo ///" },
      }),
    );
    assert.deepEqual(explicit.projection.runs[0]?.lessonRootBinding, { projectId, root: "/repo " });
    const projection = yield* preparationSettled(launched.threadId);
    assert.deepEqual(launched.projection.runs[0]?.lessonRootBinding, { projectId, root: "/repo " });
    assert.deepEqual(projection.runs[0]?.lessonRootBinding, { projectId, root: "/repo " });
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "binds the listed literal checkout on reuse and retains it across a changed retry",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const thread = "reuse-lesson-binding";
      const draft = yield* launches.launch(launchInput({ command: "draft-binding", thread }));
      assert.isEmpty(draft.projection.runs);
      const input = {
        ...launchInput({
          command: "bind-reused",
          thread,
          message: "Inspect",
          workspace: { type: "existing_worktree", worktreePath: "/repo-worktrees/existing " },
        }),
        reuseExistingThread: true,
      };
      yield* launches.launch(input);
      const settled = yield* preparationSettled(input.threadId);
      assert.equal(settled.thread.worktreePath, "/repo-worktrees/existing ");
      yield* launches.launch({ ...input, workspaceStrategy: { type: "root", root: "/repo" } });
      const records = yield* threads.getProjectThreadRecords(
        { projectId, threadId: input.threadId },
        ["runs"],
      );
      assert.deepEqual(
        records.runs.map((run) => run.lessonRootBinding),
        [{ projectId, root: "/repo-worktrees/existing " }],
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  { type: "root", root: "w:\\PROJECT" },
  { type: "existing_worktree", worktreePath: "w:\\LISTED" },
] as const)("retains the selected Windows $type spelling across retry", (workspace) => {
  const harness = makeHarness({ workspaceRoot: "W:/Project", pathLayer: NodePath.layerWin32 });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = launchInput({
      command: "windows-binding",
      thread: "win",
      message: "Inspect",
      workspace,
    });
    yield* launches.launch(input);
    yield* preparationSettled(input.threadId);
    yield* launches.launch({ ...input, workspaceStrategy: { type: "root" } });
    const records = yield* threads.getProjectThreadRecords(
      { projectId, threadId: input.threadId },
      ["runs"],
    );
    assert.deepEqual(
      records.runs.map((run) => run.lessonRootBinding),
      [{ projectId, root: workspace.type === "root" ? "W:/Project" : "W:/Listed" }],
    );
  }).pipe(Effect.provide(harness.layer), Effect.provideService(HostProcess.Platform, "win32"));
});

it.effect("rejects a distinct unconfigured literal root before branch lookup", () => {
  const currentBranch = vi.fn(() => Effect.succeed(null));
  const harness = makeHarness({ workspaceRoot: "/repo", git: { currentBranch } });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const error = yield* launches
      .launch(
        launchInput({
          command: "literal-sibling",
          thread: "literal-sibling",
          message: "Inspect",
          workspace: { type: "root", root: "/repo " },
        }),
      )
      .pipe(Effect.flip);
    assert.equal(error._tag, "ThreadLaunchError");
    assert.isEmpty(currentBranch.mock.calls);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("untrusted deferred commands and mismatched server projects leave runs unbound", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    for (const wrongProject of [false, true]) {
      const id = `unproven-${wrongProject}`;
      const { threadId } = yield* launches.launch(launchInput({ command: id, thread: id }));
      const command = {
        type: "message.dispatch" as const,
        commandId: CommandId.make(`${id}:dispatch`),
        threadId,
        messageId: MessageId.make(`${id}:message`),
        text: "Inspect",
        attachments: [],
        createdBy: "user" as const,
        creationSource: "web" as const,
        dispatchMode: {
          type: "defer_start" as const,
          workspaceStrategy: worktreeStrategy,
        },
        worktreeBindingProjectId: projectId,
        lessonRootBinding: { projectId, root: "/untrusted" },
      };
      yield* threads
        .dispatch(command)
        .pipe(
          Effect.provideService(
            ThreadLaunch.LessonRootBindingContext,
            wrongProject ? { projectId: otherProjectId, root: "/repo" } : undefined,
          ),
        );
      const records = yield* threads.getProjectThreadRecords({ projectId, threadId }, ["runs"]);
      assert.lengthOf(records.runs, 1);
      assert.isUndefined(records.runs[0]?.worktreeBindingProjectId);
      assert.isUndefined(records.runs[0]?.lessonRootBinding);
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`${id}:legacy-checkout`),
        threadId,
        worktreePath: "/legacy-checkout",
        branch: "legacy",
      });
      yield* launches.prepareRun({
        threadId,
        runId: records.runs[0]!.id,
        commandId: CommandId.make(`${id}:prepare`),
      });
      const settled = yield* preparationSettled(threadId);
      assert.isUndefined(settled.runs[0]?.lessonRootBinding);
      assert.isUndefined(settled.runs[0]?.preparedWorktreeRoot);
      assert.equal(settled.thread.worktreePath, "/legacy-checkout");
      assert.isEmpty(harness.createWorktree.mock.calls);
    }
  }).pipe(Effect.provide(harness.layer));
});

it.effect("records the checkout's branch on a root launch that names none", () => {
  const harness = makeHarness({
    readBranch: () => Effect.succeed("fix/checkout-total"),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:launch:root-branch", thread: "thread:launch:root-branch" }),
    );
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { thread } = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(thread.branch, "fix/checkout-total");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("launches a worktree request for Scratch at the root, in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy });
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:scratch-worktree",
        thread: "thread:launch:scratch-worktree",
        message: "Tidy my notes",
        workspace: worktreeStrategy,
      }),
    );
    const scratch = yield* preparationSettled(launched.threadId);
    assert.equal(scratch.thread.worktreePath, "/scratch/folder-1");
    // Released past preparation; provider execution is disabled here.
    assert.equal(scratch.runs[0]?.status, "starting");
    assert.deepEqual(scratch.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);

    // A Git project still gets the worktree it asked for.
    const other = yield* launches.launch({
      ...launchInput({
        command: "command:launch:git-worktree",
        thread: "thread:launch:git-worktree",
        message: "Build the feature",
        workspace: worktreeStrategy,
      }),
      projectId: otherProjectId,
    });
    const git = yield* preparationSettled(other.threadId);
    assert.equal(git.runs[0]?.status, "starting");
    assert.equal(git.runs[0]?.workspacePreparation?.type, "worktree");
    assert.deepEqual(git.runs[0]?.lessonRootBinding, {
      projectId: git.thread.projectId,
      root: "/other-repo-worktrees/feature",
    });
    assert.equal(git.thread.worktreePath, "/other-repo-worktrees/feature");
    assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.cwd, "/other-repo");
    assert.deepEqual(harness.claimed, [launched.threadId]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([true, false])(
  "stores a non-Git scheduled task at the root and keeps worktrees elsewhere (Scratch: %s)",
  (scratch) => {
    const harness = scratchHarness({ scratch });
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const plain = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:plain-upsert", projectId),
      );
      assert.deepEqual(plain.task.workspaceStrategy, { type: "root" });
      const git = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:git-upsert", otherProjectId),
      );
      assert.deepEqual(git.task.workspaceStrategy, worktreeStrategy);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("runs a Scratch scheduled task saved with a worktree in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sql = yield* SqlClient.SqlClient;
    const { task } = yield* tasks.upsert(
      scheduledTaskInput("scheduled-task:scratch-stored", projectId),
    );
    // Tasks saved before Scratch was coerced still hold a worktree strategy.
    yield* sql`
      UPDATE scheduled_tasks
      SET workspace_strategy_json = ${JSON.stringify(worktreeStrategy)}
      WHERE task_id = ${task.id}
    `;
    const ran = yield* tasks.runNow({ id: task.id });
    assert.equal(ran.task.lastRunStatus, "succeeded");
    const [thread] = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.isDefined(thread);
    const projection = yield* preparationSettled(thread!.id);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.equal(projection.thread.worktreePath, "/scratch/folder-1");
    assert.deepEqual(projection.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["stable", "upstream/release"])(
  "launches from %s with the fetched commit and remote PR base",
  (baseRef) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-remote-base-" });
      const cwd = path.join(directory, "repo");
      const remote = path.join(directory, "remote.git");
      const worktreePath = path.join(directory, "worktree");
      yield* fs.makeDirectory(cwd);
      const command = (at: string, args: string[]) =>
        git.execute({ operation: "launch-test", cwd: at, args });
      yield* command(cwd, ["init", "-b", "stable"]);
      yield* command(cwd, ["config", "user.name", "Test"]);
      yield* command(cwd, ["config", "user.email", "test@example.test"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      const localHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "upstream", remote]);
      yield* command(cwd, ["push", "-u", "upstream", "stable:release"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "remote advance"]);
      yield* command(cwd, ["push", "upstream", "stable:release"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["reset", "--hard", localHead]);
      yield* command(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);

      const setupStarted = yield* Deferred.make<void>();
      const harness = makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          hasRefNamed: () => Effect.succeed(false),
          listLocalBranchNames: () => git.listLocalBranchNames(cwd),
        },
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, options) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, options),
        runSetup: () =>
          Deferred.succeed(setupStarted, undefined).pipe(
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const workspace = {
          type: "worktree" as const,
          baseRef,
          branch: "feature",
          startFromOrigin: true,
        };
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: workspace });
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:remote-base",
            thread: "thread:launch:remote-base",
            workspace,
          }),
        );
        yield* Deferred.await(setupStarted);
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.worktreePath, worktreePath);
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
          remoteHead,
        );
        const preview = yield* git.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`])).stdout.trim(),
          remoteHead,
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-remote-git-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

const withRealGitRepo = <A, E, R>(
  run: (repo: {
    readonly directory: string;
    readonly cwd: string;
    readonly worktreePath: string;
    readonly command: (
      at: string,
      args: string[],
    ) => ReturnType<GitVcsDriver.GitVcsDriver["Service"]["execute"]>;
    readonly harness: (options?: HarnessOptions) => ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-base-fallback-" });
    const cwd = `${directory}/repo`;
    const worktreePath = `${directory}/worktree`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "beta"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    const harness = (options: HarnessOptions = {}) =>
      makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, progress) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, progress),
        ...options,
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          resolvePrimaryRemoteName: () => git.resolvePrimaryRemoteName(cwd),
          resolveDefaultBranchName: (_cwd, remoteName) =>
            git.resolveDefaultBranchName(cwd, remoteName),
          currentBranch: (at) =>
            command(at === project.workspaceRoot ? cwd : at, [
              "symbolic-ref",
              "--quiet",
              "--short",
              "HEAD",
            ]).pipe(
              Effect.map((result) => result.stdout.trim() || null),
              Effect.orElseSucceed(() => null),
            ),
          hasRefNamed: () => Effect.succeed(false),
          ...options.git,
        },
      });
    return yield* run({ directory, cwd, worktreePath, command, harness });
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-base-git-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const launchFromBase = (harness: ReturnType<typeof makeHarness>, baseRef: string) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:base-fallback",
        thread: "thread:launch:base-fallback",
        message: "Build the feature",
        workspace: { type: "worktree", baseRef, branch: "feature", startFromOrigin: true },
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, "starting");
  }).pipe(Effect.provide(harness.layer));

it.effect("re-bases a stored base that no longer exists on the remote default branch", () =>
  withRealGitRepo(({ directory, cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      const remote = `${directory}/remote.git`;
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "origin", remote]);
      yield* command(cwd, ["push", "-u", "origin", "beta"]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/beta"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "beta"])).stdout.trim();
      yield* command(cwd, ["checkout", "--detach"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "local only"]);

      // Tasks saved before the base followed the default branch still record "main".
      yield* launchFromBase(harness(), "main");
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), remoteHead);
    }),
  ),
);

it.effect("keeps a `:/` commit-search base instead of re-basing", () =>
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "searched base"]);
      const searchedHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "later work"]);

      yield* launchFromBase(harness(), ":/searched");
      assert.equal(
        (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
        searchedHead,
      );
    }),
  ),
);

it.effect("skips a stale tracking ref when the remote reports the base branch is gone", () =>
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "stale point"]);
      const staleHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "current work"]);
      const betaHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      // The deleted remote branch leaves its tracking ref (and origin/HEAD) behind.
      yield* command(cwd, ["update-ref", "refs/remotes/origin/gone", staleHead]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);

      yield* launchFromBase(
        harness({
          // A completed fetch that found no branch, as when the branch was deleted.
          fetchWorktreeBaseCommit: () => Effect.succeed(null),
          git: { resolvePrimaryRemoteName: () => Effect.succeed("origin") },
        }),
        "main",
      );
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), betaHead);
    }),
  ),
);

it.effect("fetches the origin base from the remote it already resolved", () => {
  let fetchInput: Deferred.Deferred<unknown> | null = null;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: (input) => Deferred.succeed(fetchInput!, input).pipe(Effect.as(null)),
  });
  return Effect.gen(function* () {
    fetchInput = yield* Deferred.make<unknown>();
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.launch(
      launchInput({
        command: "command:launch:resolved-remote",
        thread: "thread:launch:resolved-remote",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    assert.deepEqual(yield* Deferred.await(fetchInput), {
      cwd: project.workspaceRoot,
      refName: "main",
      remote: { remoteName: "origin", branchName: "main" },
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("shows the fetch diagnosis when preparing a worktree from origin fails", () => {
  const detail =
    "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.fetchRemote",
          command: "git",
          cwd: project.workspaceRoot,
          detail,
          exitCode: 128,
        }),
      ),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:fetch-failure",
        thread: "thread:launch:fetch-failure",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter(
        (stored) => stored.event.type === "run.updated" && stored.event.payload.status === "failed",
      ),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.messages[0]?.text, "Start from origin");
    assert.equal(projection.runs[0]?.status, "failed");
    assert.equal(projection.thread.worktreePath, null);
    assert.equal(
      projection.turnItems.find((item) => item.type === "command_execution")?.status,
      "failed",
    );
    assert.include(
      projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
      detail,
    );
    assert.equal(harness.createWorktree.mock.calls.length, 0);
    assert.equal(harness.runSetup.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("names the missing base branch when a worktree cannot be created from it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-missing-base-" });
    const cwd = `${directory}/repo`;
    const remote = `${directory}/remote.git`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "dev"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
    yield* command(cwd, ["init", "--bare", remote]);
    yield* command(cwd, ["remote", "add", "origin", remote]);
    yield* command(cwd, ["push", "-u", "origin", "dev"]);

    const harness = makeHarness({
      git: {
        resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
      },
      fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
      createWorktree: (input, options) =>
        git.createWorktree({ ...input, cwd, path: `${directory}/worktree` }, options),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:missing-base",
          thread: "thread:launch:missing-base",
          message: "Start from master",
          workspace: { type: "worktree", baseRef: "master", startFromOrigin: true },
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.include(
        projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
        `Base ref "master" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "launch-missing-base-git-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("rejects a preparation retry after the project disables its provider", () => {
  let fetchAttempts = 0;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      fetchAttempts++ === 0
        ? Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.fetchRemote",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Git could not reach the remote.",
              exitCode: 128,
            }),
          )
        : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:disabled-preparation-retry",
        thread: "thread:launch:disabled-preparation-retry",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* preparationSettled(launched.threadId);
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const error = yield* launches
      .retryPreparation({
        commandId: CommandId.make("command:launch:disabled-preparation-retry:retry"),
        threadId: launched.threadId,
        runId: launched.projection.runs[0]!.id,
      })
      .pipe(Effect.flip);

    assert.equal(error._tag, "ThreadManagementProviderInstanceDisabledError");
    assert.equal((yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status, "failed");
    assert.equal(fetchAttempts, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not release a prepared run after the project disables its provider", () => {
  return Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:disable-during-preparation",
          thread: "thread:launch:disable-during-preparation",
          message: "Prepare a worktree",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
        },
      });
      yield* Deferred.succeed(allowSetup, undefined);
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
        CommandId.make("command:launch:disable-during-preparation:release"),
      );
      assert.isFalse(
        effects.some(
          (effect) =>
            effect.request.type === "provider-turn.start" &&
            effect.request.runId === launched.projection.runs[0]?.id,
        ),
      );
    }).pipe(Effect.provide(harness.layer));
  });
});

it.effect.each(["fails", "is interrupted"] as const)(
  "holds a message queued during setup when the workspace preparation %s",
  (ending) =>
    Effect.gen(function* () {
      const fetchEntered = yield* Deferred.make<void>();
      const allowFetch = yield* Deferred.make<void>();
      let fetchFailures = 1;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () =>
          fetchFailures-- <= 0
            ? Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })
            : Deferred.succeed(fetchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(allowFetch)),
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "GitVcsDriver.fetchRemote",
                      command: "git",
                      cwd: project.workspaceRoot,
                      detail: "Git could not reach the remote.",
                      exitCode: 128,
                    }),
                  ),
                ),
              ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch(
          launchInput({
            command: `command:launch:queued-setup-${ending}`,
            thread: `thread:launch:queued-setup-${ending}`,
            message: "First message",
            workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
          }),
        );
        yield* Deferred.await(fetchEntered);
        const queued = yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make(`command:launch:queued-setup-${ending}:follow-up`),
          threadId: launched.threadId,
          messageId: MessageId.make(`message:launch:queued-setup-${ending}:follow-up`),
          text: "Sent during setup",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(queued.delivery, "queued");
        if (ending === "fails") {
          yield* Deferred.succeed(allowFetch, undefined);
        } else {
          yield* threads.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("command:launch:queued-setup-interrupt"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
        }

        yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.queueHeld === true,
          ),
          Stream.runHead,
        );
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.runs.at(-1)?.status, "queued");
        assert.equal(projection.thread.worktreePath, null);

        if (ending === "fails") {
          yield* launches.retryPreparation({
            commandId: CommandId.make("command:launch:queued-setup-retry"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
          const retried = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(retried.runs.at(-1)?.queueHeld, false);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("returns from prepareRun without retrying a scheduling failure", () =>
  Effect.gen(function* () {
    const rejected = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    const harness = makeHarness({
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              rejectedWrites += 1;
              return Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(Effect.die("SQLITE_FULL: database or disk is full")),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.prepareRun({
        commandId: CommandId.make("command:prepare:missing-thread"),
        threadId: ThreadId.make("thread:prepare:missing-thread"),
        runId: RunId.make("run:prepare:missing-thread"),
      });
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("1 second");
      assert.equal(rejectedWrites, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("fails a run whose preparation failure could not be stored until storage recovers", () =>
  Effect.gen(function* () {
    const storageFull = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    let preparations = 0;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        Effect.sync(() => preparations++).pipe(
          Effect.andThen(
            Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            ),
          ),
        ),
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              if (rejectedWrites >= 2) return dispatch(command);
              rejectedWrites += 1;
              return Deferred.succeed(storageFull, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("SQLITE_FULL: database or disk is full"),
                    }),
                  ),
                ),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:launch:storage-full",
        thread: "thread:launch:storage-full",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(storageFull);
      yield* TestClock.adjust("0 seconds");
      yield* launches.launch(input);
      yield* TestClock.adjust("0 seconds");
      assert.equal(preparations, 1);
      yield* TestClock.adjust("1 second");
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      assert.equal(rejectedWrites, 2);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["failed", "interrupted"] as const)(
  "holds every message that arrives after the setup %s without a worktree",
  (ending) => {
    let fetchEntered: Deferred.Deferred<void> | null = null;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        ending === "interrupted"
          ? Deferred.succeed(fetchEntered!, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            ),
    });
    return Effect.gen(function* () {
      fetchEntered = yield* Deferred.make<void>();
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:late-queued-follow-up-${ending}`,
          thread: `thread:launch:late-queued-follow-up-${ending}`,
          message: "First message",
          workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        }),
      );
      if (ending === "interrupted") {
        yield* Deferred.await(fetchEntered);
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:launch:late-queued-follow-up:interrupt"),
          threadId: launched.threadId,
          runId: launched.projection.runs[0]!.id,
        });
      }
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) => stored.event.type === "run.updated" && stored.event.payload.status === ending,
        ),
        Stream.runHead,
      );

      const queued = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:send`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:send`),
        text: "Sent during setup",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(queued.delivery, "queued");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const held = projection.runs.at(-1)!;
      assert.equal(held.status, "queued");
      assert.equal(held.queueHeld, true);

      // A message sent fresh after the setup ended waits behind it too, rather
      // than starting in the project checkout with no worktree.
      const sentAfter = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:start`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:start`),
        text: "Sent after setup",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAfter.delivery, "queued");
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:wake`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:wake`),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      const wake = (yield* threads.getThreadProjection(launched.threadId)).runs.at(-1)!;
      assert.equal(wake.status, "queued");
      assert.isTrue(wake.queueHeld);

      const sentAgain = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:again`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:again`),
        text: "Sent after that",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAgain.delivery, "queued");
      const after = yield* threads.getThreadProjection(launched.threadId);
      assert.isTrue(after.runs.find((run) => run.id === held.id)?.queueHeld);
      assert.deepStrictEqual(
        after.runs.slice(1).map((run) => [run.status, run.queueHeld === true]),
        [
          ["queued", true],
          ["queued", true],
          ["queued", true],
          ["queued", true],
        ],
      );
      assert.equal(after.thread.worktreePath, null);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("replays a server-allocated launch", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId: _unusedThreadId, ...rest } = launchInput({
        command: "command:launch:allocated-retry",
        thread: "unused",
        message: "Only once",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const first = yield* launches.launch(rest);
      // One commit holds the thread and its first run, so no client sees the thread idle between.
      const launchCommits = yield* threads
        .streamStoredEventsFrom({ threadId: first.threadId })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.created" || stored.event.type === "run.created",
          ),
          Stream.take(2),
          Stream.runCollect,
        );
      assert.deepEqual(
        Array.from(launchCommits, (stored) => stored.commandId),
        [rest.commandId, rest.commandId],
      );
      yield* Deferred.await(setupEntered);
      const retry = yield* launches.launch(rest);
      assert.equal(first.threadId, retry.threadId);
      assert.isFalse(first.resumed);
      assert.isTrue(retry.resumed);
      // Clients drop their pending copy once the thread reaches the message's commit.
      assert.isNumber(first.sequence);
      assert.equal(retry.sequence, first.sequence);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.equal(retry.projection.messages.length, 1);
      assert.equal(retry.projection.runs.length, 1);
      assert.equal(retry.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(retry.projection.runs[0]?.id, first.projection.runs[0]?.id);
      yield* Deferred.succeed(allowSetup, undefined);
      yield* threads.streamStoredEventsFrom({ threadId: first.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.commandId === CommandId.make(`${rest.commandId}:release`) &&
            stored.event.type === "run.updated",
        ),
        Stream.runHead,
      );
      const settled = yield* launches.launch(rest);
      assert.equal(settled.threadId, first.threadId);
      assert.isTrue(settled.resumed);
      assert.equal(settled.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(settled.projection.runs[0]?.id, first.projection.runs[0]?.id);
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted launch after the project disables the instance", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const input = launchInput({
      command: "command:launch:retry-after-disable",
      thread: "thread:launch:retry-after-disable",
      message: "Hello",
    });
    const first = yield* launches.launch(input);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* launches.launch(input);
    assert.equal(retry.threadId, first.threadId);
    assert.isTrue(retry.resumed);

    const fresh = yield* launches
      .launch(
        launchInput({
          command: "command:launch:fresh-after-disable",
          thread: "thread:launch:fresh-after-disable",
          message: "Hello",
        }),
      )
      .pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(harness.layer));
});

it.effect("an agent's launch never starts work above the modes it asks for", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    // The first launch, at full access, creates the thread without a message.
    const created = yield* launches.launch(
      launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
    );
    // The same key comes back from a narrower agent, now carrying a message,
    // as a retry or a concurrent launch that lost the create would.
    const failed = yield* launches
      .launch({
        ...launchInput({
          command: "command:launch:narrowed-retry",
          thread: "thread:narrowed",
          message: "Run this",
        }),
        runtimeMode: "approval-required",
        interactionMode: "plan",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "dispatch-message");
    const projection = yield* threads.getThreadProjection(created.threadId);
    assert.equal(projection.runs.length, 0);
    assert.equal(projection.messages.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rejects a server-allocated launch replay with a mismatching thread id", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:allocated-mismatch",
      thread: "unused",
      message: "Mismatch",
    });
    const first = yield* launches.launch(rest);
    const failed = yield* launches
      .launch({
        ...rest,
        threadId: ThreadId.make("thread:launch:allocated-mismatch"),
      })
      .pipe(Effect.flip);
    assert.notEqual(first.threadId, ThreadId.make("thread:launch:allocated-mismatch"));
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not treat an unrelated accepted command receipt as a launch", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make("thread:launch:unrelated-receipt");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:launch:unrelated-receipt:create"),
      threadId,
      projectId,
      title: "Existing",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("command:launch:unrelated-receipt"),
      threadId,
      expectedEmpty: true,
    });
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:unrelated-receipt",
      thread: "unused",
      message: "Should not become a launch",
    });
    const failed = yield* launches.launch(rest).pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
    const projection = yield* threads.getThreadProjection(threadId);
    assert.equal(projection.messages.length, 0);
    assert.equal(projection.runs.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("bounds concurrent first launches to one thread per command", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId: _unusedThreadId, ...rest } = launchInput({
        command: "command:launch:concurrent-allocated",
        thread: "unused",
        message: "Race me",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const results = yield* Effect.all(
        [launches.launch(rest).pipe(Effect.exit), launches.launch(rest).pipe(Effect.exit)],
        { concurrency: "unbounded" },
      );
      const winner = results.find(Exit.isSuccess);
      assert.isDefined(winner);
      const threadId = winner!.value.threadId;
      for (const result of results) {
        if (Exit.isSuccess(result)) {
          assert.equal(result.value.threadId, threadId);
          continue;
        }
        const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
        if (error._tag !== "ThreadLaunchError") {
          assert.fail(`expected ThreadLaunchError, got ${error._tag}`);
        }
        assert.equal(error.operation, "create-thread");
        assert.include(String(error.cause), "cannot be replayed");
        const retried = yield* launches.launch(rest);
        assert.equal(retried.threadId, threadId);
      }
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      assert.equal(projectThreads.length, 1);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.messages.length, 1);
      assert.equal(projection.runs.length, 1);
      yield* Deferred.await(setupEntered);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("does not let a failing same-command caller strand a concurrent durable launch", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const command = "command:launch:failed-owner-race";
      const [failed, launched] = yield* Effect.all(
        [
          launches
            .launch({
              ...launchInput({
                command,
                thread: "thread:launch:failed-owner-race",
                message: "This invalid reuse fails",
                workspace: { type: "worktree", baseRef: "main" },
              }),
              reuseExistingThread: true,
            })
            .pipe(Effect.exit),
          launches.launch(
            launchInput({
              command,
              thread: "thread:launch:successful-peer",
              message: "This peer persists",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.isTrue(Exit.isFailure(failed));
      assert.equal(launched.projection.runs[0]?.status, "preparing");
      const entered = yield* Deferred.await(setupEntered).pipe(
        Effect.timeoutOption(Duration.seconds(2)),
      );
      assert.isTrue(Option.isSome(entered));
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports one concurrent same-command launch as new and the rest as resumed", () =>
  Effect.gen(function* () {
    // Both launches read no receipt before either one claims the thread.
    const arrived = yield* Ref.make(0);
    const bothRead = yield* Deferred.make<void>();
    const harness = makeHarness({
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () =>
          Ref.updateAndGet(arrived, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 2 ? Deferred.succeed(bothRead, undefined) : Effect.void,
            ),
            Effect.andThen(Deferred.await(bothRead)),
            Effect.as(Option.none()),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({
        command: "command:launch:concurrent-resumed",
        thread: "thread:launch:concurrent-resumed",
      });
      const results = yield* Effect.all([launches.launch(input), launches.launch(input)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(results.map((result) => result.resumed).sort(), [false, true]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "does not report a retry as resumed when the earlier attempt only claimed the thread",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:claimed-only",
          thread: "thread:launch:claimed-only",
          message: "Counted once",
        });
        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        const retried = yield* launches.launch(input);
        assert.isFalse(retried.resumed);
        assert.isTrue((yield* launches.launch(input)).resumed);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "schedules an accepted preparing message exactly once, from its accepted worktree base",
  () =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fetched: Array<string> = [];
      const harness = makeHarness({
        fetchWorktreeBaseCommit: ({ refName }) =>
          Effect.sync(() => {
            fetched.push(refName);
            return null;
          }),
        hasCommit: ({ refName }) => Effect.succeed(refName === "main"),
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:accepted-before-fork",
          thread: "thread:launch:accepted-before-fork",
          message: "Resume preparation",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const messageId = MessageId.make("message:launch:accepted-before-fork");

        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${input.commandId}:initial-message`),
          threadId: input.threadId,
          messageId,
          text: "Resume preparation",
          attachments: [],
          modelSelection: input.modelSelection,
          dispatchMode: {
            type: "defer_start",
            workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          },
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        const preparing = yield* threads.getThreadProjection(input.threadId);
        assert.equal(preparing.runs[0]?.status, "preparing");

        const [first, second] = yield* Effect.all(
          [launches.launch(input), launches.launch(input)],
          {
            concurrency: "unbounded",
          },
        );
        yield* Deferred.await(setupEntered);
        assert.isTrue(first.resumed);
        assert.isTrue(second.resumed);
        assert.equal(harness.runSetup.mock.calls.length, 1);
        assert.deepEqual(fetched, ["main"]);
        yield* Deferred.succeed(allowSetup, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("creates a strong provider-thread mapping for an imported native session", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const input = {
      ...launchInput({
        command: "command:launch:imported-native-session",
        thread: "thread:launch:imported-native-session",
      }),
      importedNativeThread: {
        ref: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "native-session-42",
          strength: "strong" as const,
        },
        metadata: {
          title: "Native session",
          updatedAt: "2026-08-23T00:00:00Z",
        },
      },
    };

    const launched = yield* launches.launch(input);

    assert.deepInclude(launched.projection.providerThreads[0], {
      id: IdAllocator.deriveProviderThread({
        driver: input.importedNativeThread.ref.driver,
        providerInstanceId: modelSelection.instanceId,
        nativeThreadId: input.importedNativeThread.ref.nativeId,
      }),
      driver: input.importedNativeThread.ref.driver,
      providerInstanceId: modelSelection.instanceId,
      appThreadId: input.threadId,
      nativeThreadRef: input.importedNativeThread.ref,
      status: "not_loaded",
      nativeMetadata: input.importedNativeThread.metadata,
    });
    assert.equal(
      launched.projection.thread.activeProviderThreadId,
      launched.projection.providerThreads[0]?.id,
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("shared intake preserves durable attachment bytes after a lost launch result", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "ec-message-intake-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const pendingId = createPendingAttachmentId();
    assert.isNotNull(pendingId);
    const attachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make(pendingId),
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const pendingPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment,
    });
    assert.isNotNull(pendingPath);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));
    const input = {
      ...launchInput({ command: "intake-launch", thread: "intake-thread" }),
      initialMessage: {
        messageId: MessageId.make("intake-first"),
        text: "First [file](ec-context://v1/file/intake-file)",
        context: {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              contextId: ComposerContextId.make("intake-file"),
              kind: "file" as const,
              label: attachment.name,
              attachmentId: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
          ],
        },
        attachments: [attachment],
      },
    };
    const failed = yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provideService(ThreadLaunch.ThreadLaunchService, {
        launch: (request) =>
          launches.launch(request).pipe(
            Effect.andThen(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: request.commandId,
                projectId,
                cause: "lost result after acceptance",
              }),
            ),
          ),
        checkWorktreeBase: launches.checkWorktreeBase,
        isNonGitProject: launches.isNonGitProject,
        retryPreparation: launches.retryPreparation,
        prepareRun: launches.prepareRun,
      }),
      Effect.flip,
    );
    assert.equal(failed._tag, "ThreadLaunchError");
    const accepted = yield* threads.getThreadProjection(input.threadId);
    const stored = accepted.messages.find(
      (message) => message.id === input.initialMessage.messageId,
    );
    assert.isDefined(stored);
    assert.notEqual(stored.attachments[0]?.id, attachment.id);
    const record = stored.context?.records[0];
    assert.isDefined(record);
    assert.equal((record as { attachmentId: string }).attachmentId, stored.attachments[0]?.id);
    const userItem = accepted.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === stored.id,
    );
    assert.ok(userItem?.type === "user_message");
    assert.deepEqual(userItem.context, stored.context);
    const storedPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: stored.attachments[0]!,
    });
    assert.isNotNull(storedPath);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const replayed = yield* ThreadMessageIntake.launchThread(input);
    assert.equal(replayed.projection.messages[0]?.id, stored.id);
    assert.deepEqual(replayed.projection.messages[0]?.attachments, stored.attachments);
    const claimedFiles = Effect.map(fs.readDirectory(config.attachmentsDir), (files) =>
      files.filter((name) => !name.startsWith("pending-")),
    );
    assert.equal((yield* claimedFiles).length, 1);

    const duplicate = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-duplicate-create"),
      initialMessage: { ...input.initialMessage, messageId: MessageId.make("intake-duplicate") },
    }).pipe(Effect.result);
    assert.ok(Result.isFailure(duplicate));
    assert.ok(duplicate.failure._tag === "ThreadLaunchError");
    assert.equal(duplicate.failure.operation, "create-thread");
    assert.propertyVal(duplicate.failure.cause, "_tag", "OrchestratorThreadAlreadyExistsError");
    assert.equal((yield* claimedFiles).length, 1);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const missingProject = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-no-project"),
      projectId: ProjectId.make("missing-project"),
    }).pipe(Effect.flip);
    assert.equal(missingProject._tag, "ThreadLaunchError");
    assert.equal((yield* claimedFiles).length, 1);
    const missingThread = yield* dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-no-thread"),
      threadId: ThreadId.make("missing-thread"),
      messageId: MessageId.make("intake-missing"),
      text: "Missing",
      attachments: [attachment],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.flip);
    assert.equal(missingThread._tag, "OrchestratorProjectionError");
    assert.equal((yield* claimedFiles).length, 1);

    const dispatch = dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-dispatch"),
      threadId: input.threadId,
      messageId: MessageId.make("intake-second"),
      text: "Second",
      attachments: [attachment],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* dispatch;
    yield* dispatch;
    const queuedProjection = yield* threads.getThreadProjection(input.threadId);
    const queuedRun = queuedProjection.runs.find(
      (run) => run.userMessageId === MessageId.make("intake-second"),
    );
    assert.isDefined(queuedRun);
    assert.equal(queuedRun.status, "queued");
    const queuedMessage = queuedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(queuedMessage);
    const file: ChatAttachment = {
      type: "file",
      id: ChatAttachmentId.make(createPendingAttachmentId("pdf")),
      name: "queued.pdf",
      mimeType: "application/pdf",
      sizeBytes: 4,
    };
    const filePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: file,
    });
    assert.isNotNull(filePath);
    yield* fs.writeFile(filePath, new Uint8Array([5, 6, 7, 8]));
    const edit = dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "Edited with a file",
      attachments: [...queuedMessage.attachments, file],
    });
    yield* edit;
    yield* edit;
    const editedProjection = yield* threads.getThreadProjection(input.threadId);
    const editedMessage = editedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(editedMessage);
    assert.equal(editedMessage.attachments.length, 2);
    assert.deepEqual(editedMessage.attachments[0], queuedMessage.attachments[0]);
    assert.notEqual(editedMessage.attachments[1]?.id, file.id);
    const durableFilePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: editedMessage.attachments[1]!,
    });
    assert.isNotNull(durableFilePath);
    assert.deepEqual(yield* fs.readFile(durableFilePath), new Uint8Array([5, 6, 7, 8]));
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const beforeRejectedEdit = (yield* claimedFiles).length;
    const rejectedEdit = yield* dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit-rejected"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "",
      attachments: [file],
    }).pipe(Effect.flip);
    assert.equal(rejectedEdit._tag, "OrchestratorCommandRejectedError");
    assert.equal((yield* claimedFiles).length, beforeRejectedEdit);
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const send = ThreadMessageIntake.sendToThread({
      commandId: CommandId.make("intake-send"),
      projectId,
      threadId: input.threadId,
      messageId: MessageId.make("intake-third"),
      text: "Third",
      attachments: [attachment],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* send;
    yield* send;
    assert.equal((yield* claimedFiles).length, 4);
    const final = yield* threads.getThreadProjection(input.threadId);
    assert.equal(final.messages.length, 3);
    for (const message of final.messages) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: message.attachments[0]!,
      });
      assert.isNotNull(path);
      assert.deepEqual(yield* fs.readFile(path), new Uint8Array([1, 2, 3, 4]));
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect("cancels tracked setup before provider work is released", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const renamed = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: () =>
        Deferred.succeed(renamed, undefined).pipe(Effect.as({ branch: "git-selected-name" })),
      runSetup: () =>
        Deferred.await(renamed).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Effect.never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:cancel-tracked",
        thread: "thread:cancel-tracked",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(entered);
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter((stored) => stored.commandId === "launch:cancel-tracked:branch-rename"),
        Stream.runHead,
      );
      const recorded = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(recorded.runs[0]?.preparedWorktreeBranch, "git-selected-name");
      assert.equal(recorded.runs[0]?.preparedWorktreeRoot, recorded.thread.worktreePath);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.isUndefined(projection.runs[0]?.preparedWorktreeRoot);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.isNull(projection.thread.worktreePath);
      assert.isEmpty(harness.removeWorktree.mock.calls);
      assert.isEmpty(harness.deleteLocalBranch.mock.calls);
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("retains a claimed worktree when setup is cancelled before checkout returns", () =>
  Effect.gen(function* () {
    const claimed = yield* Deferred.make<void>();
    const harness = makeHarness({
      createWorktree: (_input, options) =>
        (options?.progress?.onWorktreeClaimed?.("/repo-worktrees/feature") ?? Effect.void).pipe(
          Effect.andThen(Deferred.succeed(claimed, undefined)),
          Effect.andThen(Effect.never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-claimed",
          thread: "thread:cancel-claimed",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(claimed);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.isEmpty(harness.removeWorktree.mock.calls);
      assert.isEmpty(harness.deleteLocalBranch.mock.calls);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("stops an in-flight branch rename when tracked setup is cancelled", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const branchNameInterrupted = yield* Deferred.make<void>();
    const renameAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renameAttempted, undefined).pipe(Effect.as({ branch: input.newBranch })),
      runSetup: () => Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
          Effect.onInterrupt(() => Deferred.succeed(branchNameInterrupted, undefined)),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-renaming",
          thread: "thread:cancel-renaming",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* Deferred.await(branchNameStarted);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      yield* Deferred.succeed(allowBranchName, undefined);
      yield* Effect.raceFirst(
        Deferred.await(branchNameInterrupted),
        Deferred.await(renameAttempted),
      );
      assert.isTrue(
        yield* Deferred.isDone(branchNameInterrupted),
        "the cancelled setup's branch rename kept running",
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
      assert.isEmpty(harness.removeWorktree.mock.calls);
      assert.isEmpty(harness.deleteLocalBranch.mock.calls);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent of a new worktree thread only after its branch is renamed", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const releasedAtRename = yield* Deferred.make<boolean>();
    let releaseEffects: Effect.Effect<ReadonlyArray<unknown>> = Effect.succeed([]);
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
      renameBranch: (input) =>
        Effect.suspend(() => releaseEffects).pipe(
          Effect.flatMap((effects) => Deferred.succeed(releasedAtRename, effects.length > 0)),
          Effect.as({ branch: input.newBranch }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:release-after-rename",
        thread: "thread:release-after-rename",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      releaseEffects = outbox
        .listByCommandId(CommandId.make(`${input.commandId}:release`))
        .pipe(Effect.orDie);
      const launched = yield* launches.launch(input);
      yield* Deferred.await(branchNameStarted);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some(
              (stage) => stage.id === "setup-script" && stage.status === "skipped",
            ) === true,
        ),
        Stream.runHead,
      );
      yield* Deferred.succeed(allowBranchName, undefined);
      assert.isFalse(
        yield* Deferred.await(releasedAtRename),
        "the agent's run was released while its branch still had the temporary name",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("tells the thread when its worktree branch could not be renamed", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateBranchName: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateBranchName",
            detail: "Failed to spawn Codex CLI process",
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-fails",
          thread: "thread:rename-fails",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.equal(notice?.type === "system_notice" ? notice.runId : null, projection.runs[0]?.id);
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Failed to spawn Codex CLI process`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent on the temporary branch when branch naming hangs", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const harness = makeHarness({
      // A rate-limited provider retries until the CLI's own timeout, minutes later.
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-hangs",
          thread: "thread:rename-hangs",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      yield* TestClock.adjust("20 seconds");
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Timed out after 20 seconds.`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports submodule downloads as their own setup step", () =>
  Effect.gen(function* () {
    const progressReady =
      yield* Deferred.make<
        NonNullable<
          NonNullable<
            Parameters<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>[1]
          >["progress"]
        >
      >();
    const release = yield* Deferred.make<void>();
    const harness = makeHarness({
      createWorktree: (input, options) =>
        Deferred.succeed(progressReady, options?.progress ?? {}).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:submodule-progress",
          thread: "thread:submodule-progress",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const stage = (id: string) =>
        tracker
          .get(launched.threadId)
          .pipe(Effect.map((snapshot) => snapshot?.stages.find((entry) => entry.id === id)));
      const progress = yield* Deferred.await(progressReady);
      const line = (text: string) => progress.onSubmoduleLine?.(text) ?? Effect.void;

      yield* progress.onSubmodulesStarted?.() ?? Effect.void;
      yield* line("Receiving objects:  20% (2/10), 4.00 MiB | 1.50 MiB/s");
      yield* line("Receiving objects:  30% (3/10), 6.00 MiB | 1.50 MiB/s");
      assert.equal((yield* stage("checkout"))?.status, "done");
      assert.deepInclude(yield* stage("submodules"), {
        status: "running",
        detail: "Receiving objects: 20% (2/10), 4.00 MiB | 1.50 MiB/s",
      });

      yield* TestClock.adjust("1 second");
      yield* line("Receiving objects:  60% (6/10), 12.00 MiB | 1.50 MiB/s");
      assert.equal(
        (yield* stage("submodules"))?.detail,
        "Receiving objects: 60% (6/10), 12.00 MiB | 1.50 MiB/s",
      );

      yield* line("Submodule path 'vendor/o'hare': checked out 'abc'");
      yield* progress.onSubmodulesFinished?.({ ok: true, detail: null }) ?? Effect.void;
      yield* Deferred.succeed(release, undefined);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase !== "running"),
        Stream.runHead,
      );
      assert.deepInclude(yield* stage("submodules"), {
        status: "done",
        detail: "vendor/o'hare",
      });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([0, 1])("releases an async setup before its completion with exit %s", (exitCode) =>
  Effect.gen(function* () {
    const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Deferred.await(completion),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:async-${exitCode}`,
          thread: `thread:launch:async-${exitCode}`,
          message: "Start during setup",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
            true,
        ),
        Stream.runHead,
      );
      const running = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(running.runs[0]?.status, "starting");
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      yield* Deferred.succeed(completion, { exitCode, durationMs: 1 });
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const settled = yield* tracker.get(launched.threadId);
      assert.equal(
        settled?.stages.find((stage) => stage.id === "setup-script")?.status,
        exitCode === 0 ? "done" : "failed",
      );
      assert.deepInclude(
        settled?.stages.find((stage) => stage.id === "submodules"),
        { status: "skipped", detail: "none" },
      );
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
        "starting",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("shows an async setup as done while the agent still waits for its branch name", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Effect.succeed({ exitCode: 0, durationMs: 1 }),
        }),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:async-setup-before-name",
          thread: "thread:async-setup-before-name",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      const snapshot = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (current) =>
            current?.stages.some(
              (stage) =>
                (stage.id === "setup-script" &&
                  (stage.status === "done" || stage.status === "failed")) ||
                (stage.id === "agent" && stage.status === "done"),
            ) === true,
        ),
        Stream.runHead,
      );
      const stages = Option.getOrUndefined(snapshot)?.stages ?? [];
      const setupStage = stages.find((stage) => stage.id === "setup-script");
      assert.equal(setupStage?.status, "done");
      assert.isNotNull(setupStage?.endedAt ?? null);
      assert.notEqual(stages.find((stage) => stage.id === "agent")?.status, "done");
      yield* Deferred.succeed(allowBranchName, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["origin/master", ":/initial"])(
  "refuses a worktree in a non-Git project before checking base %s",
  (baseRef) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        git: { repositoryRoot: () => Effect.succeed(null) },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const result = yield* launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: true },
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, ThreadLaunch.ThreadLaunchNotRepositoryError);
          assert.deepInclude(result.failure, {
            projectId,
            projectTitle: project.title,
            workspaceRoot: project.workspaceRoot,
          });
        }
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: { type: "root" } });
        yield* launches.checkWorktreeBase({
          projectId,
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/existing-worktree" },
        });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("leaves uncertain Git detection failures to workspace preparation", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      git: {
        repositoryRoot: () =>
          Effect.fail(
            new GitCommandError({
              operation: "detect-repository",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Detection failed.",
            }),
          ),
      },
      hasCommit: () => Effect.succeed(true),
    });
    yield* ThreadLaunch.ThreadLaunchService.pipe(
      Effect.flatMap((launches) =>
        launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy }),
      ),
      Effect.provide(harness.layer),
    );
  }),
);

it.effect.each([
  { name: "is missing", baseRef: "ec/renamed", startFromOrigin: false, origin: true },
  {
    name: "has no origin to come from",
    baseRef: "ec/renamed",
    startFromOrigin: true,
    origin: false,
  },
  {
    name: "was deleted on its remote",
    baseRef: "origin/development",
    startFromOrigin: true,
    origin: true,
  },
  {
    name: "is a previous checkout there never was",
    baseRef: "-",
    startFromOrigin: false,
    origin: true,
  },
])("refuses a new worktree whose base ref $name", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD"),
      fetchWorktreeBaseCommit: () => Effect.succeed(null),
      git: {
        resolveWorktreeBaseRemote: () =>
          Effect.succeed(testCase.origin ? { remoteName: "origin", branchName: "main" } : null),
        hasRefNamed: () => Effect.succeed(false),
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const error = yield* launches
        .checkWorktreeBase({
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: testCase.baseRef,
            startFromOrigin: testCase.startFromOrigin,
          },
        })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ThreadLaunchBaseRefError",
        projectId,
        baseRef: testCase.baseRef,
      });
      assert.equal(
        error.message,
        `Base ref "${testCase.baseRef}" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("refuses a new worktree whose explicit branch already exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-branch-exists-" });
    const cwd = `${directory}/repo`;
    const temporaryBranch = "eccode/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
    yield* fs.makeDirectory(cwd);
    const command = (args: string[]) => git.execute({ operation: "launch-test", cwd, args });
    yield* command(["init", "-b", "main"]);
    yield* command(["config", "user.name", "Test"]);
    yield* command(["config", "user.email", "test@example.test"]);
    yield* command(["commit", "--allow-empty", "-m", "initial"]);
    yield* command(["branch", "feature/idle"]);
    yield* command(["branch", temporaryBranch]);
    // Resolves as `refs/heads/feature/tagged` although no such branch exists.
    yield* command(["tag", "refs/heads/feature/tagged"]);
    yield* command(["worktree", "add", "-b", "feature/taken", `${directory}/taken`]);
    const harness = makeHarness({
      hasCommit: ({ refName }) =>
        command(["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      git: { listLocalBranchNames: () => git.listLocalBranchNames(cwd) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const check = (branch: string, baseRef = "main") =>
        launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, branch },
          })
          .pipe(
            Effect.match({
              onSuccess: () => [branch, "accepted"],
              onFailure: (error) => [branch, error._tag],
            }),
          );
      assert.deepEqual(
        yield* Effect.forEach(
          ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
          (branch) => check(branch),
        ),
        [
          ["feature/idle", "ThreadLaunchBranchExistsError"],
          ["feature/taken", "ThreadLaunchBranchExistsError"],
          [temporaryBranch, "ThreadLaunchBranchExistsError"],
          ["feature/fresh", "accepted"],
          ["feature/tagged", "accepted"],
        ],
      );
      // A `:/text` base skips the base check but not the branch check.
      assert.deepEqual(yield* check("feature/taken", ":/initial"), [
        "feature/taken",
        "ThreadLaunchBranchExistsError",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-branch-exists-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([
  { requested: "werkstatt/baseline", blocking: "werkstatt" },
  { requested: "foo", blocking: "foo/bar" },
])("refuses a new worktree branch $requested that collides with branch $blocking", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: () => Effect.succeed(true),
      git: { listLocalBranchNames: () => Effect.succeed(["main", "werkstatt", "foo/bar"]) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const workspace = { type: "worktree" as const, baseRef: "main", branch: testCase.requested };
      const commandId = CommandId.make("launch:branch-conflict");
      const check = (branch: string) =>
        launches.checkWorktreeBase({
          commandId,
          projectId,
          workspaceStrategy: { ...workspace, branch },
        });
      yield* check("werkstatt-baseline");
      const error = yield* check(testCase.requested).pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ThreadLaunchBranchConflictError",
        branch: testCase.requested,
        conflictingBranch: testCase.blocking,
      });
      yield* launches.launch(
        launchInput({ command: commandId, thread: "thread:branch-conflict", workspace }),
      );
      yield* check(testCase.requested);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted send after the project disables the instance", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "ec-send-retry-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const created = yield* launches.launch(
      launchInput({
        command: "command:send:retry-setup",
        thread: "thread:send:retry-after-disable",
      }),
    );

    const sendInput = {
      commandId: CommandId.make("command:send:retry-after-disable"),
      projectId,
      threadId: created.threadId,
      messageId: MessageId.make("message:send:retry-after-disable"),
      text: "Hello again",
      attachments: [],
      mode: "auto" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const first = yield* ThreadMessageIntake.sendToThread(sendInput);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* ThreadMessageIntake.sendToThread(sendInput);
    assert.equal(retry.message.id, first.message.id);

    const fresh = yield* ThreadMessageIntake.sendToThread({
      ...sendInput,
      commandId: CommandId.make("command:send:fresh-after-disable"),
      messageId: MessageId.make("message:send:fresh-after-disable"),
    }).pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect("links the source node_modules into a fresh worktree when setup does not install", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "launch-node-modules-",
    });
    const sourceRoot = path.join(directory, "source");
    const worktreePath = path.join(directory, "worktree");
    yield* fileSystem.makeDirectory(path.join(sourceRoot, "node_modules"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(sourceRoot, "node_modules", "marker.txt"), "v1\n");
    yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
    const harness = makeHarness({
      workspaceRoot: sourceRoot,
      createWorktree: (input) =>
        Effect.succeed({
          worktree: { path: worktreePath, refName: input.newRefName, headSha: "abc" },
        } as never),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:node-modules",
          thread: "thread:launch:node-modules",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.equal(projection.thread.worktreePath, worktreePath);
      const link = path.join(worktreePath, "node_modules");
      assert.equal((yield* fileSystem.lstat(link)).type, "SymbolicLink");
      assert.equal(yield* fileSystem.readFileString(path.join(link, "marker.txt")), "v1\n");
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("skips the node_modules link while an async setup can still install it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "launch-node-modules-async-",
    });
    const sourceRoot = path.join(directory, "source");
    const worktreePath = path.join(directory, "worktree");
    yield* fileSystem.makeDirectory(path.join(sourceRoot, "node_modules"), { recursive: true });
    yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
    const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
    const harness = makeHarness({
      workspaceRoot: sourceRoot,
      createWorktree: (input) =>
        Effect.succeed({
          worktree: { path: worktreePath, refName: input.newRefName, headSha: "abc" },
        } as never),
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: worktreePath,
          completion: Deferred.await(completion),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:node-modules-async",
          thread: "thread:launch:node-modules-async",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.isTrue(
        Option.isNone(
          yield* fileSystem.lstat(path.join(worktreePath, "node_modules")).pipe(Effect.option),
        ),
      );
      yield* Deferred.succeed(completion, { exitCode: 0, durationMs: 1 });
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
