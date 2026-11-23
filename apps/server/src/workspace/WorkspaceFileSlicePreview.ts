// @effect-diagnostics nodeBuiltinImport:off - Slice previews use native realpath and non-blocking open.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  PROJECT_READ_FILE_SLICE_DEFAULT_MAX_LINES,
  PROJECT_READ_FILE_SLICE_MAX_BYTES,
  PROJECT_READ_FILE_SLICE_MAX_LINES,
  PROJECT_READ_FILE_SLICE_MAX_SOURCE_BYTES,
  type ProjectReadFileSliceInput,
  type ProjectReadFileSliceResult,
} from "@egresscode/contracts";
import { isNetworkPath, isWindowsDrivePath } from "@egresscode/shared/path";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";

import { splitSourceLines } from "../mcp/toolkits/workspace/format.ts";
import {
  detectSymbolLanguage,
  resolveSymbolTarget,
  scanSymbolSpans,
} from "../mcp/toolkits/workspace/symbolSpans.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import type {
  WorkspaceFilePathEscapeError,
  WorkspaceFileSystemError,
  WorkspaceFileSystemOperationError,
  WorkspacePathNotFileError,
} from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const WINDOWS_DRIVE_RELATIVE_PATTERN = /^[a-zA-Z]:(?![/\\])/;

interface ReadFileSliceFs {
  readonly open: typeof NodeFSP.open;
  readonly realpath: typeof NodeFSP.realpath;
  readonly stat: typeof NodeFSP.stat;
  readonly lstat: typeof NodeFSP.lstat;
  readonly readlink: typeof NodeFSP.readlink;
}

interface ReadFileSliceDeps {
  readonly path: Path.Path;
  readonly knownWorkspaces: KnownWorkspaces.KnownWorkspaces["Service"];
  readonly toHostPath: (requestedPath: string) => Effect.Effect<string>;
  readonly isServerInternalPath: (filePath: string) => Effect.Effect<boolean>;
  readonly fs?: ReadFileSliceFs | undefined;
  readonly makeOperationError: (input: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
    readonly resolvedPath: string;
    readonly operationPath: string;
    readonly operation: WorkspaceFileSystemOperationError["operation"];
    readonly cause: unknown;
  }) => WorkspaceFileSystemOperationError;
  readonly makePathEscapeError: (input: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
    readonly resolvedWorkspaceRoot: string;
    readonly resolvedPath: string;
  }) => WorkspaceFilePathEscapeError;
  readonly makeNotFileError: (input: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
    readonly resolvedPath: string;
  }) => WorkspacePathNotFileError;
}

const isHomePath = (value: string): boolean =>
  value === "~" || value.startsWith("~/") || value.startsWith("~\\");

const isInsideRealRoot = (path: Path.Path, realWorkspaceRoot: string, realPath: string): boolean =>
  KnownWorkspaces.isWithinRoot(path, realPath, realWorkspaceRoot);

const makeEmptyResult = (
  status: "missing_root" | "missing_file",
  resolvedRelativePath: string,
): ProjectReadFileSliceResult => ({
  status,
  exists: false,
  resolvedRelativePath,
  startLine: 1,
  endLine: 0,
  totalLines: 0,
  clampedToEof: false,
  pastEof: false,
  truncated: false,
  contents: "",
  byteLength: 0,
  mtimeMs: null,
  modifiedSinceRead: false,
});

const decodeUtf8Strict = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

