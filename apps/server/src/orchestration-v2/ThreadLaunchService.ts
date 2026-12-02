import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { delegatedRoleFromPrompt } from "@egresscode/shared/delegatedPrompt";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { isAbsolutePath, isNetworkPath, isWindowsAbsolutePath } from "@egresscode/shared/path";
import {
  CommandId,
  type ChatAttachment,
  type MessageId,
  type NodeId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ThreadProjection,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  type Project,
  ProjectId,
  type RunId,
  type RuntimeMode,
  type ScheduledTaskId,
  TextGenerationError,
  ThreadId,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  buildDelegatedWorktreeBranchName,
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  formatGeneratedBranchName,
  isTemporaryWorktreeBranch,
} from "@egresscode/shared/git";

import {
  createDelegatedWorktreeWithRetry,
  extractDelegatedTaskTextForSlug,
  guardDelegatedWorktreeBranchRef,
  isDelegatedWorktreeBranchRef,
  stripRecordedDelegatedHandoff,
} from "../mcp/delegatedWorktree.ts";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import {
  captureDelegatedTaskGitBaseline,
  DelegatedTaskGitBaseline,
  GitReceiptError,
  matchesGitReceiptRootDirectory,
  verifyDelegatedTaskExistingWorktree,
} from "../mcp/delegatedTaskReceiptGitState.ts";
import {
  recordThreadMarketplaceScope,
  type ThreadMarketplaceScope,
} from "../mcp/marketplaceMcpScope.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { parseGitCloneProgressLine } from "../project/gitCloneProgress.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type TeamDelegatedTaskContext,
  type TeamScratchpadScope,
  hasSavedReceiptPatch,
  listTeamCompletionReceiptRecords,
  readTeamDelegatedTaskBudgetHistory,
  readTeamDelegatedTaskContext,
  recordTeamDelegatedTaskContext,
  resolveTeamThreadId,
  resolveTeamThreadIdFromLookup,
  teamScratchpadScope,
  withTeamDelegatedTaskRegistration,
} from "../teamScratchpadStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { linkWorktreeNodeModules } from "../workspace/worktreeNodeModules.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import type * as Orchestrator from "./Orchestrator.ts";
import {
  DraftLaunchMessageContext,
  LessonRootBindingContext,
  PreparedWorktreeContext,
  VerifiedReleaseCheckout,
  WorktreeBindingProject,
} from "./Orchestrator.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

import { makeProviderFailure } from "@egresscode/provider-core/server/failure";
import { randomUuidV4 } from "@egresscode/provider-core/server/randomUuid";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export { LessonRootBindingContext };

// The agent waits for its branch name; a rate-limited provider would hold it for minutes.
const BRANCH_NAME_TIMEOUT = "20 seconds";

export type ThreadLaunchWorkspaceStrategy =
  | {
      readonly type: "root";
      readonly branch?: string | undefined;
      readonly root?: string | undefined;
    }
  | {
      readonly type: "existing_worktree";
      readonly worktreePath: string;
      readonly branch?: string | undefined;
    }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly branch?: string | undefined;
      readonly startFromOrigin?: boolean | undefined;
      readonly root?: string | undefined;
    };

export interface ThreadLaunchInitialMessage {
  readonly messageId?: MessageId;
  readonly teamSlot?: import("@egresscode/contracts").AgentTeamSlot | null | undefined;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: import("@egresscode/contracts").OrchestrationMessageContext | undefined;
}

export interface ThreadLaunchInput {
  readonly commandId: CommandId;
  readonly threadId?: ThreadId;
  readonly reuseExistingThread?: boolean;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly generateTitle?: boolean;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly workspaceStrategy: ThreadLaunchWorkspaceStrategy;
  readonly initialMessage?: ThreadLaunchInitialMessage;
  readonly importedNativeThread?: {
    readonly ref: {
      readonly driver: ProviderDriverKind;
      readonly nativeId: string;
      readonly strength: "strong";
    };
    readonly metadata?: OrchestrationV2ProviderThreadNativeMetadata;
  };
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  /** The linked environment this launch is for, if one asked for it. */
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  /** The parent there, when that environment's agent delegated this as a task. */
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom;
  readonly marketplaceScope?: ThreadMarketplaceScope | undefined;
}

function isAbsoluteLaunchDirectory(directory: string, separator: string) {
  return isAbsolutePath(directory) || (separator === "\\" && isNetworkPath(directory));
}

function selectLaunchDirectory(candidates: readonly string[], requested: string, windows: boolean) {
  const exact = candidates.find((candidate) => candidate === requested);
  if (exact !== undefined) return exact;
  const directoryKey = (path: string) => {
    if (!windows) return path.startsWith("/") ? path.replace(/\/+$/, "") || "/" : undefined;
    const folded = path.replaceAll("/", "\\").toLowerCase();
    if (!isWindowsAbsolutePath(folded)) return undefined;
    return /^[a-z]:\\+$/.test(folded) ? folded.slice(0, 3) : folded.replace(/\\+$/, "");
  };
  const key = directoryKey(requested);
  if (key === undefined) return undefined;
  return candidates.find((candidate) => directoryKey(candidate) === key);
}

export const selectProjectWorktree = Effect.fn("ThreadLaunchService.selectProjectWorktree")(
  function* (workspaceRoot: string, requested: string) {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fileSystem = yield* FileSystem.FileSystem;
    const listed = yield* git.listWorktreePaths(workspaceRoot);
    const windows = (yield* HostProcess.Platform) === "win32";
    const direct = selectLaunchDirectory(listed, requested, windows);
    if (direct !== undefined) return direct;
    for (const path of listed) {
      const real = yield* fileSystem.realPath(path).pipe(Effect.option);
      if (
        Option.isSome(real) &&
        selectLaunchDirectory([real.value], requested, windows) !== undefined
      )
        return real.value;
    }
    return undefined;
  },
);

export const selectRegisteredWorktree = Effect.fn("ThreadLaunchService.selectRegisteredWorktree")(
  function* (project: Project, requested: string) {
    const select = (repository: string) =>
      selectProjectWorktree(repository, requested).pipe(Effect.orElseSucceed(() => undefined));
    const primary = yield* select(project.workspaceRoot);
    if (primary !== undefined) return primary;
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    const { additionalWorkspaceRoots } = resolveProjectSettings(
      settings,
      project.id,
      project,
    ).settings;
    const windows = (yield* HostProcess.Platform) === "win32";
    for (const root of additionalWorkspaceRoots) {
      if (!isAbsoluteLaunchDirectory(root, windows ? "\\" : "/") || root === project.workspaceRoot)
        continue;
      const selected = yield* select(root);
      if (selected !== undefined) return selected;
    }
    return undefined;
  },
);

type PreparationInput = Pick<
  ThreadLaunchInput,
  "commandId" | "projectId" | "workspaceStrategy" | "initialMessage"
> & {
  readonly reusedWorktree?: { readonly baseRef: string; readonly sourceRoot?: string | undefined };
  readonly receiptTask?: {
    readonly id: NodeId;
    readonly ownerThreadId: ThreadId;
    readonly workspace: "root" | "worktree" | "existing_worktree";
  };
  readonly worktreeBindingProjectId?: ProjectId;
  readonly delegatedBranchBase?: string | undefined;
  readonly requireRecordedBaseCommit?: boolean | undefined;
};

export interface ThreadLaunchPreparationInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

export interface ThreadLaunchResult {
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection;
  /** The launch's last write (the initial message, else the thread claim) was accepted before this call. */
  readonly resumed: boolean;
  readonly sequence?: number;
}

const sameReceiptBaselineEntries = Schema.toEquivalence(DelegatedTaskGitBaseline.fields.entries);
const sameReceiptBaselineIgnored = (
  left: DelegatedTaskGitBaseline["ignored"],
  right: DelegatedTaskGitBaseline["ignored"],
): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.length === right.length && left.every((entry, index) => entry === right[index]);

export class ThreadLaunchError extends Schema.TaggedError<ThreadLaunchError>()(
  "ThreadLaunchError",
  {
    operation: Schema.Literals([
      "resolve-project",
      "resolve-workspace-root",
      "read-receipt",
      "generate-metadata",
      "provision-worktree",
      "run-setup-script",
      "create-thread",
      "update-thread",
      "dispatch-message",
      "release-run",
      "fail-run",
    ]),
    commandId: CommandId,
    projectId: ProjectId,
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread launch ${this.commandId} failed during ${this.operation}.`;
  }
}

export class ThreadLaunchBaseRefError extends Schema.TaggedError<ThreadLaunchBaseRefError>()(
  "ThreadLaunchBaseRefError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
    baseRef: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Base ref "${this.baseRef}" does not resolve to a commit in project "${this.projectTitle}" (${this.workspaceRoot}).`;
  }
}

export class ThreadLaunchBranchExistsError extends Schema.TaggedError<ThreadLaunchBranchExistsError>()(
  "ThreadLaunchBranchExistsError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" already exists in project "${this.projectTitle}".`;
  }
}

export class ThreadLaunchBranchConflictError extends Schema.TaggedError<ThreadLaunchBranchConflictError>()(
  "ThreadLaunchBranchConflictError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
    conflictingBranch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" cannot be created in project "${this.projectTitle}": branch "${this.conflictingBranch}" exists.`;
  }
}

export class ThreadLaunchNotRepositoryError extends Schema.TaggedError<ThreadLaunchNotRepositoryError>()(
  "ThreadLaunchNotRepositoryError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Project "${this.projectTitle}" (${this.workspaceRoot}) is not a Git repository.`;
  }
}

export class ThreadLaunchService extends Context.Service<
  ThreadLaunchService,
  {
    readonly launch: (
      input: ThreadLaunchInput,
    ) => Effect.Effect<
      ThreadLaunchResult,
      ThreadLaunchError | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    /** Check a new worktree's base ref and branch name before creation for early errors; launch otherwise accepts and reports these failures inside the thread. */
    readonly checkWorktreeBase: (
      input: Pick<ThreadLaunchInput, "projectId" | "workspaceStrategy"> & {
        /** Skips the check when this launch was already accepted, so its retry replays. */
        readonly commandId?: CommandId;
      },
    ) => Effect.Effect<
      void,
      | ThreadLaunchBaseRefError
      | ThreadLaunchBranchExistsError
      | ThreadLaunchBranchConflictError
      | ThreadLaunchNotRepositoryError
    >;
    /** True only when the project's folder is known not to be a Git repository. */
    readonly isNonGitProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly retryPreparation: (
      input: ThreadLaunchPreparationInput,
    ) => Effect.Effect<
      Orchestrator.OrchestratorV2DispatchResult,
      | Orchestrator.OrchestratorV2Error
      | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    readonly prepareRun: (input: ThreadLaunchPreparationInput) => Effect.Effect<void>;
  }
