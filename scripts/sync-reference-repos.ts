#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { fromYaml } from "@egresscode/shared/schemaYaml";

import { referenceRepos, type ReferenceRepo } from "./lib/reference-repos.ts";

export interface ReferenceRepoSyncOptions {
  readonly rootDir?: string | undefined;
  readonly repoId?: string | undefined;
  readonly latest?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
}

export interface ReferenceRepoSyncPlan {
  readonly repo: ReferenceRepo;
  readonly ref: string;
  /** `git clone` arguments, without the destination directory. */
  readonly cloneArgs: ReadonlyArray<string>;
}

export class ReferenceRepoSelectionError extends Schema.TaggedError<ReferenceRepoSelectionError>()(
  "ReferenceRepoSelectionError",
  {
    repoId: Schema.String,
    expectedRepoIds: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Unknown reference repo "${this.repoId}". Expected one of: ${this.expectedRepoIds.join(", ")}.`;
  }
}

export class ReferenceRepoVersionSourceError extends Schema.TaggedError<ReferenceRepoVersionSourceError>()(
  "ReferenceRepoVersionSourceError",
  {
    operation: Schema.Literals(["read", "parse"]),
    repoId: Schema.String,
    sourcePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Reference repo "${this.repoId}" version source operation "${this.operation}" failed for ${this.sourcePath}.`;
  }
}

export class ReferenceRepoVersionResolutionError extends Schema.TaggedError<ReferenceRepoVersionResolutionError>()(
  "ReferenceRepoVersionResolutionError",
  {
    repoId: Schema.String,
    sourcePath: Schema.String,
    packageVersionPath: Schema.Array(Schema.String),
    message: Schema.String,
  },
) {}

export class ReferenceRepoGitError extends Schema.TaggedError<ReferenceRepoGitError>()(
  "ReferenceRepoGitError",
  {
    operation: Schema.Literals(["spawn", "communicate", "exit", "verify"]),
    repoId: Schema.String,
    command: Schema.String,
    ref: Schema.String,
    cwd: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stderr: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const detail = this.stderr ? `: ${this.stderr.trim()}` : "";
    return `git ${this.command} for reference repo "${this.repoId}" at ${this.ref} failed during "${this.operation}"${detail}`;
  }
}