const truncateUtf8String = (value: string, maxBytes: number): string => {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    let end = mid;
    if (end > 0) {
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (Buffer.byteLength(value.slice(0, end), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
};

const sliceLinesToByteCap = (
  lines: ReadonlyArray<string>,
  startLine: number,
  endLine: number,
  maxBytes: number,
): {
  readonly contents: string;
  readonly endLine: number;
  readonly byteLength: number;
  readonly byteTruncated: boolean;
} => {
  const selected: string[] = [];
  let totalBytes = 0;
  let byteTruncated = false;

  for (let lineNumber = startLine; lineNumber <= endLine; lineNumber += 1) {
    const line = lines[lineNumber - 1]!;
    const lineBytes = Buffer.byteLength(line, "utf8");
    const separatorBytes = selected.length > 0 ? 1 : 0;
    if (totalBytes + separatorBytes + lineBytes <= maxBytes) {
      selected.push(line);
      totalBytes += separatorBytes + lineBytes;
      continue;
    }
    byteTruncated = true;
    if (selected.length === 0) {
      const clipped = truncateUtf8String(line, maxBytes);
      selected.push(clipped);
      totalBytes = Buffer.byteLength(clipped, "utf8");
    }
    break;
  }

  return {
    contents: selected.join("\n"),
    endLine: selected.length === 0 ? 0 : startLine + selected.length - 1,
    byteLength: totalBytes,
    byteTruncated,
  };
};

async function resolveMissingRootAncestor(
  path: Path.Path,
  fs: ReadFileSliceFs,
  lexicalRoot: string,
): Promise<{ readonly ancestor: string; readonly canonicalRoot: string } | null> {
  let candidate = lexicalRoot;
  for (;;) {
    try {
      const realCandidate = await fs.realpath(candidate);
      return {
        ancestor: candidate,
        canonicalRoot: path.join(realCandidate, path.relative(candidate, lexicalRoot)),
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return null;
      }
      const entry = await fs.lstat(candidate).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return null;
        throw cause;
      });
      if (entry !== null || path.dirname(candidate) === candidate) {
        return null;
      }
      candidate = path.dirname(candidate);
    }
  }
}

async function resolveTargetRealPath(
  path: Path.Path,
  fs: ReadFileSliceFs,
  candidateTargetPath: string,
): Promise<{ readonly realTargetPath: string; readonly exists: boolean }> {
  let candidate = candidateTargetPath;
  for (;;) {
    try {
      const realCandidate = await fs.realpath(candidate);
      return {
        realTargetPath: path.join(realCandidate, path.relative(candidate, candidateTargetPath)),
        exists: candidate === candidateTargetPath,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
      const entry = await fs.lstat(candidate).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return null;
        throw cause;
      });
      if (entry !== null) {
        if (entry.isSymbolicLink()) {
          const linkTarget = await fs.readlink(candidate);
          const resolvedLink = path.resolve(path.dirname(candidate), linkTarget);
          return {
            realTargetPath: path.join(resolvedLink, path.relative(candidate, candidateTargetPath)),
            exists: false,
          };
        }
        throw error;
      }
      if (path.dirname(candidate) === candidate) {
        throw error;
      }
      candidate = path.dirname(candidate);
    }
  }
}