>()("ec/orchestration-v2/ThreadLaunchService") {}

const isThreadLaunchError = Schema.is(ThreadLaunchError);

function failureDetail(error: unknown): string {
  if (isThreadLaunchError(error)) {
    const cause = error.cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    return `Workspace preparation failed during ${error.operation.replaceAll("-", " ")}: ${detail}`;
  }
  return `Workspace preparation failed: ${error instanceof Error ? error.message : String(error)}`;
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const cloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const terminals = yield* TerminalManager.TerminalManager;
  const git = yield* GitWorkflow.GitWorkflowService;
  const worktrees = yield* GitVcsDriver.GitVcsDriver;
  const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  // A project-folder launch that names no branch records the folder's checkout, as the composer does.
  const launchBranch = (strategy: ThreadLaunchWorkspaceStrategy, workspaceRoot: string) =>
    strategy.type === "root" && strategy.branch === undefined
      ? git.currentBranch(workspaceRoot).pipe(Effect.orElseSucceed(() => null))
      : Effect.succeed(strategy.branch ?? null);
  const preparationScope = yield* Scope.make("sequential");
  const scheduledLaunches = yield* Ref.make<ReadonlyMap<string, Deferred.Deferred<void>>>(
    new Map(),
  );
  yield* Effect.addFinalizer(() => Scope.close(preparationScope, Exit.void));

  const mapError =
    (
      input: Pick<PreparationInput, "commandId" | "projectId">,
      operation: ThreadLaunchError["operation"],
      threadId?: ThreadId,
    ) =>
    (cause: unknown) =>
      new ThreadLaunchError({
        operation,
        commandId: input.commandId,
        projectId: input.projectId,
        ...(threadId === undefined ? {} : { threadId }),
        cause,
      });

  const recordBranchRenameFailure = Effect.fn("ThreadLaunchService.recordBranchRenameFailure")(
    function* (threadId: ThreadId, runId: RunId, branch: string, cause: Cause.Cause<unknown>) {
      const error = Cause.squash(cause);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: "branch-rename" }),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position, after the run's existing items.
              ordinal: 0,
              status: "completed",
              title: "Branch not renamed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: `Could not rename the worktree branch, so it stays ${branch}. ${error instanceof Error ? error.message : String(error)}`,
            },
          },
        ],
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the branch rename failure", { cause }),
    ),
  );

  const readReceipt = (input: ThreadLaunchInput, commandId: CommandId) =>
    receipts
      .getByCommandId(commandId)
      .pipe(Effect.mapError(mapError(input, "read-receipt", input.threadId)));

  const validateReusableThread = Effect.fn("ThreadLaunchService.validateReusableThread")(function* (
    input: ThreadLaunchInput,
    threadId: ThreadId,
  ) {
    const projection = yield* threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
    if (
      projection.thread.projectId !== input.projectId ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      (yield* threads
        .getMessageCount(threadId)
        .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))) > 0 ||
      projection.runs.length > 0
    ) {
      return yield* mapError(
        input,
        "update-thread",
        threadId,
      )("Only an empty active thread in the target project can change workspace during launch.");
    }
  });

  const checkWorktreeBase: ThreadLaunchService["Service"]["checkWorktreeBase"] = Effect.fn(
    "ThreadLaunchService.checkWorktreeBase",
  )(function* (input) {
    const strategy = input.workspaceStrategy;
    if (strategy.type !== "worktree") return;
    const commandId = input.commandId;
    const [isScratch, receipt, projectOption] = yield* Effect.all(
      [
        managedFolders.isScratchProject(input.projectId),
        commandId === undefined
          ? Effect.succeedNone
          : receipts.getByCommandId(commandId).pipe(Effect.orElseSucceed(() => Option.none())),
        projects.getById(input.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
      ],
      { concurrency: "unbounded" },
    );
    // launch() turns a Scratch worktree request into a root launch.
    if (isScratch) return;
    if (Option.isSome(receipt) && receipt.value.status === "accepted") return;
    const project = Option.getOrUndefined(projectOption);
    if (project === undefined) return;
    // Honor a bound workspace root for the git pre-checks; the launch itself
    // validates the root against the project's allowed roots before any write.
    const boundRoot = strategy.root;
    let cwd = project.workspaceRoot;
    if (boundRoot !== undefined && isAbsoluteLaunchDirectory(boundRoot, path.sep)) {
      const additionalRoots = yield* serverSettings.getSettings.pipe(
        Effect.map(
          (settings) =>
            resolveProjectSettings(settings, input.projectId, project).settings
              .additionalWorkspaceRoots,
        ),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      cwd =
        selectLaunchDirectory(
          [project.workspaceRoot, ...additionalRoots],
          boundRoot,
          path.sep === "\\",
        ) ?? cwd;
    }
    const { baseRef, branch } = strategy;
    // Errors keep their order below: missing repository, then base ref, then branch exists or conflicts.
    const [repositoryRoot, hasBaseCommit, localBranches] = yield* Effect.all(
      [
        git.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => undefined)),
        // `:/text` is a commit search, which cannot be asked for a commit type.
        baseRef.startsWith(":")
          ? Effect.succeed(true)
          : // `git worktree add` reads `-` as the previous checkout.
            git
              .hasCommit({ cwd, refName: baseRef === "-" ? "@{-1}" : baseRef })
              .pipe(Effect.orElseSucceed(() => true)),
        branch !== undefined
          ? git
              .listLocalBranchNames(cwd)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          : Effect.succeed<ReadonlyArray<string>>([]),
      ],
      { concurrency: "unbounded" },
    );
    if (repositoryRoot === null)
      return yield* new ThreadLaunchNotRepositoryError({
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: cwd,
      });
    const baseResolves =
      hasBaseCommit ||
      (yield* Effect.gen(function* () {
        if (strategy.startFromOrigin === true) {
          const remote = yield* git.resolveWorktreeBaseRemote({ cwd, refName: baseRef });
          // The remote may have deleted the branch; ask it rather than trusting the name.
          if (
            remote !== null &&
            (yield* git.fetchWorktreeBaseCommit({ cwd, refName: baseRef, remote })) !== null
          )
            return true;
        }
        // git worktree add accepts remote-tracking branches; let Git decide when any matching ref exists.
        if (yield* git.hasRefNamed({ cwd, refName: baseRef })) return true;
        return !(yield* git.hasCommit({ cwd, refName: "HEAD" }));
      }).pipe(Effect.orElseSucceed(() => true)));
    if (!baseResolves)
      return yield* new ThreadLaunchBaseRefError({
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: project.workspaceRoot,
        baseRef,
      });
    if (branch === undefined) return;
    if (localBranches.includes(branch))
      return yield* new ThreadLaunchBranchExistsError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
      });
    // Provisioning flattens temporary names that collide, so only explicit names are refused.
    if (isTemporaryWorktreeBranch(branch)) return;
    const conflictingBranch = localBranches.find(
      (existing) => existing.startsWith(`${branch}/`) || branch.startsWith(`${existing}/`),
    );
    if (conflictingBranch !== undefined)
      return yield* new ThreadLaunchBranchConflictError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
        conflictingBranch,
      });
  });

  const isNonGitProject: ThreadLaunchService["Service"]["isNonGitProject"] = Effect.fn(
    "ThreadLaunchService.isNonGitProject",
  )(function* (projectId) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return false;
    // Unlike `git.repositoryRoot`, this fails on a repository Git cannot read, which is not "no repository".
    return yield* checkpointStore.isGitRepository(project.value.workspaceRoot).pipe(
      Effect.map((isRepository) => !isRepository),
      Effect.orElseSucceed(() => false),
    );
  });

  /**
   * A recorded worktree strategy can outlive the ref it names: tasks saved before
   * the base followed the repo's default branch kept `"main"`, and a base branch
   * can be deleted after it was recorded. Re-base on the remote's default branch,
   * then on the checked-out commit, instead of failing every launch.
   */
  const worktreeFallbackBase = Effect.fn("ThreadLaunchService.worktreeFallbackBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (remoteName !== null) {
      const defaultBranch = yield* git.resolveDefaultBranchName(cwd, remoteName);
      if (defaultBranch !== null) {
        // Fetch freshens the default branch the way the recorded base would have been.
        const remoteBase = yield* git
          .fetchWorktreeBaseCommit({
            cwd,
            refName: defaultBranch,
            remote: { remoteName, branchName: defaultBranch },
          })
          .pipe(
            Effect.map((base) => ({ fetchFailed: false as const, base })),
            Effect.orElseSucceed(() => ({ fetchFailed: true as const, base: null })),
          );
        if (remoteBase.base !== null) {
          return {
            startRef: remoteBase.base.commitSha,
            baseRefName: `refs/remotes/${remoteBase.base.remoteRefName}`,
          };
        }
        // A completed fetch that found no branch means the branch is gone and its
        // tracking ref is stale; only a failed fetch can fall back to it.
        if (remoteBase.fetchFailed) {
          const trackingRef = `refs/remotes/${remoteName}/${defaultBranch}`;
          if (yield* git.hasCommit({ cwd, refName: trackingRef })) {
            return { startRef: trackingRef, baseRefName: trackingRef };
          }
        }
      }
    }
    const currentBranch = yield* git.currentBranch(cwd);
    if (currentBranch !== null) {
      return { startRef: currentBranch, baseRefName: currentBranch };
    }
    return (yield* git.hasCommit({ cwd, refName: "HEAD" }))
      ? { startRef: "HEAD", baseRefName: "HEAD" }
      : null;
  });

  const selectProjectRoot = Effect.fn("ThreadLaunchService.selectProjectRoot")(function* (
    project: Project,
    requested: string | undefined,
    input: PreparationInput,
    threadId: ThreadId,
  ) {
    if (requested === undefined || requested === project.workspaceRoot)
      return project.workspaceRoot;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(mapError(input, "resolve-workspace-root", threadId)),
    );
    const configured = resolveProjectSettings(settings, input.projectId, project).settings
      .additionalWorkspaceRoots;
    const selected = selectLaunchDirectory(
      [project.workspaceRoot, ...configured],
      requested,
      path.sep === "\\",
    );
    if (selected !== undefined && isAbsoluteLaunchDirectory(selected, path.sep)) return selected;
    return yield* mapError(
      input,
      "resolve-workspace-root",
      threadId,
    )(`Workspace root "${requested}" is not an allowed project root.`);
  });

  const prepareInBackground = Effect.fn("ThreadLaunchService.prepareInBackground")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
  ) {
    const projectBase = yield* projects.getById(input.projectId).pipe(
      Effect.mapError(mapError(input, "resolve-project", threadId)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(mapError(input, "resolve-project", threadId)("Project no longer exists.")),
          onSome: Effect.succeed,
        }),
      ),
    );

    // A bound workspace root (multi-root) must be the project's primary root
    // or one of its configured additionalWorkspaceRoots — anything else is refused.
    const boundRoot =
      input.workspaceStrategy.type === "root" || input.workspaceStrategy.type === "worktree"
        ? input.workspaceStrategy.root
        : input.reusedWorktree?.sourceRoot;
    const workspaceRoot = yield* selectProjectRoot(projectBase, boundRoot, input, threadId);
    const project =
      workspaceRoot === projectBase.workspaceRoot ? projectBase : { ...projectBase, workspaceRoot };

    const withReceiptContext = Effect.fn("ThreadLaunchService.withReceiptContext")(function* <
      A,
      E,
      R,
    >(
      action: (
        scope: TeamScratchpadScope,
        context: TeamDelegatedTaskContext,
      ) => Effect.Effect<A, E, R>,
    ) {
      const task = input.receiptTask;
      if (task === undefined) return undefined;
      const required = task.workspace !== "root";
      const missing = new GitReceiptError({
        message: "The delegated Git receipt context is missing or incomplete.",
      });
      if (Option.isNone(configOption)) {
        if (required) return yield* missing;
        return undefined;
      }
      const teamThreadId = yield* resolveTeamThreadId(task.ownerThreadId, { strict: true }).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      );
      if (teamThreadId === null) {
        if (required) return yield* missing;
        return undefined;
      }
      return yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(teamThreadId);
        return yield* withTeamDelegatedTaskRegistration(
          scope,
          Effect.gen(function* () {
            const history = required ? yield* readTeamDelegatedTaskBudgetHistory(scope) : undefined;
            const context =
              history !== undefined
                ? history.find((candidate) => candidate.taskId === task.id)
                : yield* readTeamDelegatedTaskContext(scope, task.id);
            if (context?.childThreadId !== threadId) {
              if (required) return yield* missing;
              return undefined;
            }
            if (context.receiptGitBaseline?.state === "aborted_before_release") {
              return yield* missing;
            }
            let needsBaseline = required;
            if (context.resumedFromTaskId !== undefined) {
              const source = (history ?? (yield* readTeamDelegatedTaskBudgetHistory(scope))).find(
                (candidate) => candidate.taskId === context.resumedFromTaskId,
              );
              const sourceBaseline = source?.receiptGitBaseline;
              const sourceIdentity = source?.receiptWorktree;
              if (sourceBaseline?.state === "aborted_before_release") {
                return yield* missing;
              }
              const receipts = yield* listTeamCompletionReceiptRecords(scope, {
                strict: true,
              }).pipe(Effect.mapError(() => missing));
              const managedSource =
                sourceBaseline !== undefined ||
                sourceIdentity !== undefined ||
                (source === undefined &&
                  receipts.some(
                    (record) =>
                      record.receipt.taskId === context.resumedFromTaskId &&
                      hasSavedReceiptPatch(record),
                  ));
              needsBaseline =
                task.workspace === "worktree" ||
                managedSource ||
                context.receiptGitBaseline !== undefined ||
                context.receiptWorktree !== undefined;
              if (managedSource && task.workspace !== "worktree") {
                const baseline = context.receiptGitBaseline;
                const identity = context.receiptWorktree;
                const expectedIdentity =
                  sourceIdentity ??
                  (sourceBaseline?.state === "captured" ? sourceBaseline : undefined);
                if (
                  task.workspace !== "existing_worktree" ||
                  identity === undefined ||
                  expectedIdentity === undefined ||
                  identity.directoryIdentity !== expectedIdentity.directoryIdentity ||
                  path.relative(identity.gitDir, expectedIdentity.gitDir) !== "" ||
                  path.relative(identity.root, expectedIdentity.root) !== "" ||
                  path.relative(identity.commonDir, expectedIdentity.commonDir) !== "" ||
                  (sourceBaseline?.state === "read_only" && baseline?.state !== "read_only") ||
                  (sourceBaseline?.state === "captured" &&
                    (baseline?.state !== "captured" ||
                      baseline.directoryIdentity !== sourceBaseline.directoryIdentity ||
                      baseline.head !== sourceBaseline.head ||
                      baseline.ignoredTruncated !== sourceBaseline.ignoredTruncated ||
                      !sameReceiptBaselineIgnored(baseline.ignored, sourceBaseline.ignored) ||
                      !sameReceiptBaselineEntries(baseline.entries, sourceBaseline.entries) ||
                      path.relative(baseline.root, sourceBaseline.root) !== "" ||
                      path.relative(baseline.gitDir, sourceBaseline.gitDir) !== "" ||
                      path.relative(baseline.commonDir, sourceBaseline.commonDir) !== ""))
                )
                  return yield* missing;
              }
            }
            if (
              needsBaseline &&
              (context.receiptGitBaseline === undefined ||
                (task.workspace === "existing_worktree" && context.receiptWorktree === undefined))
            )
              return yield* missing;
            return yield* action(scope, context);
          }),
        );
      }).pipe(
        Effect.provideService(ServerConfig.ServerConfig, configOption.value),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    });

    const markDelegatedReceiptAbortedBeforeRelease = Effect.gen(function* () {
      const task = input.receiptTask;
      if (task === undefined || Option.isNone(configOption)) return;
      const teamThreadId = yield* resolveTeamThreadId(task.ownerThreadId, { strict: true }).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (teamThreadId === null) return;
      return yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(teamThreadId);
        yield* withTeamDelegatedTaskRegistration(
          scope,
          Effect.gen(function* () {
            const context = yield* readTeamDelegatedTaskContext(scope, task.id);
            if (
              context?.childThreadId !== threadId ||
              context.receiptSealed === true ||
              (context.receiptGitBaseline?.state !== "pending" &&
                context.receiptGitBaseline?.state !== "captured")
            ) {
              return;
            }
            yield* recordTeamDelegatedTaskContext(scope, {
              ...context,
              receiptGitBaseline: { state: "aborted_before_release" },
            });
          }),
        );
      }).pipe(
        Effect.provideService(ServerConfig.ServerConfig, configOption.value),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Unable to mark failed pre-release receipt baseline as aborted", {
          threadId,
          cause,
        }),
      ),
    );

    const reused = input.reusedWorktree;
    const tracked = input.workspaceStrategy.type === "worktree" || reused !== undefined;
    let createdWorktreePath: string | null = null;
    let createdBranch: string | null = null;
    let setupTerminalId: string | null = null;
    const resumedDestination =
      reused !== undefined &&
      input.worktreeBindingProjectId === project.id &&
      input.workspaceStrategy.type === "existing_worktree"
        ? input.workspaceStrategy
        : undefined;
    const checkoutMatches = Effect.fn("ThreadLaunchService.checkoutMatches")(function* (
      root: string,
      branch: string,
    ) {
      const listed = yield* worktrees.listWorktreePaths(workspaceRoot);
      if (path.sep === "\\" && isNetworkPath(root)) return false;
      const windowsDrive = path.sep === "\\" && /^[a-z]:[\\/]/i.test(root);
      const spelling = (entry: string) =>
        windowsDrive ? entry.replaceAll("\\", "/").toLowerCase() : entry;
      const key = spelling(root);
      const candidates = listed.filter((entry) => spelling(entry) === key);
      const candidate = candidates[0];
      if (!listed[0] || spelling(listed[0]) === key || candidates.length !== 1 || !candidate)
        return false;

      // On Windows, case folding only identifies candidates, including on case-sensitive volumes.
      const canonical = windowsDrive ? yield* fileSystem.realPath(root) : root;
      if (
        windowsDrive &&
        (isNetworkPath(canonical) || (yield* fileSystem.realPath(candidate)) !== canonical)
      )
        return false;
      const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
      const owner = yield* worktrees.execute({
        operation: "ThreadLaunchService.checkoutRepository",
        cwd: workspaceRoot,
        args,
      });
      if (
        owner.exitCode !== 0 ||
        owner.stdoutTruncated ||
        owner.stdout.length <= 1 ||
        !owner.stdout.endsWith("\n")
      )
        return false;
      const checkout = yield* worktrees.execute({
        operation: "ThreadLaunchService.checkoutRoot",
        cwd: root,
        args: [...args, "--show-toplevel"],
      });
      if (
        checkout.exitCode !== 0 ||
        checkout.stdoutTruncated ||
        !checkout.stdout.startsWith(owner.stdout) ||
        !checkout.stdout.endsWith("\n")
      )
        return false;
      const topLevel = checkout.stdout.slice(owner.stdout.length, -1);
      if (
        spelling(topLevel) !== key ||
        (windowsDrive && (yield* fileSystem.realPath(topLevel)) !== canonical)
      )
        return false;
      const ref = yield* worktrees.execute({
        operation: "ThreadLaunchService.checkoutBranch",
        cwd: root,
        args: ["symbolic-ref", "--quiet", "HEAD"],
      });
      return ref.exitCode === 0 && !ref.stdoutTruncated && ref.stdout === `refs/heads/${branch}\n`;
    });
    const verifyCheckout = (root: string, branch: string) =>
      checkoutMatches(root, branch).pipe(
        Effect.mapError(mapError(input, "update-thread", threadId)),
        Effect.flatMap((matches) =>
          matches
            ? Effect.void
            : Effect.fail(
                mapError(
                  input,
                  "update-thread",
                  threadId,
                )("Git no longer confirms the recorded checkout."),
              ),
        ),
      );
    let workspaceRecorded = resumedDestination !== undefined;
    let runReleased = false;
    let startedWithPendingBaseline = false;
    let setupStarted = false;
    let existingReceiptWorktree: TeamDelegatedTaskContext["receiptWorktree"] | undefined;
    // Stop background renames before forgetting worktrees; completed renames record them again.
    let branchRename: Fiber.Fiber<unknown> | null = null;
    if (input.workspaceStrategy.type === "worktree") {
      yield* setupTracker.begin({
        threadId,
        branch: input.delegatedBranchBase ?? input.workspaceStrategy.branch ?? null,
        baseRef: input.workspaceStrategy.baseRef,
        stages: ["fetch", "checkout", "submodules", "setup-script", "agent"],
        fiber: yield* Effect.fiber,
      });
    } else if (reused !== undefined) {
      yield* setupTracker.begin({
        threadId,
        branch: input.workspaceStrategy.branch ?? null,
        baseRef: reused.baseRef,
        stages: ["setup-script", "agent"],
        fiber: yield* Effect.fiber,
      });
    }
    yield* Effect.gen(function* () {
      const initialMessage = input.initialMessage;
      const receiptContext = yield* withReceiptContext((_, context) =>
        Effect.succeed({
          receiptWorktree: context.receiptWorktree,
          startedPending: context.receiptGitBaseline?.state === "pending",
        }),
      ).pipe(Effect.mapError(mapError(input, "release-run", threadId)));
      startedWithPendingBaseline = receiptContext?.startedPending === true;
      const receiptWorktree = receiptContext?.receiptWorktree;
      existingReceiptWorktree =
        input.workspaceStrategy.type === "existing_worktree" ? receiptWorktree : undefined;
      if (
        existingReceiptWorktree !== undefined &&
        input.workspaceStrategy.type === "existing_worktree"
      ) {
        yield* verifyDelegatedTaskExistingWorktree(
          worktrees.execute,
          input.workspaceStrategy.worktreePath,
          existingReceiptWorktree,
        ).pipe(Effect.mapError(mapError(input, "release-run", threadId)));
      }
      const generateBranchNameFor = Effect.fn("ThreadLaunchService.generateBranchNameFor")(
        function* (cwd: string, message: ThreadLaunchInitialMessage) {
          const settings = resolveProjectSettings(
            yield* serverSettings.getSettings,
            input.projectId,
          ).settings;
          const modelSelection =
            settings.sourceControlWriterModelSelection === null
              ? settings.textGenerationModelSelection
              : ServerSettings.resolveSourceControlWriterModelSelection(
                  settings,
                  yield* providerRegistry.getProviders,
                  input.projectId,
                );
          return yield* textGeneration
            .generateBranchName({
              naming: {
                mode: settings.branchNamingMode,
                prefix: settings.branchNamePrefix,
                instructions: settings.branchNameInstructions,
              },
              cwd,
              message: message.text,
              attachments: message.attachments,
              ...(message.context ? { context: message.context } : {}),
              modelSelection,
              projectId: input.projectId,
            })
            .pipe(
              Effect.timeoutOrElse({
                duration: BRANCH_NAME_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    new TextGenerationError({
                      operation: "generateBranchName",
                      detail: `Timed out after ${BRANCH_NAME_TIMEOUT}.`,
                    }),
                  ),
              }),
              Effect.map((result) => ({
                branch: result.branch,
                exactName: settings.branchNamingMode === "custom",
              })),
            );
        },
      );

      const requestedBranch = input.workspaceStrategy.branch;
      const delegatedBranchBase =
        input.workspaceStrategy.type === "worktree" ? input.delegatedBranchBase : undefined;
      const generatedTemporaryBranch =
        input.workspaceStrategy.type === "worktree" &&
        requestedBranch === undefined &&
        delegatedBranchBase === undefined;
      let branch: string | null;
      if (generatedTemporaryBranch) {
        const uuid = yield* randomUuidV4;
        branch = buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""));
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.map((settings) => resolveProjectSettings(settings, input.projectId).settings),
          Effect.orElseSucceed(() => null),
        );
        if (settings?.branchNamingMode === "static") {
          branch = formatGeneratedBranchName(branch.slice(-8), {
            mode: "static",
            prefix: settings.branchNamePrefix,
            instructions: "",
          });
        }
      } else if (delegatedBranchBase !== undefined) {
        branch = delegatedBranchBase;
      } else {
        branch = yield* launchBranch(input.workspaceStrategy, project.workspaceRoot);
      }
      let worktreePath =
        input.workspaceStrategy.type === "existing_worktree"
          ? input.workspaceStrategy.worktreePath
          : null;
      if (input.workspaceStrategy.type === "worktree") {
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.progress",
              commandId: CommandId.make(`${input.commandId}:progress:worktree`),
              threadId,
              runId,
              phase: "worktree",
            })
            .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        }
        const requestedBaseRef = input.workspaceStrategy.baseRef;
        let startRef = requestedBaseRef;
        let baseRefName = requestedBaseRef;
        const verifyPinnedCommit = (oid: string) =>
          worktrees
            .execute({
              operation: "ThreadLaunchService.verifyPinnedBaseCommit",
              cwd: project.workspaceRoot,
              args: ["rev-parse", "--verify", "--quiet", "--end-of-options", `${oid}^{commit}`],
              allowNonZeroExit: true,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
        const trimmedBase = requestedBaseRef.trim();
        const localProbe =
          input.requireRecordedBaseCommit === true && /^[0-9a-f]{40,64}$/i.test(trimmedBase)
            ? yield* verifyPinnedCommit(trimmedBase)
            : null;
        const hasLocalCommit =
          localProbe?.exitCode === 0 &&
          localProbe.stdoutTruncated !== true &&
          localProbe.stdout.trim().toLowerCase() === trimmedBase.toLowerCase();
        const remote =
          !hasLocalCommit && input.workspaceStrategy.startFromOrigin === true
            ? yield* git
                .resolveWorktreeBaseRemote({
                  cwd: project.workspaceRoot,
                  refName: input.workspaceStrategy.baseRef,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            : null;
        const failPinnedBase = (cause?: unknown) =>
          Effect.fail(
            mapError(
              input,
              "provision-worktree",
              threadId,
            )(
              new ThreadLaunchBaseRefError({
                projectId: project.id,
                projectTitle: project.title,
                workspaceRoot: project.workspaceRoot,
                baseRef: requestedBaseRef,
                ...(cause === undefined ? {} : { cause }),
              }),
            ),
          );
        const shouldFetch = remote !== null;
        yield* setupTracker.stageStatus(threadId, "fetch", shouldFetch ? "running" : "skipped");
        let fetchedBase = false;
        if (remote !== null) {
          const remoteBase = yield* git
            .fetchWorktreeBaseCommit({
              cwd: project.workspaceRoot,
              refName: input.workspaceStrategy.baseRef,
              remote,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
          if (remoteBase !== null) {
            startRef = remoteBase.commitSha;
            baseRefName = `refs/remotes/${remoteBase.remoteRefName}`;
            fetchedBase = true;
          } else if (input.requireRecordedBaseCommit === true) {
            return yield* failPinnedBase();
          }
        }
        if (shouldFetch) yield* setupTracker.stageStatus(threadId, "fetch", "done");
        if (hasLocalCommit) {
          startRef = localProbe.stdout.trim();
        } else if (input.requireRecordedBaseCommit === true) {
          const pinnedBase = startRef.trim();
          if (pinnedBase.length === 0) {
            return yield* failPinnedBase();
          }
          // Resolve `:/text` searches and `-` (`@{-1}`) to an object ID before peeling to commit.
          const resolvedBaseExpression = pinnedBase === "-" ? "@{-1}" : pinnedBase;
          const resolved = yield* worktrees
            .execute({
              operation: "ThreadLaunchService.resolvePinnedBase",
              cwd: project.workspaceRoot,
              args: [
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                resolvedBaseExpression,
              ],
              allowNonZeroExit: true,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
          const resolvedOid = resolved.stdout.trim();
          if (
            resolved.exitCode !== 0 ||
            resolved.stdoutTruncated === true ||
            !/^[0-9a-f]{40,64}$/i.test(resolvedOid)
          ) {
            return yield* failPinnedBase(resolved.stderr.trim() || undefined);
          }
          const verified = yield* verifyPinnedCommit(resolvedOid);
          const verifiedSha = verified.stdout.trim();
          const expectsExactCommitId = /^[0-9a-f]{40,64}$/i.test(pinnedBase);
          if (
            verified.exitCode !== 0 ||
            verified.stdoutTruncated === true ||
            !/^[0-9a-f]{40,64}$/i.test(verifiedSha) ||
            (expectsExactCommitId && verifiedSha.toLowerCase() !== pinnedBase.toLowerCase())
          ) {
            return yield* failPinnedBase(verified.stderr.trim() || undefined);
          }
          startRef = verifiedSha;
        } else {
          // `:/text` bases are commit searches, not refs; `hasCommit` treats the appended
          // `^{commit}` as part of the pattern (same guard as checkWorktreeBase).
          const recordedBaseResolves =
            fetchedBase ||
            startRef.startsWith(":") ||
            (yield* git
              .hasCommit({
                cwd: project.workspaceRoot,
                // `git worktree add` reads `-` as the previous checkout.
                refName: startRef === "-" ? "@{-1}" : startRef,
              })
              .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId))));
          if (!recordedBaseResolves) {
            const remoteName =
              remote?.remoteName ??
              (yield* git
                .resolvePrimaryRemoteName(project.workspaceRoot)
                .pipe(Effect.orElseSucceed(() => null)));
            const fallback = yield* worktreeFallbackBase(project.workspaceRoot, remoteName).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (fallback !== null) {
              startRef = fallback.startRef;
              baseRefName = fallback.baseRefName;
              yield* setupTracker.update(threadId, (snapshot) => ({
                ...snapshot,
                baseRef: fallback.baseRefName,
              }));
            }
          }
        }
        if (branch !== null && (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))) {
          const parts = branch.split("/");
          for (let depth = 1; depth < parts.length; depth++) {
            if (
              yield* git
                .hasCommit({
                  cwd: project.workspaceRoot,
                  refName: `refs/heads/${parts.slice(0, depth).join("/")}`,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            ) {
              branch = generatedTemporaryBranch
                ? branch.replaceAll("/", "-")
                : flattenTemporaryWorktreeBranchName(branch);
              break;
            }
          }
        }
        yield* setupTracker.stageStatus(threadId, "checkout", "running");
        let submoduleProgressReportedAt = Number.NEGATIVE_INFINITY;
        const buildWorktreeOptions = (
          candidateBranch: string,
        ): Parameters<typeof git.createWorktree>[1] => ({
          retainOnUnclaimedFailure: runId !== null && input.worktreeBindingProjectId === project.id,
          progress: {
            onWorktreeClaimed: (claimedPath) =>
              Effect.sync(() => {
                createdWorktreePath = claimedPath;
                createdBranch = candidateBranch;
              }),
            onCheckoutProgress: (progress) =>
              setupTracker.stage(threadId, "checkout", { percent: progress.percent }),
            onSubmodulesStarted: () =>
              setupTracker
                .stageStatus(threadId, "checkout", "done")
                .pipe(Effect.andThen(setupTracker.stageStatus(threadId, "submodules", "running"))),
            onSubmodulesDisabled: ({ source }) =>
              setupTracker.stageStatus(threadId, "submodules", "skipped", `disabled in ${source}`),
            onSubmoduleLine: (line) => {
              // Paths may contain quotes; git closes the path with "': ".
              const submodulePath = /^\s*Submodule path '(.+)': /.exec(line)?.[1];
              if (submodulePath !== undefined) {
                return setupTracker.stage(threadId, "submodules", { detail: submodulePath });
              }
              if (parseGitCloneProgressLine(line) === null) return Effect.void;
              // Git redraws on every percent; hold the websocket to one update a second.
              return Effect.flatMap(Clock.currentTimeMillis, (now) => {
                if (now - submoduleProgressReportedAt < 1000) return Effect.void;
                submoduleProgressReportedAt = now;
                return setupTracker.stage(threadId, "submodules", {
                  detail: line.trim().replace(/\s+/g, " "),
                });
              });
            },
            onSubmodulesFinished: ({ ok, detail }) =>
              setupTracker.stageStatus(
                threadId,
                "submodules",
                ok ? "done" : "warning",
                ok ? undefined : (detail ?? "submodule checkout failed"),
              ),
          },
        });
        const worktree = yield* (
          delegatedBranchBase !== undefined
            ? createDelegatedWorktreeWithRetry(
                {
                  createWorktree: git.createWorktree,
                  hasCommit: git.hasCommit,
                  execute: worktrees.execute,
                },
                {
                  cwd: project.workspaceRoot,
                  startRef,
                  baseRefName,
                  baseBranch: delegatedBranchBase,
                  path: null,
                  createOptions: buildWorktreeOptions,
                },
              ).pipe(Effect.map((created) => created.worktree))
            : git.createWorktree(
                {
                  cwd: project.workspaceRoot,
                  refName: startRef,
                  newRefName: branch!,
                  baseRefName,
                  path: null,
                },
                buildWorktreeOptions(branch!),
              )
        ).pipe(
          Effect.catchIf(
            (error) => error._tag === "GitCommandError" && error.reason === "ref_not_found",
            (cause) =>
              Effect.fail(
                new ThreadLaunchBaseRefError({
                  projectId: project.id,
                  projectTitle: project.title,
                  workspaceRoot: project.workspaceRoot,
                  baseRef: requestedBaseRef,
                  cause,
                }),
              ),
          ),
          Effect.mapError(mapError(input, "provision-worktree", threadId)),
        );
        worktreePath = worktree.worktree.path;
        branch = worktree.worktree.refName;
        createdWorktreePath = worktreePath;
        createdBranch = branch;
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          worktreePath,
          branch,
          stages: snapshot.stages.map((stage) =>
            stage.id === "submodules" && stage.status === "pending"
              ? { ...stage, status: "skipped", detail: "none" }
              : stage,
          ),
        }));
        yield* setupTracker.stageStatus(threadId, "checkout", "done");
      }

      // Do not rewrite reused worktrees; that could undo the original branch rename.
      if (reused === undefined) {
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${input.commandId}:workspace`),
            threadId,
            branch,
            worktreePath,
          })
          .pipe(
            Effect.provideService(
              PreparedWorktreeContext,
              runId !== null &&
                createdWorktreePath !== null &&
                branch !== null &&
                input.worktreeBindingProjectId === project.id
                ? {
                    projectId: project.id,
                    runId,
                    repository: workspaceRoot,
                    root: createdWorktreePath,
                    branch,
                  }
                : undefined,
            ),
            Effect.mapError(mapError(input, "update-thread", threadId)),
            Effect.tap(() =>
              Effect.sync(() => {
                workspaceRecorded = true;
              }),
            ),
            Effect.uninterruptible,
          );
      }

      if (
        reused === undefined &&
        existingReceiptWorktree === undefined &&
        worktreePath !== null &&
        branch !== null &&
        initialMessage !== undefined &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
      ) {
        const oldBranch = branch;
        const worktreeCwd = worktreePath;
        branchRename = yield* generateBranchNameFor(worktreeCwd, initialMessage).pipe(
          Effect.flatMap(({ branch: newBranch, exactName }) =>
            git
              .renameBranch({
                cwd: worktreeCwd,
                oldBranch,
                newBranch,
                ...(exactName ? { exactName: true } : {}),
              })
              .pipe(
                // Commit the Git result and ownership proof before cancellation can claim cleanup.
                Effect.tap((renamed) => {
                  createdBranch = renamed.branch;
                  return threads
                    .dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`${input.commandId}:branch-rename`),
                      threadId,
                      branch: renamed.branch,
                      worktreePath: worktreeCwd,
                      expectedBranch: oldBranch,
                      expectedWorktreePath: worktreeCwd,
                    })
                    .pipe(
                      Effect.provideService(
                        PreparedWorktreeContext,
                        runId !== null && input.worktreeBindingProjectId === project.id
                          ? {
                              projectId: project.id,
                              runId,
                              repository: workspaceRoot,
                              root: worktreeCwd,
                              branch: renamed.branch,
                            }
                          : undefined,
                      ),
                    );
                }),
                Effect.uninterruptible,
              ),
          ),
          Effect.flatMap((renamed) =>
            Effect.gen(function* () {
              // Update parents first so children inherit names; reread each pass for newly updated descendants.
              const visited = new Set([threadId]);
              while (true) {
                const snapshot = yield* threads.getShellSnapshot({ worktreePath: worktreeCwd });
                const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
                  (thread) => !visited.has(thread.id) && thread.branch === oldBranch,
                );
                if (sharing.length === 0) break;
                for (const thread of sharing) {
                  visited.add(thread.id);
                  yield* threads
                    .dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`${input.commandId}:branch-rename:${thread.id}`),
                      threadId: thread.id,
                      branch: renamed.branch,
                      expectedBranch: oldBranch,
                      expectedWorktreePath: worktreeCwd,
                    })
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Shared thread worktree branch update failed", {
                          threadId: thread.id,
                          cause,
                        }),
                      ),
                    );
                }
              }
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Thread worktree branch rename failed", {
              commandId: input.commandId,
              threadId,
              oldBranch,
              cause,
            }).pipe(
              Effect.andThen(
                runId === null || Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : recordBranchRenameFailure(threadId, runId, oldBranch, cause),
              ),
            ),
          ),
          Effect.forkIn(preparationScope),
        );
      }

      if (runId !== null && worktreePath !== null) {
        yield* threads
          .dispatch({
            type: "prepared-run.progress",
            commandId: CommandId.make(`${input.commandId}:progress:setup`),
            threadId,
            runId,
            phase: "setup",
          })
          .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
      }
      yield* setupTracker.stageStatus(threadId, "setup-script", "running");
      if (resumedDestination && runId !== null) {
        const { thread, runs } = yield* threads
          .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
          .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        const run = runs.find((candidate) => candidate.id === runId);
        if (
          run?.status !== "preparing" ||
          run.worktreeBindingProjectId !== project.id ||
          thread.projectId !== project.id ||
          run.preparedWorktreeRepository !== workspaceRoot ||
          run.preparedWorktreeRoot !== resumedDestination.worktreePath ||
          thread.worktreePath !== run.preparedWorktreeRoot ||
          run.preparedWorktreeBranch === undefined ||
          run.preparedWorktreeBranch !== resumedDestination.branch ||
          thread.branch !== run.preparedWorktreeBranch
        )
          return yield* mapError(
            input,
            "update-thread",
            threadId,
          )("Recorded checkout no longer matches the thread.");
        yield* verifyCheckout(run.preparedWorktreeRoot, run.preparedWorktreeBranch);
      }
      const setup =
        worktreePath === null || existingReceiptWorktree !== undefined
          ? ({ status: "no-script" } as const)
          : yield* Effect.gen(function* () {
              setupStarted = true;
              const result = yield* setupScripts
                .runForThread({
                  threadId,
                  projectId: input.projectId,
                  projectCwd: project.workspaceRoot,
                  worktreePath,
                  ...(tracked
                    ? {
                        observeCompletion: {
                          onOutputLine: (line: string) =>
                            setupTracker.appendTail(threadId, "setup-script", line),
                        },
                      }
                    : {}),
                  project: {
                    id: project.id,
                    workspaceRoot: project.workspaceRoot,
                    scripts: project.scripts,
                  },
                })
                .pipe(Effect.mapError(mapError(input, "run-setup-script", threadId)));
              if (result.status === "no-script") {
                setupStarted = false;
              }
              return result;
            });

      let awaitAsyncSetup = Effect.void;
      if (setup.status === "started") {
        setupTerminalId = setup.terminalId;
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          setupScript: {
            name: setup.scriptName,
            command: setup.scriptCommand,
            terminalId: setup.terminalId,
          },
        }));
        if (setup.completion) {
          const awaitCompletion = Effect.gen(function* () {
            const completion = yield* setup.completion!;
            yield* setupTracker.stageStatus(
              threadId,
              "setup-script",
              completion.exitCode === 0 ? "done" : "failed",
              `exited with ${completion.exitCode ?? "no exit code"}`,
            );
            if (completion.exitCode !== 0 && !setup.async)
              return yield* mapError(
                input,
                "run-setup-script",
                threadId,
              )(`Setup script exited with ${completion.exitCode ?? "no exit code"}.`);
          });
          if (setup.async) {
            // Record the result when the script ends, not after the agent starts.
            const asyncSetup = yield* awaitCompletion.pipe(
              Effect.catchCause((cause) =>
                setupTracker.stageStatus(
                  threadId,
                  "setup-script",
                  "failed",
                  failureDetail(Cause.squash(cause)),
                ),
              ),
              Effect.forkChild,
            );
            awaitAsyncSetup = Fiber.join(asyncSetup);
          } else {
            yield* awaitCompletion;
          }
        } else {
          yield* setupTracker.stageStatus(threadId, "setup-script", "done");
        }
      } else {
        yield* setupTracker.stageStatus(threadId, "setup-script", "skipped");
      }
      // A synchronous setup may already have installed dependencies, so only
      // link what is still absent; an async installer could still write into
      // a link's target, which is the source checkout's own node_modules.
      if (
        worktreePath !== null &&
        existingReceiptWorktree === undefined &&
        !(setup.status === "started" && setup.async)
      ) {
        yield* linkWorktreeNodeModules({
          sourceRoot: project.workspaceRoot,
          worktreePath,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catchCause((cause) =>
            Effect.logWarning("Worktree node_modules links were not created", {
              threadId,
              worktreePath,
              cause,
            }),
          ),
        );
      }
      // The agent must start on the branch name the thread will show.
      if (branchRename !== null) yield* Fiber.join(branchRename);
      yield* withReceiptContext((scope, context) =>
        Effect.gen(function* () {
          if (context.receiptGitBaseline?.state !== "pending") return;
          if (worktreePath === null) {
            return yield* new GitReceiptError({
              message: "The delegated Git receipt has no prepared worktree.",
            });
          }
          const receiptGitBaseline = yield* captureDelegatedTaskGitBaseline(
            worktrees.execute,
            worktreePath,
            existingReceiptWorktree,
          );
          yield* recordTeamDelegatedTaskContext(scope, { ...context, receiptGitBaseline });
        }),
      ).pipe(Effect.mapError(mapError(input, "release-run", threadId)));
      if (existingReceiptWorktree !== undefined && worktreePath !== null) {
        const verifiedExistingWorktree = existingReceiptWorktree;
        const isRegisteredInRepository = (repository: string) =>
          worktrees.listWorktreePaths(repository).pipe(
            Effect.flatMap((listed) =>
              Effect.findFirst(listed, (candidate) =>
                matchesGitReceiptRootDirectory(candidate, verifiedExistingWorktree),
              ),
            ),
            Effect.map(Option.isSome),
          );
        const registered =
          verifiedExistingWorktree.kind === "reused"
            ? yield* isRegisteredInRepository(workspaceRoot).pipe(
                Effect.mapError(mapError(input, "release-run", threadId)),
              )
            : yield* Effect.gen(function* () {
                if (
                  yield* isRegisteredInRepository(workspaceRoot).pipe(
                    Effect.orElseSucceed(() => false),
                  )
                ) {
                  return true;
                }
                const settings = yield* serverSettings.getSettings.pipe(
                  Effect.mapError(mapError(input, "release-run", threadId)),
                );
                const { additionalWorkspaceRoots } = resolveProjectSettings(
                  settings,
                  input.projectId,
                  projectBase,
                ).settings;
                for (const root of additionalWorkspaceRoots) {
                  if (!isAbsoluteLaunchDirectory(root, path.sep) || root === workspaceRoot) {
                    continue;
                  }
                  if (
                    yield* isRegisteredInRepository(root).pipe(Effect.orElseSucceed(() => false))
                  ) {
                    return true;
                  }
                }
                return false;
              });
        if (!registered) {
          return yield* mapError(
            input,
            "release-run",
            threadId,
          )(
            new GitReceiptError({
              message: "The delegated Git worktree is no longer registered to the project.",
            }),
          );
        }
        yield* verifyDelegatedTaskExistingWorktree(
          worktrees.execute,
          worktreePath,
          verifiedExistingWorktree,
        ).pipe(Effect.mapError(mapError(input, "release-run", threadId)));
      }
      yield* setupTracker.markUncancellable(threadId);
      yield* setupTracker.stageStatus(threadId, "agent", "running");
      if (runId !== null) {
        const root = createdWorktreePath ?? resumedDestination?.worktreePath;
        const finalBranch = createdBranch ?? resumedDestination?.branch;
        const proof =
          input.worktreeBindingProjectId === project.id && root != null && finalBranch != null
            ? {
                projectId: project.id,
                runId,
                repository: workspaceRoot,
                root,
                branch: finalBranch,
                verify: () => verifyCheckout(root, finalBranch),
              }
            : undefined;
        yield* threads
          .dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make(`${input.commandId}:release`),
            threadId,
            runId,
          })
          .pipe(
            Effect.provideService(VerifiedReleaseCheckout, proof),
            Effect.mapError(mapError(input, "release-run", threadId)),
            Effect.tap(() =>
              Effect.sync(() => {
                runReleased = true;
              }),
            ),
            Effect.uninterruptible,
          );
      }
      yield* setupTracker.stageStatus(threadId, "agent", "done");
      yield* awaitAsyncSetup;
      yield* setupTracker.finish(threadId, "done");
    }).pipe(
      Effect.onError((cause) =>
        Effect.gen(function* () {
          const cancelled = Cause.hasInterruptsOnly(cause);
          yield* setupTracker.finish(
            threadId,
            cancelled ? "cancelled" : "failed",
            cancelled ? null : failureDetail(Cause.squash(cause)),
          );
          if (cancelled && setupTerminalId)
            yield* terminals
              .close({ threadId, terminalId: setupTerminalId, deleteHistory: true })
              .pipe(Effect.ignore);
          if (
            !runReleased &&
            startedWithPendingBaseline &&
            (existingReceiptWorktree !== undefined || !setupStarted)
          ) {
            yield* markDelegatedReceiptAbortedBeforeRelease;
          }
          const removedPath = createdWorktreePath ?? resumedDestination?.worktreePath;
          if (!removedPath || runReleased || (!cancelled && workspaceRecorded)) return;
          if (branchRename !== null) yield* Fiber.interrupt(branchRename);
          const removedBranch = createdBranch ?? resumedDestination?.branch ?? null;
          const proof =
            workspaceRecorded &&
            removedBranch !== null &&
            runId !== null &&
            input.worktreeBindingProjectId === project.id
              ? {
                  projectId: project.id,
                  runId,
                  repository: workspaceRoot,
                  root: removedPath,
                  branch: removedBranch,
                }
              : undefined;
          const invalidateProof = proof
            ? threads
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`${input.commandId}:invalidate-checkout`),
                  threadId,
                })
                .pipe(
                  Effect.provideService(PreparedWorktreeContext, {
                    ...proof,
                    invalidateOnly: true,
                  }),
                  Effect.ignore,
                )
            : Effect.void;
          if (workspaceRecorded) {
            if (
              proof &&
              !(yield* checkoutMatches(proof.root, proof.branch).pipe(
                Effect.orElseSucceed(() => false),
              ))
            )
              return yield* invalidateProof;
            const claimed = yield* threads
              .dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make(`${input.commandId}:cancel-workspace`),
                threadId,
                worktreePath: null,
                branch: null,
                expectedWorktreePath: removedPath,
                expectedBranch: removedBranch,
              })
              .pipe(Effect.provideService(PreparedWorktreeContext, proof), Effect.option);
            if (Option.isNone(claimed) || claimed.value.replayed) return yield* invalidateProof;
          }
          // Git removal cannot atomically require the recorded branch at this path.
          yield* Effect.logWarning("Retained abandoned worktree for manual cleanup", {
            threadId,
            path: removedPath,
            branch: removedBranch,
          });
        }),
      ),
    );
  });

  const failPreparedRun = (
    input: Pick<PreparationInput, "commandId">,
    threadId: ThreadId,
    runId: RunId | null,
    cause: unknown,
    retryPersistence = true,
  ) => {
    if (runId === null) {
      return Effect.logWarning("Thread workspace preparation failed", {
        commandId: input.commandId,
        threadId,
        cause,
      });
    }
    const persistFailure = threads.dispatch({
      type: "prepared-run.fail",
      commandId: CommandId.make(`${input.commandId}:fail`),
      threadId,
      runId,
      failure: makeProviderFailure({
        cause,
        message: failureDetail(cause),
        class: "validation_error",
        retryable: false,
      }),
    });
    const runIsPreparing = threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
      Effect.map((current) =>
        current.runs.some((run) => run.id === runId && run.status === "preparing"),
      ),
      // The read can fail in the same outage, which says nothing about the run.
      Effect.catchCause(() => Effect.succeed(true)),
    );
    return persistFailure.pipe(
      Effect.catchCause((persistCause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Failed to persist thread workspace preparation failure", {
            commandId: input.commandId,
            threadId,
            cause,
            persistCause,
          });
          if (
            !retryPersistence ||
            Cause.hasInterruptsOnly(persistCause) ||
            !(yield* runIsPreparing)
          )
            return;
          // A full disk rejects this write as well, and nothing else moves the run out of
          // "preparing", so it would hold the thread's queue until a restart. Retry until
          // storage recovers or the run settles another way.
          yield* persistFailure.pipe(
            // Storage failures can be defects; retry both failure channels.
            Effect.catchCauseIf(
              (retryCause) => !Cause.hasInterruptsOnly(retryCause),
              (retryCause) =>
                runIsPreparing.pipe(
                  Effect.flatMap((preparing) =>
                    preparing ? Effect.fail(retryCause) : Effect.void,
                  ),
                ),
            ),
            Effect.retry(
              Schedule.exponential("1 second").pipe(
                Schedule.modifyDelay(({ duration }) =>
                  Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                ),
              ),
            ),
            Effect.ignoreCause,
            // Callers reach this from finalizers; shutdown must still be able to stop it.
            Effect.interruptible,
          );
        }),
      ),
    );
  };

  const preparationKey = (threadId: ThreadId, runId: RunId | null, commandId: CommandId) =>
    JSON.stringify(runId === null ? [commandId] : [threadId, runId]);

  const reservePreparation = Effect.fn("ThreadLaunchService.reservePreparation")(function* (
    key: string,
  ) {
    const done = yield* Deferred.make<void>();
    return yield* Ref.modify(scheduledLaunches, (scheduled) => {
      const existing = scheduled.get(key);
      return existing === undefined
        ? ([undefined, new Map(scheduled).set(key, done)] as const)
        : ([existing, scheduled] as const);
    });
  });

  const releasePreparation = (key: string) =>
    Ref.modify(scheduledLaunches, (scheduled) => {
      const next = new Map(scheduled);
      next.delete(key);
      return [scheduled.get(key), next] as const;
    }).pipe(
      Effect.flatMap((done) =>
        done === undefined ? Effect.void : Deferred.succeed(done, undefined),
      ),
    );

  const schedulePreparation = Effect.fn("ThreadLaunchService.schedulePreparation")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
  ) {
    const preparation = Effect.gen(function* () {
      const prepare = prepareInBackground(input, threadId, runId);
      if (
        runId === null ||
        (input.workspaceStrategy.type !== "worktree" && input.reusedWorktree === undefined)
      ) {
        return yield* prepare;
      }
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const projection = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      if (projection.runs.find((run) => run.id === runId)?.status !== "preparing") return;
      const interruption = threads
        .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === runId &&
              (stored.event.payload.status === "interrupted" ||
                stored.event.payload.status === "cancelled"),
          ),
          Stream.runHead,
          Effect.flatMap((event) => (Option.isSome(event) ? Effect.interrupt : Effect.never)),
        );
      yield* Effect.raceFirst(prepare, interruption);
    });
    yield* preparation.pipe(
      Effect.onError((cause) =>
        failPreparedRun(
          input,
          threadId,
          runId,
          Cause.hasInterruptsOnly(cause) ? "Worktree setup cancelled." : Cause.squash(cause),
        ),
      ),
      Effect.ignoreCause,
      Effect.ensuring(releasePreparation(preparationKey(threadId, runId, input.commandId))),
      Effect.forkIn(preparationScope),
    );
  });

  const launch: ThreadLaunchService["Service"]["launch"] = Effect.fn("ThreadLaunchService.launch")(
    function* (request) {
      // Scratch has no Git repository. Normalize before folder allocation so
      // durable preparation and retries use the thread's own Scratch folder.
      const input: ThreadLaunchInput =
        request.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(request.projectId))
          ? { ...request, workspaceStrategy: { type: "root" } }
          : request;
      yield* ProjectCloneTracker.rejectCommandsDuringClone(cloneTracker, {
        type: "thread.create",
        projectId: input.projectId,
      }).pipe(Effect.mapError(mapError(input, "resolve-project")));
      const project = yield* projects.getById(input.projectId).pipe(
        Effect.mapError(mapError(input, "resolve-project")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(mapError(input, "resolve-project")("Project not found.")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (input.reuseExistingThread === true && input.threadId === undefined) {
        return yield* mapError(
          input,
          "update-thread",
        )("Reusing an existing thread requires a thread id.");
      }

      const launchReceipt = yield* readReceipt(input, input.commandId);
      yield* threads.assertProviderInstanceEnabled({
        projectId: input.projectId,
        commandId: input.commandId,
        instanceId: input.modelSelection.instanceId,
      });
      return yield* Effect.gen(function* () {
        // Recover ids from accepted launch receipts before allocating; retries have no client id and new ids collide with receipts.
        const reusableLaunchReceipt =
          input.threadId === undefined &&
          Option.isSome(launchReceipt) &&
          launchReceipt.value.status === "accepted" &&
          launchReceipt.value.commandType === "thread.create"
            ? launchReceipt.value
            : undefined;
        const candidateThreadId =
          input.threadId ??
          reusableLaunchReceipt?.threadId ??
          (yield* ids.allocate
            .thread({ projectId: input.projectId })
            .pipe(Effect.mapError(mapError(input, "create-thread"))));

        if (reusableLaunchReceipt !== undefined) {
          const shell = yield* threads
            .getThreadShell(candidateThreadId)
            .pipe(Effect.mapError(mapError(input, "create-thread", candidateThreadId)));
          if (shell === null) {
            return yield* mapError(input, "create-thread", candidateThreadId)("Thread not found.");
          }
          if (shell.projectId !== input.projectId) {
            return yield* mapError(
              input,
              "resolve-project",
              candidateThreadId,
            )("Project identity changed.");
          }
        }

        if (input.reuseExistingThread === true && Option.isNone(launchReceipt)) {
          yield* validateReusableThread(input, candidateThreadId);
        }

        let workspaceStrategy: ThreadLaunchWorkspaceStrategy =
          input.workspaceStrategy.type === "root" && Option.isNone(launchReceipt)
            ? Option.match(
                yield* managedFolders
                  .folderForThread({
                    projectId: input.projectId,
                    threadId: candidateThreadId,
                    text: input.initialMessage?.text ?? input.title,
                  })
                  .pipe(Effect.mapError(mapError(input, "provision-worktree", candidateThreadId))),
                {
                  onNone: () => input.workspaceStrategy,
                  onSome: (worktreePath) => ({ type: "existing_worktree", worktreePath }),
                },
              )
            : input.workspaceStrategy;
        let selectedRoot: string | undefined;
        if (Option.isNone(launchReceipt)) {
          if (workspaceStrategy.type === "root" || workspaceStrategy.type === "worktree") {
            const requested = workspaceStrategy.root;
            const source = yield* selectProjectRoot(project, requested, input, candidateThreadId);
            if (requested !== undefined) workspaceStrategy = { ...workspaceStrategy, root: source };
            if (workspaceStrategy.type === "root") selectedRoot = source;
          } else if (input.workspaceStrategy.type === "root") {
            selectedRoot = workspaceStrategy.worktreePath;
          } else {
            const checkout = yield* selectRegisteredWorktree(
              project,
              workspaceStrategy.worktreePath,
            ).pipe(
              Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
              Effect.provideService(GitVcsDriver.GitVcsDriver, worktrees),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError(mapError(input, "resolve-workspace-root", candidateThreadId)),
            );
            if (checkout === undefined) {
              return yield* mapError(
                input,
                "resolve-workspace-root",
                candidateThreadId,
              )("The selected checkout is not a worktree of this project.");
            }
            selectedRoot = checkout;
            workspaceStrategy = { ...workspaceStrategy, worktreePath: checkout };
          }
        }
        const binding =
          selectedRoot === undefined ? undefined : { projectId: project.id, root: selectedRoot };
        const initialBranch = yield* launchBranch(
          workspaceStrategy,
          (Option.isNone(launchReceipt) && workspaceStrategy.type === "root"
            ? workspaceStrategy.root
            : undefined) ?? project.workspaceRoot,
        );
        const initialWorktreePath =
          workspaceStrategy.type === "existing_worktree" ? workspaceStrategy.worktreePath : null;
        const initialMessage =
          input.initialMessage === undefined
            ? undefined
            : {
                messageId:
                  input.initialMessage.messageId ??
                  (yield* ids.allocate
                    .message({ threadId: candidateThreadId, ordinal: 1 })
                    .pipe(Effect.mapError(mapError(input, "dispatch-message", candidateThreadId)))),
                teamSlot: input.initialMessage.teamSlot,
                text: input.initialMessage.text,
                ...(input.initialMessage.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: input.initialMessage.scheduledTaskId }),
                ...(input.initialMessage.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: input.initialMessage.senderThreadId }),
                attachments: input.initialMessage.attachments,
                ...(input.initialMessage.context ? { context: input.initialMessage.context } : {}),
                ...(input.generateTitle === true ? { titleSeed: input.title } : {}),
              };
        const draftMessage =
          initialMessage === undefined
            ? undefined
            : {
                ...initialMessage,
                type: "message.dispatch" as const,
                commandId: input.commandId,
                threadId: candidateThreadId,
                modelSelection: input.modelSelection,
                dispatchMode: { type: "defer_start" as const, workspaceStrategy },
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              };
        const claimDispatch =
          input.reuseExistingThread === true
            ? threads.dispatch({
                type: "thread.metadata.update",
                commandId: input.commandId,
                threadId: candidateThreadId,
                expectedEmpty: true,
              })
            : threads.dispatch({
                type: "thread.create",
                commandId: input.commandId,
                threadId: candidateThreadId,
                projectId: input.projectId,
                title: input.title,
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
                branch: initialBranch,
                worktreePath: initialWorktreePath,
                ...(input.importedNativeThread === undefined
                  ? {}
                  : { importedNativeThread: input.importedNativeThread }),
                ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
                ...(input.delegatedFrom === undefined
                  ? {}
                  : { delegatedFrom: input.delegatedFrom }),
                createdBy: input.createdBy,
                creationSource: input.creationSource,
                ...(initialMessage === undefined
                  ? {}
                  : { initialMessage: { ...initialMessage, workspaceStrategy } }),
              });
        const worktreeBindingProjectId =
          Option.isNone(launchReceipt) && workspaceStrategy.type === "worktree"
            ? project.id
            : undefined;
        const claimed = yield* claimDispatch.pipe(
          Effect.provideService(
            DraftLaunchMessageContext,
            input.reuseExistingThread && draftMessage
              ? { projectId: project.id, message: draftMessage }
              : undefined,
          ),
          input.reuseExistingThread && draftMessage && input.createdBy === "agent"
            ? Effect.provideService(DispatchModeLimit, {
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
              })
            : (effect) => effect,
          Effect.provideService(WorktreeBindingProject, worktreeBindingProjectId),
          Effect.provideService(LessonRootBindingContext, binding),
          Effect.mapError(
            mapError(
              input,
              input.reuseExistingThread === true ? "update-thread" : "create-thread",
              candidateThreadId,
            ),
          ),
        );
        const threadId =
          claimed.storedEvents.find((stored) => stored.event.type.startsWith("thread."))?.event
            .threadId ?? candidateThreadId;
        if (input.delegatedFrom !== undefined) {
          recordThreadMarketplaceScope(threadId, {
            ...input.marketplaceScope,
            subagent: input.marketplaceScope?.subagent ?? true,
            role:
              input.marketplaceScope?.role ?? delegatedRoleFromPrompt(input.initialMessage?.text),
          });
        } else if (input.marketplaceScope !== undefined) {
          recordThreadMarketplaceScope(threadId, input.marketplaceScope);
        }
        const committedThread = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(mapError(input, "resolve-project", threadId)));
        if (committedThread?.projectId !== input.projectId) {
          return yield* mapError(input, "resolve-project", threadId)("Project identity changed.");
        }
        let runId: RunId | null = null;
        let messageSequence: number | undefined;
        let messageWasAlreadyAccepted = false;
        if (
          draftMessage !== undefined ||
          claimed.storedEvents.some((stored) => stored.event.type === "run.created")
        ) {
          // Historical claims and message-less launches may accept their first message on replay.
          let accepted = claimed;
          if (
            draftMessage !== undefined &&
            !claimed.storedEvents.some((stored) => stored.event.type === "run.created")
          ) {
            const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
            const messageReceipt = yield* readReceipt(input, messageCommandId);
            messageWasAlreadyAccepted = Option.isSome(messageReceipt);
            accepted = yield* threads
              .dispatch({
                ...draftMessage,
                commandId: messageCommandId,
                threadId,
              })
              .pipe(
                Effect.provideService(
                  LessonRootBindingContext,
                  claimed.replayed ? undefined : binding,
                ),
                Effect.provideService(
                  WorktreeBindingProject,
                  claimed.replayed ? undefined : worktreeBindingProjectId,
                ),
                // An agent's launch can land on a thread that a replay, or a concurrent
                // launch with the same key, created with broader modes. The orchestrator
                // refuses the message under the thread's lock; the user's own clients
                // launch into their own drafts, whatever modes those hold.
                input.createdBy === "agent"
                  ? Effect.provideService(DispatchModeLimit, {
                      runtimeMode: input.runtimeMode,
                      interactionMode: input.interactionMode,
                    })
                  : (effect) => effect,
                Effect.mapError(mapError(input, "dispatch-message", threadId)),
              );
          }
          // A concurrent retry can read no receipt and still replay the dispatch.
          messageWasAlreadyAccepted ||= accepted.replayed === true;
          messageSequence = accepted.sequence;
          const runCreated = accepted.storedEvents.find(
            (stored) => stored.event.type === "run.created",
          );
          runId = runCreated?.event.type === "run.created" ? runCreated.event.payload.id : null;
          if (runId === null) {
            return yield* mapError(
              input,
              "dispatch-message",
              threadId,
            )("Initial message was accepted without a durable run.");
          }
        }

        // Fork preparation before the full projection read; it is only part of the reply.
        if (runId !== null) {
          yield* prepareRun({ commandId: input.commandId, threadId, runId });
        } else if (Option.isNone(launchReceipt)) {
          const key = preparationKey(threadId, null, input.commandId);
          if ((yield* reservePreparation(key)) === undefined) {
            yield* schedulePreparation({ ...input, workspaceStrategy }, threadId, null).pipe(
              Effect.onError(() => releasePreparation(key)),
            );
          }
        }
        const projection = yield* threads
          .getThreadProjection(threadId)
          .pipe(Effect.mapError(mapError(input, "create-thread", threadId)));

        return {
          threadId,
          projection,
          // An attempt that failed after claiming the thread recorded nothing, so
          // only a repeat of the final write counts as resumed.
          resumed:
            input.initialMessage === undefined
              ? Option.isSome(launchReceipt) || claimed.replayed === true
              : messageWasAlreadyAccepted,
          ...(messageSequence === undefined ? {} : { sequence: messageSequence }),
        };
      });
    },
  );

  const prepareRun: ThreadLaunchService["Service"]["prepareRun"] = Effect.fn(
    "ThreadLaunchService.prepareRun",
  )(function* (input) {
    const key = preparationKey(input.threadId, input.runId, input.commandId);
    if ((yield* reservePreparation(key)) !== undefined) return;
    const scheduled = yield* Effect.gen(function* () {
      const { thread, runs } = yield* threads.getThreadRecords(input.threadId, ["runs"], {
        runIds: [input.runId],
      });
      const run = runs.find((candidate) => candidate.id === input.runId);
      const workspacePreparation = run?.workspacePreparation;
      if (run?.status !== "preparing" || workspacePreparation === undefined) {
        yield* releasePreparation(key);
        return;
      }
      yield* scheduleRunPreparation(input, thread, run, workspacePreparation);
    }).pipe(
      Effect.onError(() => releasePreparation(key)),
      Effect.exit,
    );
    if (Exit.isFailure(scheduled)) {
      yield* failPreparedRun(
        input,
        input.threadId,
        input.runId,
        Cause.squash(scheduled.cause),
        false,
      );
    }
  });

  const retryPreparation: ThreadLaunchService["Service"]["retryPreparation"] = Effect.fn(
    "ThreadLaunchService.retryPreparation",
  )(function* (input) {
    const dispatched = yield* threads.dispatch({
      type: "prepared-run.retry",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: input.runId,
    });
    const previous = (yield* Ref.get(scheduledLaunches)).get(
      preparationKey(input.threadId, input.runId, input.commandId),
    );
    if (previous === undefined) {
      yield* prepareRun(input);
    } else {
      // The preceding failure may be committed before its preparation fiber finishes cleanup.
      yield* Deferred.await(previous).pipe(
        Effect.andThen(prepareRun(input)),
        Effect.forkIn(preparationScope),
      );
    }
    return dispatched;
  });

  const scheduleRunPreparation = Effect.fn("ThreadLaunchService.scheduleRunPreparation")(function* (
    input: ThreadLaunchPreparationInput,
    thread: OrchestrationV2ThreadProjection["thread"],
    run: OrchestrationV2ThreadProjection["runs"][number],
    workspacePreparation: ThreadLaunchWorkspaceStrategy,
  ) {
    const { messages } = yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    if (
      run.preparedWorktreeRoot !== undefined &&
      (run.worktreeBindingProjectId !== thread.projectId ||
        workspacePreparation.type !== "worktree" ||
        run.preparedWorktreeRepository === undefined ||
        run.preparedWorktreeRoot !== thread.worktreePath ||
        run.preparedWorktreeBranch === undefined ||
        run.preparedWorktreeBranch !== thread.branch)
    ) {
      return yield* mapError(
        { ...input, projectId: thread.projectId },
        "update-thread",
        thread.id,
      )("Recorded checkout no longer matches the thread.");
    }
    const reuse =
      workspacePreparation.type === "worktree" &&
      (run.preparedWorktreeRoot !== undefined || run.worktreeBindingProjectId === undefined) &&
      thread.worktreePath !== null &&
      thread.branch !== null
        ? {
            strategy: {
              type: "existing_worktree" as const,
              worktreePath: run.preparedWorktreeRoot ?? thread.worktreePath,
              branch: run.preparedWorktreeBranch ?? thread.branch,
            },
            reusedWorktree: {
              baseRef: workspacePreparation.baseRef,
              sourceRoot: run.preparedWorktreeRepository ?? workspacePreparation.root,
            },
          }
        : null;
    const isDelegatedWorktreeLaunch =
      reuse === null &&
      workspacePreparation.type === "worktree" &&
      thread.lineage.relationshipToParent === "subagent";
    let delegatedBranchBase: string | undefined;
    if (isDelegatedWorktreeLaunch) {
      if (workspacePreparation.branch === undefined) {
        const parentId = thread.lineage.parentThreadId;
        const parentTask =
          parentId !== null && thread.forkedFrom?.type === "node"
            ? (yield* threads.getThreadRecords(parentId, ["subagents"], {
                subagentIds: [thread.forkedFrom.nodeId],
              })).subagents[0]
            : undefined;
        const slugInput = extractDelegatedTaskTextForSlug({
          title: parentTask === undefined ? thread.title : undefined,
          task: parentTask?.prompt ?? message?.text,
        });
        let task = slugInput.task;
        // Resume registrations can inherit handoff IDs even when no handoff was injected.
        if (
          parentTask?.childThreadId === thread.id &&
          parentTask.title === null &&
          parentTask.resumedFromTaskId === undefined &&
          task !== undefined &&
          (slugInput.handoffCandidate !== undefined || task.startsWith("<handoff_context ")) &&
          Option.isSome(configOption)
        ) {
          const teamId = yield* resolveTeamThreadIdFromLookup(
            parentTask.threadId,
            threads.getThreadShell,
            { strict: true },
          );
          if (teamId !== null) {
            const context = yield* teamScratchpadScope(teamId).pipe(
              Effect.flatMap((scope) => readTeamDelegatedTaskContext(scope, parentTask.id)),
              Effect.provideService(ServerConfig.ServerConfig, configOption.value),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
            const source = context?.handoffTaskIds?.[0];
            if (context?.childThreadId === thread.id && !context.resumedFromTaskId && source) {
              task = stripRecordedDelegatedHandoff(task, source, slugInput.handoffCandidate);
            }
          }
        }
        delegatedBranchBase = buildDelegatedWorktreeBranchName({
          task,
          title: parentTask?.title ?? slugInput.title,
        });
      } else if (isDelegatedWorktreeBranchRef(workspacePreparation.branch)) {
        delegatedBranchBase = guardDelegatedWorktreeBranchRef(workspacePreparation.branch);
      }
    }
    return yield* schedulePreparation(
      {
        commandId: input.commandId,
        projectId: thread.projectId,
        ...(run.worktreeBindingProjectId === undefined
          ? {}
          : { worktreeBindingProjectId: run.worktreeBindingProjectId }),
        workspaceStrategy:
          workspacePreparation.type === "root" && run.lessonRootBinding !== undefined
            ? { ...workspacePreparation, root: run.lessonRootBinding.root }
            : (reuse?.strategy ?? workspacePreparation),
        ...(reuse === null ? {} : { reusedWorktree: reuse.reusedWorktree }),
        ...(thread.lineage.relationshipToParent === "subagent" &&
        thread.lineage.parentThreadId !== null &&
        thread.forkedFrom?.type === "node"
          ? {
              receiptTask: {
                id: thread.forkedFrom.nodeId,
                ownerThreadId: thread.lineage.parentThreadId,
                workspace: workspacePreparation.type,
              },
            }
          : {}),
        ...(delegatedBranchBase === undefined ? {} : { delegatedBranchBase }),
        ...(isDelegatedWorktreeLaunch ? { requireRecordedBaseCommit: true } : {}),
        ...(message === undefined
          ? {}
          : {
              initialMessage: {
                text: message.text,
                attachments: message.attachments,
                ...(message.context ? { context: message.context } : {}),
              },
            }),
      },
      input.threadId,
      run.id,
    );
  });

  return ThreadLaunchService.of({
    launch,
    checkWorktreeBase,
    isNonGitProject,
    retryPreparation,
    prepareRun,
  });
});

export const layer = Layer.effect(ThreadLaunchService, make);
