// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@egresscode/contracts";
import { expandHomePath } from "@egresscode/provider-core/server/pathExpansion";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { isNetworkPath } from "@egresscode/shared/path";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;
const REPLACE_EXCERPT_RADIUS = 80;

// NTFS reaches .git through trailing dots/spaces, stream suffixes and GIT~1; compare uppercased names.
const isGitMetadataName = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export class WorkspaceFileReplaceError extends Schema.TaggedError<WorkspaceFileReplaceError>()(
  "WorkspaceFileReplaceError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    failure: Schema.Literals([
      "invalid-input",
      "file-missing",
      "file-changed",
      "line-past-end",
      "match-missing",
      "match-ambiguous",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}': ${this.detail}`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

export const WORKSPACE_REPLACE_MAX_OLD_CHARS = 8_000;
export const WORKSPACE_REPLACE_MAX_NEW_CHARS = 16_000;
export const WORKSPACE_REPLACE_OLD_MAX_LENGTH_MESSAGE =
  "old exceeds max length of 8,000 characters (`new` max is 16,000 characters); split larger edits into sequential hunks.";
export const WORKSPACE_REPLACE_NEW_MAX_LENGTH_MESSAGE =
  "new exceeds max length of 16,000 characters (`old` max is 8,000 characters); split larger edits into sequential hunks.";

export interface WorkspaceReplaceTextResult {
  readonly relativePath: string;
  readonly line: number;
  /** The line's text clipped to a short window around the match, before and after. */
  readonly before: string;
  readonly after: string;
  readonly changed: boolean;
}

export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    readonly readFile: (
      input: ProjectReadFileInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
    /** Replaces a unique literal match on one 1-based line; every byte outside it is preserved. */
    readonly replaceText: (input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly line: number;
      readonly oldText: string;
      readonly newText: string;
    }) => Effect.Effect<
      WorkspaceReplaceTextResult,
      | WorkspaceFileSystemError
      | WorkspaceFileReplaceError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("ec/workspace/WorkspaceFileSystem") {}

/**
 * Test seam: the effect runs inside the mutation permit after replaceText has
 * read the file and before it writes, letting a test hold one mutation while a
 * second caller contends for the permit. Production keeps the default no-op.
 */
export const WorkspaceFileMutationGate = Context.Reference<Effect.Effect<void>>(
  "ec/workspace/WorkspaceFileMutationGate",
  { defaultValue: () => Effect.void },
);

/** Fires when a mutation has to wait because another mutation holds the permit. */
export const WorkspaceFileMutationQueue = Context.Reference<Effect.Effect<void>>(
  "ec/workspace/WorkspaceFileMutationQueue",
  { defaultValue: () => Effect.void },
);

const UTF8_BOM = "\uFEFF";