export class ReferenceRepoFileSystemError extends Schema.TaggedError<ReferenceRepoFileSystemError>()(
  "ReferenceRepoFileSystemError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export type ReferenceRepoSyncError =
  | ReferenceRepoSelectionError
  | ReferenceRepoVersionSourceError
  | ReferenceRepoVersionResolutionError
  | ReferenceRepoGitError
  | ReferenceRepoFileSystemError
  | PlatformError.PlatformError;

const decodeJsonSource = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeYamlSource = Schema.decodeEffect(fromYaml(Schema.Unknown));

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

function readNestedString(input: unknown, keys: ReadonlyArray<string>): string | undefined {
  let value = input;
  for (const key of keys) {
    if (typeof value !== "object" || value === null || !(key in value)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function decodeVersionSource(
  repo: ReferenceRepo,
  sourcePath: string,
  content: string,
): Effect.Effect<unknown, ReferenceRepoSyncError> {
  const decode =
    repo.versionSourcePath.endsWith(".yaml") || repo.versionSourcePath.endsWith(".yml")
      ? decodeYamlSource
      : decodeJsonSource;
  return decode(content).pipe(
    Effect.mapError(
      (cause) =>
        new ReferenceRepoVersionSourceError({
          operation: "parse",
          repoId: repo.id,
          sourcePath,
          cause,
        }),
    ),
  );
}

function getSelectedRepos(
  repoId: string | undefined,
): Effect.Effect<ReadonlyArray<ReferenceRepo>, ReferenceRepoSyncError> {
  if (!repoId) {
    return Effect.succeed(referenceRepos);
  }

  const repo = referenceRepos.find((candidate) => candidate.id === repoId);
  return repo
    ? Effect.succeed([repo])
    : Effect.fail(
        new ReferenceRepoSelectionError({
          repoId,
          expectedRepoIds: referenceRepos.map((candidate) => candidate.id),
        }),
      );
}

export const resolveReferenceRepoRef = Effect.fn("resolveReferenceRepoRef")(function* (
  repo: ReferenceRepo,
  rootDir: string,
  latest: boolean,
) {
  if (latest) {
    return yield* new ReferenceRepoVersionResolutionError({
      repoId: repo.id,
      sourcePath: repo.versionSourcePath,
      packageVersionPath: repo.packageVersionPath,
      message: `Reference repo "${repo.id}" requires an exact pin. Remove --latest to hydrate it.`,
    });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionSourcePath = path.join(rootDir, repo.versionSourcePath);
  const versionSourceContent = yield* fs.readFileString(versionSourcePath).pipe(
    Effect.mapError(
      (cause) =>
        new ReferenceRepoVersionSourceError({
          operation: "read",
          repoId: repo.id,
          sourcePath: versionSourcePath,
          cause,
        }),
    ),
  );
  const versionSource = yield* decodeVersionSource(repo, versionSourcePath, versionSourceContent);
  const version = readNestedString(versionSource, repo.packageVersionPath);

  if (version !== repo.pinnedVersion) {
    return yield* new ReferenceRepoVersionResolutionError({
      repoId: repo.id,
      sourcePath: versionSourcePath,
      packageVersionPath: repo.packageVersionPath,
      message: `Expected ${repo.packageVersionPath.join(".")} in ${versionSourcePath} to match pin ${repo.pinnedVersion}, found ${version ?? "no version"}.`,
    });
  }

  return `${repo.versionTagPrefix}${version}`;
});

/**
 * Stage the clone on the same filesystem as the cache so publishing can use a rename.
 * Never fetch upstream into this repo: its tags and shallow boundaries break `git fetch`.
 */
export const planReferenceRepoSync = Effect.fn("planReferenceRepoSync")(function* (
  repo: ReferenceRepo,
  rootDir: string,
  latest: boolean,
) {
  const ref = yield* resolveReferenceRepoRef(repo, rootDir, latest);

  return {
    repo,
    ref,
    cloneArgs: [
      "clone",
      "--quiet",
      "--no-checkout",
      "--depth=1",
      "--no-tags",
      "--single-branch",
      `--branch=${ref}`,
      repo.repository,
    ],
  } satisfies ReferenceRepoSyncPlan;
});

const gitRepositorySelectors = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

const runGit = Effect.fn("runGit")(function* (
  plan: ReferenceRepoSyncPlan,
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const errorContext = {
    repoId: plan.repo.id,
    command: args[0] ?? "",
    ref: plan.ref,
    cwd,
  } as const;
  // Git hooks can export their own repository and index. Keep all writes inside the clone.
  const inherited = yield* HostProcess.Environment;
  const env = Object.fromEntries(
    Object.entries(inherited).filter(([name]) => !gitRepositorySelectors.has(name.toUpperCase())),
  );
  const platform = yield* HostProcess.Platform;
  const gitArgs = platform === "win32" ? ["-c", "core.longpaths=true", ...args] : args;
  const child = yield* spawner
    .spawn(ChildProcess.make("git", gitArgs, { cwd, env }))
    .pipe(
      Effect.mapError(
        (cause) => new ReferenceRepoGitError({ ...errorContext, operation: "spawn", cause }),
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) => new ReferenceRepoGitError({ ...errorContext, operation: "communicate", cause }),
    ),
  );

  if (exitCode !== 0) {
    return yield* new ReferenceRepoGitError({
      ...errorContext,
      operation: "exit",
      exitCode,
      stderr,
    });
  }

  return stdout;
}, Effect.scoped);

const checkDirectory = Effect.fn("checkReferenceDirectory")(function* (
  directory: string,
  allowMissing = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs
    .lstat(directory)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  if (!info && allowMissing) return false;
  if (info?.type !== "Directory") {
    return yield* new ReferenceRepoFileSystemError({
      message: `Expected a directory at ${directory}, found ${info?.type ?? "no entry"}.`,
    });
  }
  return true;
});

const publishSnapshot = Effect.fn("publishReferenceSnapshot")(function* (
  checkout: string,
  target: string,
  backup: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* checkDirectory(checkout);
  if (!(yield* checkDirectory(target, true))) return yield* fs.rename(checkout, target);
  yield* fs.rename(target, backup);
  yield* fs.rename(checkout, target).pipe(
    Effect.tapError((installError) =>
      fs.rename(backup, target).pipe(
        Effect.mapError(
          (restoreError) =>
            new ReferenceRepoFileSystemError({
              message: `Failed to install ${target} (${installError.message}) and restore it (${restoreError.message}). The previous snapshot is at ${backup}.`,
              cause: restoreError,
            }),
        ),
      ),
    ),
  );
}, Effect.uninterruptible);

export const applyReferenceRepoSync = Effect.fn("applyReferenceRepoSync")(function* (
  rootDir: string,
  plan: ReferenceRepoSyncPlan,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { repo, ref } = plan;
  const target = path.join(rootDir, repo.prefix);
  const parent = path.dirname(target);
  const lock = path.join(parent, `.sync-${repo.id}`);
  const checkout = path.join(lock, "checkout");
  const backup = path.join(lock, "previous");
  const checkLockDirectory = Effect.gen(function* () {
    yield* checkDirectory(rootDir);
    yield* checkDirectory(parent);
    yield* checkDirectory(lock);
  });

  yield* checkDirectory(rootDir);
  yield* fs.makeDirectory(parent, { recursive: true });
  yield* checkDirectory(parent);
  yield* Effect.acquireUseRelease(
    fs.makeDirectory(lock).pipe(
      Effect.catchReason("PlatformError", "AlreadyExists", () =>
        Effect.fail(
          new ReferenceRepoFileSystemError({
            message: `A refresh holds ${lock}. If it was interrupted, check ${backup} for the previous snapshot before removing the lock.`,
          }),
        ),
      ),
    ),
    () =>
      Effect.gen(function* () {
        yield* checkDirectory(target, true);
        yield* runGit(plan, lock, [...plan.cloneArgs, checkout]);
        // --branch also accepts branch names. Verify the tag itself, including annotated tags.
        const refs = yield* runGit(plan, checkout, [
          "rev-parse",
          "HEAD",
          `refs/tags/${ref}^{commit}`,
        ]);
        const [head, tag] = refs.trim().split(/\r?\n/);
        if (head !== repo.commit || tag !== repo.commit) {
          return yield* new ReferenceRepoGitError({
            repoId: repo.id,
            command: "rev-parse",
            ref,
            cwd: checkout,
            operation: "verify",
            stderr: `Expected ${repo.commit}, found HEAD ${head} and tag ${tag}.`,
          });
        }
        yield* runGit(plan, checkout, ["checkout", "--detach", repo.commit]);
        yield* checkLockDirectory;
        yield* checkDirectory(checkout);
        yield* fs.remove(path.join(checkout, ".git"), { recursive: true });
        // Windows can briefly deny a rename after checkout. Roll back before each retry
        // so the previous snapshot remains available during the delay.
        yield* checkLockDirectory.pipe(
          Effect.andThen(publishSnapshot(checkout, target, backup)),
          Effect.retry({
            while: (error) =>
              platform === "win32" &&
              error._tag === "PlatformError" &&
              error.reason.method === "rename" &&
              (error.reason._tag === "PermissionDenied" || error.reason._tag === "Busy"),
            schedule: Schedule.exponential("50 millis"),
            times: 6,
          }),
        );
      }),
    (_, exit) =>
      Effect.gen(function* () {
        yield* checkLockDirectory;
        // A failed restore leaves the lock and its backup together for manual recovery.
        if (Exit.isFailure(exit) && (yield* checkDirectory(backup, true))) return;
        yield* fs.remove(lock, { recursive: true });
      }).pipe(Effect.catch((error) => Effect.logWarning(`Could not clean up ${lock}.`, error))),
  );
  yield* Console.log(`Hydrated ${repo.prefix} at ${ref} (${repo.commit.slice(0, 12)}).`);
});

export const syncReferenceRepos = Effect.fn("syncReferenceRepos")(function* (
  options: ReferenceRepoSyncOptions = {},
) {
  const path = yield* Path.Path;
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const repos = yield* getSelectedRepos(options.repoId);
  const plans = yield* Effect.forEach(repos, (repo) =>
    planReferenceRepoSync(repo, rootDir, options.latest ?? false),
  );

  for (const plan of plans) {
    yield* Console.log(`Syncing ${plan.repo.id} from ${plan.ref} (${plan.repo.commit}).`);
    if (!(options.dryRun ?? false)) {
      yield* applyReferenceRepoSync(rootDir, plan);
    }
  }

  return plans;
});

export const syncReferenceReposCommand = Command.make(
  "sync-reference-repos",
  {
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Sync only the named reference repo. Defaults to all configured repos."),
      Flag.optional,
    ),
    latest: Flag.Boolean("latest").pipe(
      Flag.withDescription("Unsupported: snapshots require pinned versions and commits."),
      Flag.withDefault(false),
    ),
    root: Flag.String("root").pipe(
      Flag.withDescription("Workspace root used to resolve versions and .repos/ prefixes."),
      Flag.optional,
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Print the planned syncs without cloning."),
      Flag.withDefault(false),
    ),
  },
  ({ repo, latest, root, dryRun }) =>
    syncReferenceRepos({
      repoId: Option.getOrUndefined(repo),
      rootDir: Option.getOrUndefined(root),
      latest,
      dryRun,
    }),
).pipe(Command.withDescription("Hydrate pinned reference repositories under .repos/."));

if (import.meta.main) {
  Command.run(syncReferenceReposCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
