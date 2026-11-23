// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const NODE_MODULES = "node_modules";

class WorktreeNodeModulesLinkError extends Schema.TaggedError<
  WorktreeNodeModulesLinkError,
  { readonly brand: unique symbol }
>()("WorktreeNodeModulesLinkError", {
  cause: Schema.Defect(),
}) {}

// Anything already at the destination is kept: an install that already ran, a
// user folder, or an existing link is never replaced or merged.
const linkIfAbsent = Effect.fnUntraced(function* (
  sourceModules: string,
  targetModules: string,
  platform: NodeJS.Platform,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const sourceIsDirectory = yield* fileSystem.stat(sourceModules).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  if (!sourceIsDirectory) return;
  if (Option.isSome(yield* fileSystem.lstat(targetModules).pipe(Effect.option))) return;
  yield* Effect.tryPromise({
    try: () =>
      NodeFSP.symlink(sourceModules, targetModules, platform === "win32" ? "junction" : "dir"),
    catch: (cause) => new WorktreeNodeModulesLinkError({ cause }),
  }).pipe(
    Effect.catch((error) =>
      Effect.logDebug("worktree node_modules link skipped", {
        sourceModules,
        targetModules,
        cause: error.cause,
      }),
    ),
  );
});

// Workspace packages at depth one or two share the source install when the
// checkout has the package directory but nothing installed inside it. Only
// real directories are enumerated: a linked one would write into its target.
const shallowPackageDirectories = Effect.fnUntraced(function* (worktreePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isDirectory = (directory: string) =>
    fileSystem.lstat(directory).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
  const hasPackageJson = (directory: string) =>
    fileSystem.exists(path.join(directory, "package.json")).pipe(Effect.orElseSucceed(() => false));
  const directoriesOf = (directory: string) =>
    fileSystem.readDirectory(directory).pipe(
      Effect.flatMap((names) =>
        Effect.filter(
          names.filter((name) => name !== NODE_MODULES && !name.startsWith(".")),
          (name) => isDirectory(path.join(directory, name)),
        ),
      ),
      Effect.map((names) => names.map((name) => path.join(directory, name))),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
  const directories: Array<string> = [];
  for (const topDirectory of yield* directoriesOf(worktreePath)) {
    if (yield* hasPackageJson(topDirectory)) directories.push(topDirectory);
    for (const nestedDirectory of yield* directoriesOf(topDirectory)) {
      if (yield* hasPackageJson(nestedDirectory)) directories.push(nestedDirectory);
    }
  }
  return directories;
});

// Best-effort bootstrap so a worktree that never installed dependencies can
// still resolve the source checkout's packages; every failure only logs.
export const linkWorktreeNodeModules = Effect.fn("WorktreeNodeModules.link")(function* (input: {
  readonly sourceRoot: string;
  readonly worktreePath: string;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  yield* linkIfAbsent(
    path.join(input.sourceRoot, NODE_MODULES),
    path.join(input.worktreePath, NODE_MODULES),
    platform,
  );
  for (const directory of yield* shallowPackageDirectories(input.worktreePath)) {
    const relative = path.relative(input.worktreePath, directory);
    yield* linkIfAbsent(
      path.join(input.sourceRoot, relative, NODE_MODULES),
      path.join(directory, NODE_MODULES),
      platform,
    );
  }
});

// A linked leftover is unlinked, never traversed: recursing into a junction or
// symlink would delete the shared install it points to. Called per leftover
// entry; the restore span owns tracing.
export const removeLeftoverEntry = Effect.fnUntraced(function* (target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
    return yield* fileSystem.remove(target);
  }
  yield* fileSystem.remove(target, { recursive: true });
});
