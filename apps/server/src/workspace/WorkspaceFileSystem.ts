// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectReadFileSliceInput,
  ProjectReadFileSliceResult,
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
import { makeReadFileSlice } from "./WorkspaceFileSlicePreview.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import {
  openWorkspacePublisher,
  WorkspacePublisherBinary,
  WorkspacePublisherError,
} from "./WorkspacePublisher.ts";
import type * as Scope from "effect/Scope";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;
const WORKSPACE_REPLACE_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const WORKSPACE_REPLACE_MAX_HUNK_LINES = 60;
const REPLACE_CONTEXT_LINES = 3;
const REPLACE_LINE_DRIFT_WINDOW = 5;
const REPLACE_ERROR_LINE_MAX_CHARS = 200;

const normalizeLineEndings = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const isPlainPathComponent = (part: string) =>
  part.length > 0 && part !== "." && part !== ".." && !/[\\:\0]/.test(part);

// NTFS compares names with a simple per-code-point upcase table, so keep each code point's width.
const upcaseNtfsName = (name: string) =>
  Array.from(name, (char) => {
    const upper = char.toUpperCase();
    return Array.from(upper).length === 1 ? upper : char;
  }).join("");

/**
 * Maps an `old: ""` creation path to the plain `/`-separated path `prepareMissing` accepts, using
 * the server platform's separators and absolute-path rules. Absolute spellings must name `root`
 * component by component; leading `.` components are dropped in both forms.
 */
export const resolveMissingFileRelativePath = (
  platform: NodeJS.Platform,
  root: string,
  requestedPath: string,
): { readonly relativePath: string } | { readonly rejected: "outside" | "invalid" } => {
  if (requestedPath.includes("\0")) return { rejected: "invalid" };
  const windows = platform === "win32";
  const spell = (value: string) => (windows ? value.replaceAll("\\", "/") : value);
  const fold = windows ? upcaseNtfsName : (name: string) => name;
  const requested = spell(requestedPath).split("/");
  let parts = requested;
  if ((windows ? NodePath.win32 : NodePath.posix).isAbsolute(requestedPath)) {
    const rootParts = spell(root).replace(/\/+$/, "").split("/");
    const underRoot =
      requested.length >= rootParts.length &&
      rootParts.every((part, index) => fold(part) === fold(requested[index]!));
    if (!underRoot) return { rejected: "outside" };
    parts = requested.slice(rootParts.length);
  }
  const named = parts.findIndex((part) => part !== ".");
  parts = named === -1 ? [] : parts.slice(named);
  return parts.every(isPlainPathComponent)
    ? { relativePath: parts.join("/") }
    : { rejected: "invalid" };
};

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
    recoveryFailure: Schema.optional(Schema.Struct({ cause: Schema.Defect() })),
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

export const WORKSPACE_REPLACE_MAX_OLD_CHARS = 64_000;
export const WORKSPACE_REPLACE_MAX_NEW_CHARS = 128_000;
export const WORKSPACE_REPLACE_OLD_MAX_LENGTH_MESSAGE =
  "old exceeds max length of 64,000 characters (`new` max is 128,000 characters); split larger edits into sequential hunks.";
export const WORKSPACE_REPLACE_NEW_MAX_LENGTH_MESSAGE =
  "new exceeds max length of 128,000 characters (`old` max is 64,000 characters); split larger edits into sequential hunks.";