async function startsWithUtf8Bom(filePath: string): Promise<boolean> {
  const handle = await NodeFSP.open(
    filePath,
    // O_NONBLOCK keeps a FIFO with no writer from hanging the save.
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(3), 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

/**
 * Opens like readFile: a non-blocking no-follow open so a FIFO or a swapped-in
 * symlink cannot hang or redirect the read, then fstat to reject non-files.
 */
const readExistingFileBytes = Effect.fn("WorkspaceFileSystem.readExistingFileBytes")(function* (
  input: { readonly cwd: string; readonly relativePath: string },
  realTargetPath: string,
) {
  const operationError =
    (operation: WorkspaceFileSystemOperationError["operation"]) => (cause: unknown) =>
      new WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: realTargetPath,
        operationPath: realTargetPath,
        operation,
        cause,
      });
  const initialStat = yield* Effect.tryPromise({
    try: () => NodeFSP.stat(realTargetPath),
    catch: (cause) =>
      (cause as NodeJS.ErrnoException).code === "ENOENT" ||
      (cause as NodeJS.ErrnoException).code === "ENOTDIR"
        ? new WorkspaceFileReplaceError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            failure: "file-missing",
            detail: "The file does not exist.",
          })
        : operationError("stat")(cause),
  });
  if (!initialStat.isFile()) {
    return yield* new WorkspacePathNotFileError({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
      resolvedPath: realTargetPath,
    });
  }
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        NodeFSP.open(
          realTargetPath,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NONBLOCK ?? 0) |
            (NodeFS.constants.O_NOFOLLOW ?? 0),
        ),
      catch: (cause) =>
        (cause as NodeJS.ErrnoException).code === "ENOENT" ||
        (cause as NodeJS.ErrnoException).code === "ENOTDIR"
          ? new WorkspaceFileReplaceError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              failure: "file-missing",
              detail: "The file does not exist.",
            })
          : operationError("open")(cause),
    }),
    (handle) =>
      Effect.gen(function* () {
        const stat = yield* Effect.tryPromise({
          try: () => handle.stat(),
          catch: operationError("stat"),
        });
        if (!stat.isFile()) {
          return yield* new WorkspacePathNotFileError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
          });
        }
        return yield* Effect.tryPromise({
          try: () => handle.readFile(),
          catch: operationError("read"),
        });
      }),
    (handle) =>
      Effect.tryPromise({
        try: () => handle.close(),
        catch: operationError("close"),
      }),
  );
});

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // One permit from the first read through the write. A waiter signals before it
  // parks, so a test can see contention without polling.
  const mutationGate = yield* WorkspaceFileMutationGate;
  const mutationQueue = yield* WorkspaceFileMutationQueue;
  const mutationLock = yield* Ref.make<{
    readonly held: boolean;
    readonly waiters: ReadonlyArray<Deferred.Deferred<void>>;
  }>({ held: false, waiters: [] });
  const acquireMutation = Effect.gen(function* () {
    const ticket = yield* Deferred.make<void>();
    const acquired = yield* Ref.modify(mutationLock, (state) =>
      state.held
        ? ([false, { held: true, waiters: [...state.waiters, ticket] }] as const)
        : ([true, { held: true, waiters: state.waiters }] as const),
    );
    if (!acquired) {
      yield* mutationQueue;
      yield* Deferred.await(ticket);
    }
  });
  const releaseMutation = Effect.gen(function* () {
    const next = yield* Ref.modify(mutationLock, (state) => {
      const [head, ...rest] = state.waiters;
      return head === undefined
        ? ([undefined, { held: false, waiters: [] }] as const)
        : ([head, { held: true, waiters: rest }] as const);
    });
    if (next) yield* Deferred.succeed(next, undefined);
  });
  const withMutation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      acquireMutation,
      () => effect,
      () => releaseMutation,
    );

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(
      yield* toHostPath(requestedPath),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (!path.isAbsolute(expandedPath) || isNetworkPath(expandedPath)) return null;
    const stat = yield* fileSystem.stat(expandedPath).pipe(Effect.option);
    // Server state files answer like missing paths, as readFile refuses them.
    if (stat._tag === "None" || (yield* isServerInternalPath(expandedPath))) return null;
    if (stat.value.type === "Directory") return { kind: "directory" } as const;
    if (stat.value.type !== "File") return { kind: "other" } as const;
    let mimeType: string | undefined;
    if (path.extname(expandedPath) === "" && stat.value.size > 0) {
      mimeType = yield* Effect.tryPromise({
        try: async () => {
          const handle = await NodeFSP.open(
            expandedPath,
            NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
          );
          try {
            if (!(await handle.stat()).isFile()) return undefined;
            const buffer = Buffer.alloc(512);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            return fileHeaderMimeType(buffer.subarray(0, bytesRead));
          } finally {
            await handle.close();
          }
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
    return {
      kind: "file",
      byteLength: Number(stat.value.size),
      ...(mimeType === undefined ? {} : { mimeType }),
    } satisfies FilesystemEntryMetadata;
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  // Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
  // Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
  const isInGitFolder = async (absolutePath: string) => {
    if (absolutePath.split(path.sep).some(isGitMetadataName)) return true;
    for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            // Any other failure leaves the folder unknown, so the write is refused.
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );
      // Git recognizes HEAD with commondir or objects/refs as a repository.
      if (head && (commondir || (objects && refs))) return true;
      if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    }
  };

  /**
   * Workspace-relative paths must stay inside the root, symlinks included. An
   * absolute or `~/` path reads a host file in place, such as a report an agent
   * wrote to a temp directory; it gets no root check. A network path does, since
   * Windows signs in to its host with the user's NTLM credentials.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
  ) {
    const requestedPath = input.relativePath;
    const hostPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? expandHomePath(requestedPath, yield* HostProcess.HomeDirectory)
        : yield* toHostPath(requestedPath);
    if (
      isNetworkPath(hostPath) &&
      !KnownWorkspaces.isWithinRoot(path, path.resolve(hostPath), path.resolve(input.cwd))
    ) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (path.isAbsolute(hostPath)) {
      // Native realpath hands Windows a `\\?\` path as written, `..` included,
      // so a network path must be the resolved one the check above approved.
      // Others keep POSIX `link/..` semantics, which resolving first would change.
      const absolutePath = isNetworkPath(hostPath) ? path.resolve(hostPath) : hostPath;
      const realTargetPath = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: absolutePath,
            operationPath: absolutePath,
            operation: "realpath-target",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      );
      return { relativePath: requestedPath, realTargetPath };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      // Storage cleanup removes idle worktrees but keeps their path, so nothing below them exists.
      Effect.catchIf(
        (error) =>
          input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (realWorkspaceRoot === null) {
      return { relativePath: target.relativePath, realTargetPath: null };
    }
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        let candidate = target.absolutePath;
        for (;;) {
          try {
            return {
              realTargetPath: path.join(
                await NodeFSP.realpath(candidate),
                path.relative(candidate, target.absolutePath),
              ),
              exists: candidate === target.absolutePath,
            };
          } catch (error) {
            if (!input.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
            // Like writes, missing reads must check the nearest existing ancestor.
            // An existing entry that cannot resolve is a dangling link, not absence.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              (cause: NodeJS.ErrnoException) => {
                if (cause.code !== "ENOENT") throw cause;
                return false;
              },
            );
            if (exists || path.dirname(candidate) === candidate) throw error;
            candidate = path.dirname(candidate);
          }
        }
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    if (!isInsideRealRoot(realWorkspaceRoot, resolved.realTargetPath)) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: resolved.realTargetPath,
      });
    }
    return {
      relativePath: target.relativePath,
      realTargetPath: resolved.exists ? resolved.realTargetPath : null,
    };
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    if (yield* isServerInternalPath(realTargetPath)) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking opens prevent FIFO hangs before stat rejects them; Windows lacks the flag.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      ),
      (handle) =>
        Effect.gen(function* () {
          if (handle === null) return absentResult;
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const bytesToRead = Math.min(stat.size, PROJECT_READ_FILE_MAX_BYTES);
          const buffer = Buffer.alloc(bytesToRead);
          let offset = 0;
          while (offset < bytesToRead) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, offset, bytesToRead - offset, offset),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "read",
                  cause,
                }),
            });
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          const fileBytes = buffer.subarray(0, offset);
          const truncated = stat.size > PROJECT_READ_FILE_MAX_BYTES;
          const binaryFileError = () =>
            new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          if (fileBytes.includes(0)) return yield* binaryFileError();
          // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
          // Streaming decode drops a character the byte limit split, instead of rejecting it.
          const contents = yield* Effect.try({
            try: () =>
              new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, { stream: truncated }),
            catch: binaryFileError,
          });
          return { relativePath: target.relativePath, contents, byteLength: stat.size, truncated };
        }),
      (handle) =>
        handle === null
          ? Effect.void
          : Effect.tryPromise({
              try: () => handle.close(),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "close",
                  cause,
                }),
            }),
    );
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: Pick<ProjectWriteFileInput, "cwd" | "relativePath">,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const realTargetPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return path.join(realWorkspaceRoot, ...segments);
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const inGitFolder = Effect.fn("WorkspaceFileSystem.inGitFolder")((checkedPath: string) =>
      Effect.tryPromise({
        try: () => isInGitFolder(checkedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: checkedPath,
            operation: "stat",
            cause,
          }),
      }),
    );
    if (
      !isInsideRealRoot(realWorkspaceRoot, realTargetPath) ||
      (yield* inGitFolder(realTargetPath)) ||
      (yield* inGitFolder(namedTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realTargetPath };
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    const realTargetPath = target.realTargetPath;
    const replacesFile = yield* fileSystem
      .exists(realTargetPath)
      .pipe(Effect.orElseSucceed(() => false));
    // readFile decodes the BOM away, so an editor save would otherwise drop it from the file.
    const keepsBom =
      replacesFile &&
      !input.contents.startsWith(UTF8_BOM) &&
      (yield* Effect.promise(() => startsWithUtf8Bom(realTargetPath)));
    const contents = keepsBom ? UTF8_BOM + input.contents : input.contents;

    yield* fileSystem.makeDirectory(path.dirname(realTargetPath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: path.dirname(realTargetPath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    yield* Effect.tryPromise({
      // A symlink swapped in after the check is not followed. Windows lacks O_NOFOLLOW.
      try: () =>
        NodeFSP.writeFile(realTargetPath, contents, {
          flag:
            NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_TRUNC |
            (NodeFS.constants.O_NOFOLLOW ?? 0),
        }),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
          operationPath: realTargetPath,
          operation: "write-file",
          cause,
        }),
    });
    // Editor autosave overwrites existing files, which leaves the indexed paths unchanged, and
    // fff's watcher applies the new contents on its own. A forced rescan re-walks the whole
    // workspace, and the save would wait for it.
    if (!replacesFile) {
      yield* workspaceEntries.refresh(input.cwd);
    }
    return { relativePath: target.relativePath };
  });

  const replaceText: WorkspaceFileSystem["Service"]["replaceText"] = Effect.fn(
    "WorkspaceFileSystem.replaceText",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    const realTargetPath = target.realTargetPath;
    const reject = (failure: WorkspaceFileReplaceError["failure"], detail: string) =>
      new WorkspaceFileReplaceError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: realTargetPath,
        failure,
        detail,
      });
    if (!Number.isInteger(input.line) || input.line < 1) {
      return yield* reject(
        "invalid-input",
        `Line must be a positive 1-based integer, got ${input.line}.`,
      );
    }
    if (input.oldText.length === 0) {
      return yield* reject("invalid-input", "Search text must not be empty.");
    }
    if (input.oldText.length > WORKSPACE_REPLACE_MAX_OLD_CHARS) {
      return yield* reject("invalid-input", WORKSPACE_REPLACE_OLD_MAX_LENGTH_MESSAGE);
    }
    if (input.newText.length > WORKSPACE_REPLACE_MAX_NEW_CHARS) {
      return yield* reject("invalid-input", WORKSPACE_REPLACE_NEW_MAX_LENGTH_MESSAGE);
    }
    if (
      input.oldText.includes("\n") ||
      input.oldText.includes("\r") ||
      input.newText.includes("\n") ||
      input.newText.includes("\r")
    ) {
      return yield* reject(
        "invalid-input",
        "Search and replacement text must not contain CR or LF.",
      );
    }

    const fileBytes = yield* readExistingFileBytes(input, realTargetPath);
    yield* mutationGate;
    const binaryError = () =>
      new WorkspaceBinaryFileError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: realTargetPath,
      });
    if (fileBytes.includes(0)) return yield* binaryError();
    // Same 'binary' as readFile: a splice never decodes, but a file it cannot
    // decode is not text it should edit.
    yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(fileBytes),
      catch: binaryError,
    });

    // Lines are byte ranges ending before each \n; a final newline starts no line.
    let lineStart = 0;
    let lineNumber = 0;
    let lineEnd = -1;
    for (let index = 0; index <= fileBytes.length; index += 1) {
      const atEnd = index === fileBytes.length;
      if (!atEnd && fileBytes[index] !== 0x0a) continue;
      if (atEnd && index === lineStart) break;
      lineNumber += 1;
      if (lineNumber === input.line) {
        lineEnd = index;
        break;
      }
      lineStart = index + 1;
    }
    if (lineEnd === -1) {
      return yield* reject("line-past-end", `Line ${input.line} does not exist.`);
    }

    // A leading UTF-8 BOM belongs to the file, not line 1's text: starting the
    // range after it keeps a match from consuming bytes the splice must keep.
    if (
      input.line === 1 &&
      fileBytes[0] === 0xef &&
      fileBytes[1] === 0xbb &&
      fileBytes[2] === 0xbf
    ) {
      lineStart = 3;
    }

    // `old` cannot span a line boundary (no \n), so byte matches inside the range are the rule.
    const oldBytes = Buffer.from(input.oldText, "utf8");
    let matchIndex = -1;
    let occurrences = 0;
    for (let searchFrom = lineStart; ;) {
      const at = fileBytes.indexOf(oldBytes, searchFrom);
      if (at === -1 || at >= lineEnd) break;
      occurrences += 1;
      if (occurrences > 1) break;
      matchIndex = at;
      searchFrom = at + 1; // overlaps count toward ambiguity
    }
    if (occurrences === 0) {
      return yield* reject("match-missing", `Line ${input.line} does not contain the search text.`);
    }
    if (occurrences > 1) {
      return yield* reject(
        "match-ambiguous",
        `Line ${input.line} contains the search text more than once.`,
      );
    }

    const lineText = fileBytes.subarray(lineStart, lineEnd).toString("utf8");
    const matchCharStart = fileBytes.subarray(lineStart, matchIndex).toString("utf8").length;
    const excerpt = (text: string, matchStart: number, matchLength: number) =>
      text.slice(
        Math.max(0, matchStart - REPLACE_EXCERPT_RADIUS),
        Math.min(text.length, matchStart + matchLength + REPLACE_EXCERPT_RADIUS),
      );
    const before = excerpt(lineText, matchCharStart, input.oldText.length);
    const afterLine =
      lineText.slice(0, matchCharStart) +
      input.newText +
      lineText.slice(matchCharStart + input.oldText.length);
    const after = excerpt(afterLine, matchCharStart, input.newText.length);

    if (input.oldText === input.newText) {
      return {
        relativePath: target.relativePath,
        line: input.line,
        before,
        after,
        changed: false,
      };
    }

    const nextBytes = Buffer.concat([
      fileBytes.subarray(0, matchIndex),
      Buffer.from(input.newText, "utf8"),
      fileBytes.subarray(matchIndex + oldBytes.length),
    ]);
    const fileChanged = () =>
      reject("file-changed", "The file changed while the edit was being prepared; retry.");
    const recheck = yield* readExistingFileBytes(input, realTargetPath).pipe(
      Effect.mapError((error) =>
        error._tag === "WorkspacePathNotFileError" ||
        (error._tag === "WorkspaceFileReplaceError" && error.failure === "file-missing")
          ? fileChanged()
          : error,
      ),
    );
    if (!recheck.equals(fileBytes)) return yield* fileChanged();
    // O_TRUNC requires O_CREAT on Windows, so the open is write-only without
    // create — a file removed after the check fails here instead of being
    // recreated — and the truncate is an explicit call on the handle.
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_WRONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
          ),
        catch: (cause) =>
          (cause as NodeJS.ErrnoException).code === "ENOENT" ||
          (cause as NodeJS.ErrnoException).code === "ENOTDIR"
            ? fileChanged()
            : new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "open",
                cause,
              }),
      }),
      (handle) =>
        Effect.tryPromise({
          try: async () => {
            await handle.truncate(0);
            await handle.writeFile(nextBytes);
          },
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "write-file",
              cause,
            }),
        }),
      (handle) =>
        Effect.tryPromise({
          try: () => handle.close(),
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "close",
              cause,
            }),
        }),
    );
    return {
      relativePath: target.relativePath,
      line: input.line,
      before,
      after,
      changed: true,
    };
  });

  return WorkspaceFileSystem.of({
    getMetadata,
    readFile,
    writeFile: (input) => withMutation(writeFile(input)),
    replaceText: (input) => withMutation(replaceText(input)),
  });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