export const makeReadFileSlice = (
  deps: ReadFileSliceDeps,
): ((
  input: ProjectReadFileSliceInput,
) => Effect.Effect<
  ProjectReadFileSliceResult,
  | WorkspaceFileSystemError
  | WorkspacePaths.WorkspacePathOutsideRootError
  | KnownWorkspaces.UnknownWorkspaceError
>) =>
  Effect.fn("WorkspaceFileSystem.readFileSlice")(function* (input) {
    const { path, knownWorkspaces, toHostPath, isServerInternalPath } = deps;
    const fs: ReadFileSliceFs = deps.fs ?? NodeFSP;
    const outsideRootError = () =>
      new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.path,
      });

    if (
      input.cwd.includes("\0") ||
      input.path.includes("\0") ||
      isHomePath(input.cwd) ||
      isHomePath(input.path) ||
      WINDOWS_DRIVE_RELATIVE_PATTERN.test(input.path)
    ) {
      return yield* outsideRootError();
    }

    const hostCwd = yield* toHostPath(input.cwd);
    if (!path.isAbsolute(hostCwd)) {
      return yield* outsideRootError();
    }
    const lexicalRoot = path.resolve(hostCwd);

    const hostTarget = yield* toHostPath(input.path);
    if (
      !path.isAbsolute(hostTarget) &&
      (isWindowsDrivePath(hostTarget) || isNetworkPath(hostTarget))
    ) {
      return yield* outsideRootError();
    }
    if (
      isNetworkPath(hostTarget) &&
      !KnownWorkspaces.isWithinRoot(path, path.resolve(hostTarget), lexicalRoot)
    ) {
      return yield* outsideRootError();
    }

    const lexicalTarget = path.isAbsolute(hostTarget)
      ? path.resolve(hostTarget)
      : path.resolve(lexicalRoot, hostTarget);
    if (!KnownWorkspaces.isWithinRoot(path, lexicalTarget, lexicalRoot)) {
      return yield* outsideRootError();
    }

    const relativeHostPath = path.relative(lexicalRoot, lexicalTarget);
    const resolvedRelativePath = relativeHostPath.replaceAll(path.sep, "/");
    if (
      resolvedRelativePath.length === 0 ||
      resolvedRelativePath === "." ||
      resolvedRelativePath === ".." ||
      resolvedRelativePath.startsWith("../") ||
      path.isAbsolute(resolvedRelativePath)
    ) {
      return yield* outsideRootError();
    }

    if (yield* isServerInternalPath(lexicalRoot)) {
      return yield* outsideRootError();
    }

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => fs.realpath(lexicalRoot),
      catch: (cause) =>
        deps.makeOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.path,
          resolvedPath: lexicalTarget,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      Effect.catchIf(
        (error) => {
          const code = (error.cause as NodeJS.ErrnoException).code;
          return code === "ENOENT" || code === "ENOTDIR";
        },
        () => Effect.succeed(null),
      ),
    );

    if (realWorkspaceRoot === null) {
      const missingRoot = yield* Effect.promise(() =>
        resolveMissingRootAncestor(path, fs, lexicalRoot),
      );
      if (missingRoot === null) {
        return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: input.cwd });
      }
      if (yield* isServerInternalPath(missingRoot.canonicalRoot)) {
        return yield* outsideRootError();
      }
      let isKnownMissingRoot = yield* knownWorkspaces.contains(missingRoot.canonicalRoot);
      // Fallback handles OS root aliases (e.g. /var or Windows 8.3 temp paths) when ancestor is above workspaces.
      if (
        !isKnownMissingRoot &&
        missingRoot.canonicalRoot !== lexicalRoot &&
        !(yield* knownWorkspaces.contains(missingRoot.ancestor))
      ) {
        isKnownMissingRoot = yield* knownWorkspaces.contains(lexicalRoot);
      }
      if (!isKnownMissingRoot) {
        return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: input.cwd });
      }
      return makeEmptyResult("missing_root", resolvedRelativePath);
    }

    if (yield* isServerInternalPath(realWorkspaceRoot)) {
      return yield* outsideRootError();
    }
    if (!(yield* knownWorkspaces.contains(realWorkspaceRoot))) {
      return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: input.cwd });
    }

    const candidateTargetPath = path.join(realWorkspaceRoot, relativeHostPath);
    const resolvedTarget = yield* Effect.tryPromise({
      try: () => resolveTargetRealPath(path, fs, candidateTargetPath),
      catch: (cause) =>
        deps.makeOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.path,
          resolvedPath: candidateTargetPath,
          operationPath: candidateTargetPath,
          operation: "realpath-target",
          cause,
        }),
    });

    if (!isInsideRealRoot(path, realWorkspaceRoot, resolvedTarget.realTargetPath)) {
      return yield* deps.makePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.path,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: resolvedTarget.realTargetPath,
      });
    }

    if (yield* isServerInternalPath(resolvedTarget.realTargetPath)) {
      return yield* outsideRootError();
    }

    if (!resolvedTarget.exists) {
      return makeEmptyResult("missing_file", resolvedRelativePath);
    }

    const { realTargetPath } = resolvedTarget;
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () =>
          fs.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY |
              (NodeFS.constants.O_NONBLOCK ?? 0) |
              (NodeFS.constants.O_NOFOLLOW ?? 0),
          ),
        catch: (cause) =>
          deps.makeOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.path,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => {
            const code = (error.cause as NodeJS.ErrnoException).code;
            return code === "ENOENT" || code === "ENOTDIR";
          },
          () => Effect.succeed(null),
        ),
      ),
      (handle) =>
        Effect.gen(function* () {
          if (handle === null) {
            return makeEmptyResult("missing_file", resolvedRelativePath);
          }
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              deps.makeOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.path,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* deps.makeNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.path,
              resolvedPath: realTargetPath,
            });
          }

          // Post-open TOCTOU defense: verify target still resolves inside realWorkspaceRoot
          // and still refers to the same descriptor as the opened handle.
          const postOpenRealPath = yield* Effect.tryPromise({
            try: () => fs.realpath(realTargetPath),
            catch: (cause) =>
              deps.makeOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.path,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "realpath-target",
                cause,
              }),
          }).pipe(
            Effect.catchIf(
              (error) => {
                const code = (error.cause as NodeJS.ErrnoException).code;
                return code === "ENOENT" || code === "ENOTDIR";
              },
              () => Effect.succeed(null),
            ),
          );
          if (postOpenRealPath === null) {
            return makeEmptyResult("missing_file", resolvedRelativePath);
          }
          if (!isInsideRealRoot(path, realWorkspaceRoot, postOpenRealPath)) {
            return yield* deps.makePathEscapeError({
              workspaceRoot: input.cwd,
              relativePath: input.path,
              resolvedWorkspaceRoot: realWorkspaceRoot,
              resolvedPath: postOpenRealPath,
            });
          }
          if (yield* isServerInternalPath(postOpenRealPath)) {
            return yield* outsideRootError();
          }
          const pathStat = yield* Effect.tryPromise({
            try: () => fs.stat(postOpenRealPath),
            catch: (cause) =>
              deps.makeOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.path,
                resolvedPath: postOpenRealPath,
                operationPath: postOpenRealPath,
                operation: "stat",
                cause,
              }),
          }).pipe(
            Effect.catchIf(
              (error) => {
                const code = (error.cause as NodeJS.ErrnoException).code;
                return code === "ENOENT" || code === "ENOTDIR";
              },
              () => Effect.succeed(null),
            ),
          );
          if (pathStat === null) {
            return makeEmptyResult("missing_file", resolvedRelativePath);
          }
          const descriptorMatches =
            stat.dev === pathStat.dev &&
            (stat.ino === 0 || stat.ino === pathStat.ino) &&
            stat.size === pathStat.size;
          if (!descriptorMatches) {
            return yield* deps.makePathEscapeError({
              workspaceRoot: input.cwd,
              relativePath: input.path,
              resolvedWorkspaceRoot: realWorkspaceRoot,
              resolvedPath: postOpenRealPath,
            });
          }

          const mtimeMs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;
          const modifiedSinceRead =
            input.toolCallTimestampMs !== undefined && mtimeMs !== null
              ? mtimeMs > input.toolCallTimestampMs
              : false;

          if (stat.size > PROJECT_READ_FILE_SLICE_MAX_SOURCE_BYTES) {
            return {
              status: "too_large" as const,
              exists: true,
              resolvedRelativePath,
              startLine: 1,
              endLine: 0,
              totalLines: 0,
              clampedToEof: false,
              pastEof: false,
              truncated: true,
              contents: "",
              byteLength: stat.size,
              mtimeMs,
              modifiedSinceRead,
            };
          }

          const bytesToRead = stat.size;
          const buffer = Buffer.alloc(bytesToRead);
          let offset = 0;
          while (offset < bytesToRead) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, offset, bytesToRead - offset, offset),
              catch: (cause) =>
                deps.makeOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.path,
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

          const binaryResult = (): ProjectReadFileSliceResult => ({
            status: "binary_file",
            exists: true,
            resolvedRelativePath,
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
            contents: "",
            byteLength: fileBytes.byteLength,
            mtimeMs,
            modifiedSinceRead,
          });
          if (fileBytes.includes(0)) {
            return binaryResult();
          }

          const text = decodeUtf8Strict(fileBytes);
          if (text === null) {
            return binaryResult();
          }

          const lines = splitSourceLines(text);
          const totalLines = lines.length;

          if (input.symbol !== undefined) {
            const symbolNotFoundResult = (): ProjectReadFileSliceResult => ({
              status: "symbol_not_found",
              symbolNotFound: true,
              exists: true,
              resolvedRelativePath,
              startLine: 1,
              endLine: 0,
              totalLines,
              clampedToEof: false,
              pastEof: false,
              truncated: false,
              contents: "",
              byteLength: 0,
              mtimeMs,
              modifiedSinceRead,
            });
            const language = detectSymbolLanguage(resolvedRelativePath);
            if (language === undefined) {
              return symbolNotFoundResult();
            }
            const spans = scanSymbolSpans(language, lines);
            const resolved = resolveSymbolTarget(spans, input.symbol);
            if (resolved.status !== "found") {
              return symbolNotFoundResult();
            }
            const { span } = resolved;
            const context = input.contextLines ?? 0;
            const desiredStart = Math.max(1, span.startLine - context);
            const desiredEnd = Math.min(totalLines, span.endLine + context);
            const lineCap = Math.min(
              input.maxLines ?? PROJECT_READ_FILE_SLICE_MAX_LINES,
              PROJECT_READ_FILE_SLICE_MAX_LINES,
            );
            const cappedEnd = Math.min(desiredEnd, desiredStart + lineCap - 1);
            const sliced = sliceLinesToByteCap(
              lines,
              desiredStart,
              cappedEnd,
              PROJECT_READ_FILE_SLICE_MAX_BYTES,
            );
            return {
              status: "ok" as const,
              exists: true,
              resolvedRelativePath,
              startLine: desiredStart,
              endLine: sliced.endLine,
              totalLines,
              clampedToEof: false,
              pastEof: false,
              truncated: sliced.byteTruncated || desiredEnd > cappedEnd,
              contents: sliced.contents,
              byteLength: sliced.byteLength,
              mtimeMs,
              modifiedSinceRead,
              resolvedSymbolName: span.qualifiedName ?? span.name,
            };
          }

          const requestedStart = input.startLine ?? 1;
          if (totalLines === 0) {
            return {
              status: "ok" as const,
              exists: true,
              resolvedRelativePath,
              startLine: 1,
              endLine: 0,
              totalLines: 0,
              clampedToEof: false,
              pastEof: false,
              truncated: false,
              contents: "",
              byteLength: 0,
              mtimeMs,
              modifiedSinceRead,
            };
          }
          if (input.endLine !== undefined && input.endLine < requestedStart) {
            return {
              status: "ok" as const,
              exists: true,
              resolvedRelativePath,
              startLine: requestedStart,
              endLine: 0,
              totalLines,
              clampedToEof: false,
              pastEof: false,
              truncated: false,
              contents: "",
              byteLength: 0,
              mtimeMs,
              modifiedSinceRead,
            };
          }
          if (requestedStart > totalLines) {
            return {
              status: "past_eof" as const,
              exists: true,
              resolvedRelativePath,
              startLine: requestedStart,
              endLine: 0,
              totalLines,
              clampedToEof: false,
              pastEof: true,
              truncated: false,
              contents: "",
              byteLength: 0,
              mtimeMs,
              modifiedSinceRead,
            };
          }

          const effectiveMaxLines =
            input.maxLines !== undefined
              ? Math.min(input.maxLines, PROJECT_READ_FILE_SLICE_MAX_LINES)
              : input.endLine !== undefined
                ? Math.min(input.endLine - requestedStart + 1, PROJECT_READ_FILE_SLICE_MAX_LINES)
                : PROJECT_READ_FILE_SLICE_DEFAULT_MAX_LINES;
          const requestedEnd =
            input.endLine !== undefined
              ? Math.min(input.endLine, requestedStart + effectiveMaxLines - 1)
              : requestedStart + effectiveMaxLines - 1;
          const candidateEnd = Math.min(requestedEnd, totalLines);
          const sliced = sliceLinesToByteCap(
            lines,
            requestedStart,
            candidateEnd,
            PROJECT_READ_FILE_SLICE_MAX_BYTES,
          );
          const clampedToEof =
            !sliced.byteTruncated &&
            sliced.endLine === totalLines &&
            ((input.endLine !== undefined &&
              input.endLine > totalLines &&
              requestedEnd >= totalLines) ||
              (input.endLine === undefined &&
                input.maxLines !== undefined &&
                requestedStart + effectiveMaxLines - 1 > totalLines));
          const lineCapTruncated =
            input.endLine !== undefined || input.maxLines !== undefined
              ? (() => {
                  const requestedUpper =
                    input.endLine !== undefined
                      ? input.maxLines !== undefined
                        ? Math.min(input.endLine, requestedStart + input.maxLines - 1)
                        : input.endLine
                      : requestedStart + input.maxLines! - 1;
                  return Math.min(requestedUpper, totalLines) > sliced.endLine;
                })()
              : totalLines > sliced.endLine;

          return {
            status: "ok" as const,
            exists: true,
            resolvedRelativePath,
            startLine: requestedStart,
            endLine: sliced.endLine,
            totalLines,
            clampedToEof,
            pastEof: false,
            truncated: sliced.byteTruncated || lineCapTruncated,
            contents: sliced.contents,
            byteLength: sliced.byteLength,
            mtimeMs,
            modifiedSinceRead,
          };
        }),
      (handle) =>
        handle === null
          ? Effect.void
          : Effect.tryPromise({
              try: () => handle.close(),
              catch: (cause) =>
                deps.makeOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.path,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "close",
                  cause,
                }),
            }),
    );
  });