export interface WorkspaceReplaceTextResult {
  readonly relativePath: string;
  readonly line: number;
  readonly endLine: number;
  readonly removedLines: number;
  readonly addedLines: number;
  /** Full untruncated edited lines when removedLines + addedLines <= WORKSPACE_REPLACE_MAX_HUNK_LINES. */
  readonly before: string;
  readonly after: string;
  /** Up to 3 unchanged lines immediately before and after the edited hunk. */
  readonly contextBefore: ReadonlyArray<string>;
  readonly contextAfter: ReadonlyArray<string>;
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
    /** Reads a bounded line or symbol slice strictly inside a known workspace. */
    readonly readFileSlice: (
      input: ProjectReadFileSliceInput,
    ) => Effect.Effect<
      ProjectReadFileSliceResult,
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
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
    readonly prepareMissing: (input: {
      readonly cwd: string;
      readonly authority: NodeFSP.FileHandle;
      readonly registeredWorktree?: boolean;
      readonly relativePath: string;
      readonly newText: string;
      readonly line?: number | undefined;
    }) => Effect.Effect<
      { readonly publish: Effect.Effect<WorkspaceReplaceTextResult, WorkspacePublisherError> },
      WorkspacePublisherError | KnownWorkspaces.UnknownWorkspaceError,
      Scope.Scope
    >;
    /** Replaces a unique literal match (single- or multi-line) with EOL preservation. */
    readonly replaceText: (input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly line?: number | undefined;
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
const withExistingFileBytes = Effect.fn("WorkspaceFileSystem.readExistingFileBytes")(function* <
  A,
  E,
  R,
>(
  input: { readonly cwd: string; readonly relativePath: string },
  realTargetPath: string,
  maxBytes: number,
  access: "read" | "write",
  use: (handle: NodeFSP.FileHandle, bytes: Buffer) => Effect.Effect<A, E, R>,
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
  const fileTooLarge = (size: number) =>
    new WorkspaceFileReplaceError({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
      resolvedPath: realTargetPath,
      failure: "invalid-input",
      detail: `File size (${size} bytes) exceeds the ${maxBytes} byte replace limit.`,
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
  if (initialStat.size > maxBytes) {
    return yield* fileTooLarge(initialStat.size);
  }
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        NodeFSP.open(
          realTargetPath,
          (access === "write" ? NodeFS.constants.O_RDWR : NodeFS.constants.O_RDONLY) |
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
        if (stat.size > maxBytes) {
          return yield* fileTooLarge(stat.size);
        }
        const bytes = yield* Effect.tryPromise({
          try: () => handle.readFile(),
          catch: operationError("read"),
        });
        return yield* use(handle, bytes);
      }),
    (handle) =>
      Effect.tryPromise({
        try: () => handle.close(),
        catch: operationError("close"),
      }),
  );
});

async function writeFileBytesAt(
  handle: NodeFSP.FileHandle,
  bytes: Buffer,
  offset: number,
): Promise<number> {
  const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
  if (bytesWritten === 0) throw new Error("File write made no progress.");
  return offset + bytesWritten;
}

async function restoreExistingFileBytes(
  handle: NodeFSP.FileHandle,
  original: Buffer,
  replacement: Buffer,
  written: number,
): Promise<void> {
  const expectedSize = Math.max(original.length, written);
  const conflict = () => new Error("File contents changed during the replacement.");
  if ((await handle.stat()).size !== expectedSize) throw conflict();

  // Check the bytes we wrote and the untouched suffix before restoring either.
  const scratch = Buffer.alloc(Math.min(expectedSize, 64 * 1024));
  for (const [bytes, start, end] of [
    [replacement, 0, written],
    [original, written, original.length],
  ] as const) {
    let position = start;
    while (position < end) {
      const { bytesRead } = await handle.read(
        scratch,
        0,
        Math.min(scratch.length, end - position),
        position,
      );
      if (
        bytesRead === 0 ||
        !scratch.subarray(0, bytesRead).equals(bytes.subarray(position, position + bytesRead))
      ) {
        throw conflict();
      }
      position += bytesRead;
    }
  }
  if ((await handle.stat()).size !== expectedSize) throw conflict();

  const prefix = original.subarray(0, written);
  let restored = 0;
  while (restored < prefix.length) {
    restored = await writeFileBytesAt(handle, prefix, restored);
  }
  if (written > original.length) await handle.truncate(original.length);
}

async function replaceExistingFileBytes(
  handle: NodeFSP.FileHandle,
  original: Buffer,
  replacement: Buffer,
): Promise<{ cause: unknown; recoveryFailure?: { cause: unknown } } | undefined> {
  let written = 0;
  try {
    while (written < replacement.length) {
      written = await writeFileBytesAt(handle, replacement, written);
    }
    if (replacement.length < original.length) await handle.truncate(replacement.length);
  } catch (cause) {
    if (written > 0) {
      try {
        await restoreExistingFileBytes(handle, original, replacement, written);
      } catch (recoveryCause) {
        return { cause, recoveryFailure: { cause: recoveryCause } };
      }
    }
    return { cause };
  }
}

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
  const publisherBinary = yield* WorkspacePublisherBinary;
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
  }, withMutation);

  const prepareMissing: WorkspaceFileSystem["Service"]["prepareMissing"] = Effect.fn(
    "WorkspaceFileSystem.prepareMissing",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const components = input.relativePath.split("/");
    if (!components.every(isPlainPathComponent)) {
      return yield* new WorkspacePublisherError({
        detail: "Expected a plain workspace-relative file path.",
        reason: "invalid",
      });
    }
    if (input.line !== undefined && input.line !== 1) {
      return yield* new WorkspacePublisherError({
        detail: "A missing file can only start at line 1.",
        reason: "invalid",
      });
    }
    if (input.newText.length > WORKSPACE_REPLACE_MAX_NEW_CHARS) {
      return yield* new WorkspacePublisherError({
        detail: WORKSPACE_REPLACE_NEW_MAX_LENGTH_MESSAGE,
        reason: "invalid",
      });
    }
    const contents = Buffer.from(input.newText);
    if (contents.includes(0) || contents.toString("utf8") !== input.newText) {
      return yield* new WorkspacePublisherError({
        detail: "Missing-file contents must be valid Unicode text without NUL bytes.",
        reason: "invalid",
      });
    }
    const publisher = yield* openWorkspacePublisher(
      input.cwd,
      input.authority,
      input.registeredWorktree === true,
      publisherBinary,
    );
    const lines =
      input.newText === ""
        ? []
        : normalizeLineEndings(input.newText).replace(/\n$/, "").split("\n");
    const emitHunk = lines.length <= WORKSPACE_REPLACE_MAX_HUNK_LINES;
    const result: WorkspaceReplaceTextResult = {
      relativePath: input.relativePath,
      line: 1,
      endLine: Math.max(1, lines.length),
      removedLines: 0,
      addedLines: lines.length,
      before: "",
      after: emitHunk ? lines.join("\n") : "",
      contextBefore: [],
      contextAfter: [],
      changed: true,
    };
    return {
      publish: withMutation(
        mutationGate.pipe(
          Effect.andThen(publisher.publishMissing(components, contents)),
          Effect.tap(() => workspaceEntries.refresh(input.cwd, input.authority)),
          Effect.as(result),
        ),
      ),
    };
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
    if (input.line !== undefined && (!Number.isInteger(input.line) || input.line < 1)) {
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

    const fileBytes = yield* withExistingFileBytes(
      input,
      realTargetPath,
      WORKSPACE_REPLACE_MAX_FILE_BYTES,
      "read",
      (_, bytes) => Effect.succeed(bytes),
    );
    yield* mutationGate;
    const binaryError = () =>
      new WorkspaceBinaryFileError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: realTargetPath,
      });
    if (fileBytes.includes(0)) return yield* binaryError();

    // A leading UTF-8 BOM belongs to the file, not line 1's text; stripping it before
    // decode keeps edits from consuming it and ignoreBOM preserves exact body round-trip.
    const hasBom =
      fileBytes.length >= 3 &&
      fileBytes[0] === 0xef &&
      fileBytes[1] === 0xbb &&
      fileBytes[2] === 0xbf;
    const bodyBytes = hasBom ? fileBytes.subarray(3) : fileBytes;
    const rawBody = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bodyBytes),
      catch: binaryError,
    });

    let normBody: string;
    let normToRaw: Int32Array | null;
    let detectedEol: "\r\n" | "\n";
    if (!rawBody.includes("\r")) {
      normBody = rawBody;
      normToRaw = null;
      detectedEol = "\n";
    } else {
      normBody = normalizeLineEndings(rawBody);
      normToRaw = new Int32Array(normBody.length + 1);
      let crlfCount = 0;
      let lfCount = 0;
      let normPos = 0;
      for (let rawPos = 0; rawPos < rawBody.length;) {
        normToRaw[normPos] = rawPos;
        const ch = rawBody.charCodeAt(rawPos);
        if (ch === 0x0d) {
          if (rawPos + 1 < rawBody.length && rawBody.charCodeAt(rawPos + 1) === 0x0a) {
            crlfCount += 1;
            rawPos += 2;
          } else {
            rawPos += 1;
          }
        } else {
          if (ch === 0x0a) lfCount += 1;
          rawPos += 1;
        }
        normPos += 1;
      }
      normToRaw[normPos] = rawBody.length;
      detectedEol = crlfCount > lfCount ? "\r\n" : "\n";
    }
    const hadTrailingNewline = normBody.endsWith("\n");

    // Lines end before each \n; a trailing newline does not start an extra empty line.
    const lineStarts: number[] = [];
    const lineContentEnds: number[] = [];
    const lineFullEnds: number[] = [];
    for (let start = 0; start < normBody.length;) {
      const nl = normBody.indexOf("\n", start);
      if (nl === -1) {
        lineStarts.push(start);
        lineContentEnds.push(normBody.length);
        lineFullEnds.push(normBody.length);
        break;
      }
      lineStarts.push(start);
      lineContentEnds.push(nl);
      lineFullEnds.push(nl + 1);
      start = nl + 1;
    }
    const lineCount = lineStarts.length;

    const lineNumberAtOffset = (offset: number): number => {
      let lo = 0;
      let hi = lineCount - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (lineStarts[mid]! <= offset) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      return lo + 1;
    };

    const normOld = normalizeLineEndings(input.oldText);
    const normNew = normalizeLineEndings(input.newText);

    const findMatchesStartingInLineRange = (
      firstLine: number,
      lastLine: number,
      maxCount: number,
    ): number[] => {
      if (lineCount === 0 || firstLine > lastLine) return [];
      const startOffset = lineStarts[firstLine - 1]!;
      const endOffsetExclusive = lineFullEnds[lastLine - 1]!;
      const matches: number[] = [];
      for (let searchFrom = startOffset; searchFrom < endOffsetExclusive;) {
        const at = normBody.indexOf(normOld, searchFrom);
        if (at === -1 || at >= endOffsetExclusive) break;
        matches.push(at);
        if (matches.length >= maxCount) break;
        searchFrom = at + 1;
      }
      return matches;
    };

    const formatAroundLines = (startLine: number, endLine: number): string => {
      const lines: string[] = [];
      for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
        const idx = lineNo - 1;
        const raw = normBody.slice(lineStarts[idx]!, lineContentEnds[idx]!);
        const clipped =
          raw.length > REPLACE_ERROR_LINE_MAX_CHARS
            ? `${raw.slice(0, REPLACE_ERROR_LINE_MAX_CHARS)}...`
            : raw;
        lines.push(`${lineNo}| ${clipped}`);
      }
      return lines.join("\n");
    };

    let matchStart: number;
    let matchedLine: number;
    if (input.line !== undefined) {
      if (input.line > lineCount) {
        return yield* reject(
          "line-past-end",
          `Line ${input.line} does not exist (file has ${lineCount} ${lineCount === 1 ? "line" : "lines"}).`,
        );
      }
      const windowStart = Math.max(1, input.line - REPLACE_LINE_DRIFT_WINDOW);
      const windowEnd = Math.min(lineCount, input.line + REPLACE_LINE_DRIFT_WINDOW);
      const exactMatches = findMatchesStartingInLineRange(input.line, input.line, 2);
      if (exactMatches.length === 1) {
        matchStart = exactMatches[0]!;
        matchedLine = input.line;
      } else if (exactMatches.length > 1) {
        return yield* reject(
          "match-ambiguous",
          `Line ${input.line} contains the search text more than once.\nActual lines (L${windowStart}-${windowEnd}):\n${formatAroundLines(windowStart, windowEnd)}`,
        );
      } else {
        const windowMatches = findMatchesStartingInLineRange(windowStart, windowEnd, 2);
        if (windowMatches.length === 1) {
          matchStart = windowMatches[0]!;
          matchedLine = lineNumberAtOffset(matchStart);
        } else if (windowMatches.length === 0) {
          return yield* reject(
            "match-missing",
            `Line ${input.line} does not contain the search text (also checked L${windowStart}-${windowEnd}).\nActual lines (L${windowStart}-${windowEnd}):\n${formatAroundLines(windowStart, windowEnd)}`,
          );
        } else {
          return yield* reject(
            "match-ambiguous",
            `Search text matched multiple times near line ${input.line} (L${windowStart}-${windowEnd}).\nActual lines (L${windowStart}-${windowEnd}):\n${formatAroundLines(windowStart, windowEnd)}`,
          );
        }
      }
    } else {
      const allMatches = findMatchesStartingInLineRange(1, lineCount, 2);
      if (allMatches.length === 1) {
        matchStart = allMatches[0]!;
        matchedLine = lineNumberAtOffset(matchStart);
      } else if (allMatches.length === 0) {
        return yield* reject("match-missing", "Search text was not found in the file.");
      } else {
        return yield* reject(
          "match-ambiguous",
          "Search text matched multiple locations in the file; supply `line` or more surrounding context.",
        );
      }
    }

    const matchEnd = matchStart + normOld.length;
    let effectiveNormNew = normNew;
    if (
      hadTrailingNewline &&
      matchEnd === normBody.length &&
      normOld.endsWith("\n") &&
      normNew.length > 0 &&
      !normNew.endsWith("\n")
    ) {
      effectiveNormNew = `${normNew}\n`;
    }

    const firstLineIdx = matchedLine - 1;
    const prefixOnFirstLine = normBody.slice(lineStarts[firstLineIdx]!, matchStart);
    const lastCharLineIdx = lineNumberAtOffset(matchEnd - 1) - 1;
    let endLine: number;
    let beforeLines: string[];
    let afterLines: string[];
    if (!normOld.endsWith("\n") || matchEnd < lineFullEnds[lastCharLineIdx]!) {
      endLine = lastCharLineIdx + 1;
      const suffixOnLastLine = normBody.slice(matchEnd, lineContentEnds[lastCharLineIdx]!);
      beforeLines = (prefixOnFirstLine + normOld + suffixOnLastLine).split("\n");
      afterLines = (prefixOnFirstLine + effectiveNormNew + suffixOnLastLine).split("\n");
    } else {
      const beforeCore = (prefixOnFirstLine + normOld.slice(0, -1)).split("\n");
      const afterRaw = prefixOnFirstLine + effectiveNormNew;
      if (afterRaw === "") {
        endLine = lastCharLineIdx + 1;
        beforeLines = beforeCore;
        afterLines = [];
      } else if (afterRaw.endsWith("\n") || lastCharLineIdx + 1 >= lineCount) {
        endLine = lastCharLineIdx + 1;
        beforeLines = beforeCore;
        afterLines = (afterRaw.endsWith("\n") ? afterRaw.slice(0, -1) : afterRaw).split("\n");
      } else {
        endLine = lastCharLineIdx + 2;
        const nextLine = normBody.slice(
          lineStarts[lastCharLineIdx + 1]!,
          lineContentEnds[lastCharLineIdx + 1]!,
        );
        beforeLines = [...beforeCore, nextLine];
        afterLines = (afterRaw + nextLine).split("\n");
      }
    }
    const removedLines = beforeLines.length;
    const addedLines = afterLines.length;

    if (normOld === effectiveNormNew) {
      return {
        relativePath: target.relativePath,
        line: matchedLine,
        endLine,
        removedLines,
        addedLines,
        before: "",
        after: "",
        contextBefore: [],
        contextAfter: [],
        changed: false,
      };
    }

    const emitHunk = removedLines + addedLines <= WORKSPACE_REPLACE_MAX_HUNK_LINES;
    const before = emitHunk ? beforeLines.join("\n") : "";
    const after = emitHunk ? afterLines.join("\n") : "";
    const contextBefore: string[] = [];
    const contextAfter: string[] = [];
    if (emitHunk) {
      const contextBeforeStart = Math.max(1, matchedLine - REPLACE_CONTEXT_LINES);
      for (let lineNo = contextBeforeStart; lineNo < matchedLine; lineNo += 1) {
        const idx = lineNo - 1;
        contextBefore.push(normBody.slice(lineStarts[idx]!, lineContentEnds[idx]!));
      }
      const contextAfterEnd = Math.min(lineCount, endLine + REPLACE_CONTEXT_LINES);
      for (let lineNo = endLine + 1; lineNo <= contextAfterEnd; lineNo += 1) {
        const idx = lineNo - 1;
        contextAfter.push(normBody.slice(lineStarts[idx]!, lineContentEnds[idx]!));
      }
    }

    const encodedNew =
      detectedEol === "\r\n" ? effectiveNormNew.replaceAll("\n", "\r\n") : effectiveNormNew;
    const rawMatchStart = normToRaw ? normToRaw[matchStart]! : matchStart;
    const rawMatchEnd = normToRaw ? normToRaw[matchEnd]! : matchEnd;
    const splicedBody = rawBody.slice(0, rawMatchStart) + encodedNew + rawBody.slice(rawMatchEnd);
    const bodyOut = Buffer.from(splicedBody, "utf8");
    const nextBytes = hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyOut]) : bodyOut;
    const fileChanged = () =>
      reject("file-changed", "The file changed while the edit was being prepared; retry.");
    yield* withExistingFileBytes(
      input,
      realTargetPath,
      WORKSPACE_REPLACE_MAX_FILE_BYTES,
      "write",
      (handle, recheck) =>
        Effect.gen(function* () {
          if (!recheck.equals(fileBytes)) return yield* fileChanged();
          const failure = yield* Effect.promise(() =>
            replaceExistingFileBytes(handle, fileBytes, nextBytes),
          );
          if (failure !== undefined) {
            return yield* new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "write-file",
              ...failure,
            });
          }
        }).pipe(Effect.uninterruptible),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "WorkspacePathNotFileError" ||
        (error._tag === "WorkspaceFileReplaceError" &&
          (error.failure === "file-missing" || error.failure === "invalid-input"))
          ? fileChanged()
          : error,
      ),
    );
    return {
      relativePath: target.relativePath,
      line: matchedLine,
      endLine,
      removedLines,
      addedLines,
      before,
      after,
      contextBefore,
      contextAfter,
      changed: true,
    };
  }, withMutation);

  const readFileSlice = makeReadFileSlice({
    path,
    knownWorkspaces,
    toHostPath,
    isServerInternalPath,
    makeOperationError: (fields) => new WorkspaceFileSystemOperationError(fields),
    makePathEscapeError: (fields) => new WorkspaceFilePathEscapeError(fields),
    makeNotFileError: (fields) => new WorkspacePathNotFileError(fields),
  });

  return WorkspaceFileSystem.of({
    getMetadata,
    readFile,
    readFileSlice,
    writeFile,
    prepareMissing,
    replaceText,
  });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
