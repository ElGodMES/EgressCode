import { OrchestratorMcpFailure } from "@egresscode/contracts";
import { isAbsolutePath } from "@egresscode/shared/path";
import { normalizeUtf8ProcessOutput } from "@egresscode/shared/shell";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import type { WorkspaceCallerIdentity, WorkspaceRunStateShape } from "../../WorkspaceRunState.ts";
import { formatCappedDiffResult, serializedStringBytes, splitSourceLines } from "./format.ts";
import { DEFAULT_DIFF_MAX_LINES, MAX_DIFF_MAX_LINES } from "./limits.ts";

const MAX_DIFF_PATHS = 200;
const GIT_DIFF_TIMEOUT_MS = 15_000;
const MAX_UNTRACKED_DIFF_BYTES = 1_000_000;
const BINARY_SNIFF_BYTES = 8_192;
const MAX_STAT_BAR_CHARS = 40;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/;
const INVALID_GIT_REF_STDERR_RE =
  /bad revision|unknown revision|ambiguous argument|not a valid object name|invalid object name|bad object/i;
const GIT_STAT_SUMMARY_RE =
  /^\s*(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?\s*$/;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ioFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

export const diffCacheKey = (value: ReadonlyArray<unknown>): string => JSON.stringify(value);

const digestDiffBytes = Effect.fn("WorkspaceDiff.digestDiffBytes")(
  function* (bytes: Uint8Array) {
    const digest = yield* Digest.Digest;
    return Hex.encode(yield* digest.digest(Digest.sha256, bytes));
  },
  Effect.provide(Digest.layerWebCrypto),
  Effect.orElseSucceed(() => undefined),
);

export const diffFingerprint = (value: ReadonlyArray<unknown>) =>
  digestDiffBytes(new TextEncoder().encode(diffCacheKey(value)));

export interface DiffReadCache {
  readonly runState: WorkspaceRunStateShape;
  readonly caller: WorkspaceCallerIdentity;
  readonly force: boolean;
}

export function deliverDiffPage(
  cache: DiffReadCache | undefined,
  canonicalRoot: string,
  scopeKey: string,
  treeFingerprint: string | undefined,
  page: string,
  totalLines: number,
): string {
  if (cache === undefined || treeFingerprint === undefined) return page;
  const { caller, runState, force } = cache;
  const identity = {
    threadId: caller.threadId,
    runKey: caller.runKey,
    sessionKey: caller.sessionKey,
    canonicalRoot,
    scopeKey,
    treeFingerprint,
  };
  const prior = runState.checkDiffRead({ ...identity, force });
  if (prior.deduplicated) return prior.stub;
  const rows = page.split("\n");
  runState.recordDiffRead({
    ...identity,
    totalLines,
    lineCount: rows[0]?.includes("line_truncated") ? 0 : rows.length - 1,
    byteLength: serializedStringBytes(page),
  });
  return page;
}

export interface RunWorkspaceDiffInput {
  readonly cache?: DiffReadCache | undefined;
  readonly rootAbsolute: string;
  readonly paths?: ReadonlyArray<string> | undefined;
  readonly baseRef?: string | undefined;
  readonly baseSha?: string | undefined;
  readonly staged?: boolean | undefined;
  readonly statOnly?: boolean | undefined;
  readonly cursor?: string | undefined;
  readonly maxLines?: number | undefined;
  readonly inlineCapBytes?: number | undefined;
}

export const parseDiffCursor = Effect.fn("WorkspaceDiff.parseDiffCursor")(function* (
  cursor: string | undefined,
) {
  if (cursor === undefined) return { offset: 0, column: 0 };
  const parts = /^(0|[1-9]\d*)(?::([1-9]\d*))?$/.exec(cursor);
  if (parts === null) {
    return yield* invalidRequest(
      `Invalid pagination cursor '${cursor}'. Use the returned next_cursor.`,
    );
  }
  const offset = Number(parts[1]);
  const column = Number(parts[2] ?? 0);
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(column)) {
    return yield* invalidRequest(
      `Invalid pagination cursor '${cursor}'. Cursor exceeds safe integer bounds.`,
    );
  }
  return { offset, column };
});

export const sliceDiffPageLines = Effect.fn("WorkspaceDiff.sliceDiffPageLines")(function* (
  lines: ReadonlyArray<string>,
  offset: number,
  column: number,
  maxLines: number,
) {
  const page = lines.slice(offset, offset + maxLines);
  if (column === 0) return page;
  const line = page[0];
  if (line === undefined || column >= line.length || (line.codePointAt(column - 1) ?? 0) > 0xffff) {
    return yield* invalidRequest(`Invalid diff line continuation '${offset}:${column}'.`);
  }
  page[0] = line.slice(column);
  return page;
});

const validateBaseRef = Effect.fn("WorkspaceDiff.validateBaseRef")(function* (
  baseRef: string | undefined,
  baseSha: string | undefined,
) {
  if (baseRef !== undefined && baseSha !== undefined && baseRef.trim() !== baseSha.trim()) {
    return yield* invalidRequest("Conflicting parameters: baseRef and baseSha differ.");
  }
  const raw = baseRef ?? baseSha;
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value.length === 0) {
    return yield* invalidRequest("baseRef must not be empty.");
  }
  if (value.startsWith("-")) {
    return yield* invalidRequest(`Invalid baseRef '${raw}': must not start with '-'.`);
  }
  if (CONTROL_OR_WHITESPACE_RE.test(value)) {
    return yield* invalidRequest(
      `Invalid baseRef '${raw}': must not contain whitespace or control characters.`,
    );
  }
  return value;
});

const isPathInsideRoot = (realRoot: string, candidate: string, path: Path.Path): boolean => {
  const relative = path.relative(realRoot, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

const validateDiffPaths = Effect.fn("WorkspaceDiff.validateDiffPaths")(function* (
  rootAbsolute: string,
  rawPaths: ReadonlyArray<string> | undefined,
) {
  if (rawPaths === undefined || rawPaths.length === 0) {
    return [] as ReadonlyArray<string>;
  }
  if (rawPaths.length > MAX_DIFF_PATHS) {
    return yield* invalidRequest(
      `paths accepts at most ${MAX_DIFF_PATHS} entries (got ${rawPaths.length}).`,
    );
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realRoot = yield* fileSystem
    .realPath(rootAbsolute)
    .pipe(Effect.orElseSucceed(() => rootAbsolute));

  const resolveRealOrAncestor = Effect.fn("WorkspaceDiff.resolveRealOrAncestor")(function* (
    candidate: string,
  ) {
    let current = candidate;
    const missingSegments: string[] = [];
    for (;;) {
      const real = yield* fileSystem.realPath(current).pipe(Effect.orElseSucceed(() => undefined));
      if (real !== undefined) {
        return missingSegments.length === 0
          ? real
          : path.join(real, ...missingSegments.toReversed());
      }
      const parent = path.dirname(current);
      if (parent === current) return candidate;
      missingSegments.push(path.basename(current));
      current = parent;
    }
  });

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawPath of rawPaths) {
    if (rawPath.trim().length === 0 || rawPath.includes("\0") || /[\r\n]/.test(rawPath)) {
      return yield* invalidRequest(
        `Invalid diff path '${rawPath}': must be a non-empty relative path without control characters.`,
      );
    }
    if (rawPath.startsWith("-") || rawPath.trim().startsWith("-")) {
      return yield* invalidRequest(`Invalid diff path '${rawPath}': must not start with '-'.`);
    }
    if (isAbsolutePath(rawPath)) {
      return yield* invalidRequest(`Path '${rawPath}' must be relative to the workspace root.`);
    }
    const resolved = path.resolve(realRoot, rawPath);
    if (!isPathInsideRoot(realRoot, resolved, path)) {
      return yield* invalidRequest(`Path '${rawPath}' escapes the workspace.`);
    }
    // Check deepest existing ancestor so deleted files pass while symlinked parents outside root fail.
    const realTarget = yield* resolveRealOrAncestor(resolved);
    if (!isPathInsideRoot(realRoot, realTarget, path)) {
      return yield* invalidRequest(`Path '${rawPath}' escapes the workspace.`);
    }
    const relative = path.relative(realRoot, realTarget).split(path.sep).join("/");
    const spec = relative.length === 0 ? "." : relative;
    if (spec.startsWith("-")) {
      return yield* invalidRequest(`Invalid diff path '${rawPath}': must not start with '-'.`);
    }
    if (!seen.has(spec)) {
      seen.add(spec);
      normalized.push(spec);
    }
  }
  return normalized;
});

const sanitizeDiffStdout = (
  rawStdout: string,
  stdoutTruncated: boolean,
  stdoutInvalidUtf8: boolean,
): { readonly lines: ReadonlyArray<string>; readonly invalidUtf8: boolean } => {
  let text = normalizeUtf8ProcessOutput(rawStdout);
  let invalidUtf8 = stdoutInvalidUtf8;
  if (text.includes("\u0000")) {
    invalidUtf8 = true;
    text = text.replaceAll("\u0000", "\uFFFD");
  }
  if (stdoutTruncated && text.endsWith(OUTPUT_TRUNCATED_MARKER)) {
    text = text.slice(0, -OUTPUT_TRUNCATED_MARKER.length);
  }
  return {
    lines: splitSourceLines(text),
    invalidUtf8,
  };
};

const parseUntrackedPaths = (
  rawStdout: string,
  stdoutTruncated: boolean,
): ReadonlyArray<string> => {
  const source = stdoutTruncated
    ? (() => {
        const lastNul = rawStdout.lastIndexOf("\0");
        return lastNul === -1 ? "" : rawStdout.slice(0, lastNul);
      })()
    : rawStdout;
  if (source.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of source.split("\0")) {
    if (entry.length === 0) continue;
    const normalized = entry.replaceAll("\\", "/").replace(/^\.\//, "");
    if (
      normalized.length === 0 ||
      normalized === ".git" ||
      normalized.startsWith(".git/") ||
      isAbsolutePath(normalized) ||
      normalized.split("/").includes("..")
    ) {
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
};

const decodeUtf8Checked = (
  bytes: Uint8Array,
): { readonly text: string; readonly invalidUtf8: boolean } => {
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      invalidUtf8: false,
    };
  } catch {
    return {
      text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
      invalidUtf8: true,
    };
  }
};

const readBoundedFileBytes = Effect.fn("WorkspaceDiff.readBoundedFileBytes")(function* (
  fileSystem: FileSystem.FileSystem,
  absPath: string,
  maxBytes: number,
) {
  const info = yield* fileSystem.stat(absPath).pipe(Effect.orElseSucceed(() => undefined));
  if (info === undefined || info.type !== "File") {
    return undefined;
  }
  const byteLength = Number(info.size);
  if (byteLength === 0) {
    return { bytes: new Uint8Array(0), byteLength: 0, truncated: false } as const;
  }
  if (byteLength <= maxBytes) {
    const bytes = yield* fileSystem.readFile(absPath).pipe(Effect.orElseSucceed(() => undefined));
    if (bytes === undefined) return undefined;
    return { bytes, byteLength: bytes.byteLength, truncated: false } as const;
  }
  const limit = Math.max(0, maxBytes);
  const bytes = yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(absPath, { flag: "r" });
      const buffer = new Uint8Array(limit);
      let offset = 0;
      while (offset < limit) {
        const read = Number(yield* file.read(buffer.subarray(offset)));
        if (read <= 0) break;
        offset += read;
      }
      return buffer.subarray(0, offset);
    }),
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (bytes === undefined) return undefined;
  return { bytes, byteLength, truncated: true } as const;
});

const formatStatSummary = (files: number, insertions: number, deletions: number): string => {
  const parts = [`${files} ${files === 1 ? "file" : "files"} changed`];
  if (insertions > 0) {
    parts.push(`${insertions} ${insertions === 1 ? "insertion" : "insertions"}(+)`);
  }
  if (deletions > 0) {
    parts.push(`${deletions} ${deletions === 1 ? "deletion" : "deletions"}(-)`);
  }
  return ` ${parts.join(", ")}`;
};

const mergeStatLines = (
  trackedLines: ReadonlyArray<string>,
  untrackedStatRows: ReadonlyArray<string>,
  untrackedFileCount: number,
  untrackedInsertions: number,
): ReadonlyArray<string> => {
  if (untrackedFileCount === 0) return trackedLines;
  if (trackedLines.length === 0) {
    return [...untrackedStatRows, formatStatSummary(untrackedFileCount, untrackedInsertions, 0)];
  }
  const lastLine = trackedLines.at(-1)!;
  const match = GIT_STAT_SUMMARY_RE.exec(lastLine);
  if (match !== null) {
    const trackedFiles = Number(match[1]);
    const trackedInsertions = match[2] !== undefined ? Number(match[2]) : 0;
    const trackedDeletions = match[3] !== undefined ? Number(match[3]) : 0;
    return [
      ...trackedLines.slice(0, -1),
      ...untrackedStatRows,
      formatStatSummary(
        trackedFiles + untrackedFileCount,
        trackedInsertions + untrackedInsertions,
        trackedDeletions,
      ),
    ];
  }
  return [
    ...trackedLines,
    ...untrackedStatRows,
    formatStatSummary(untrackedFileCount, untrackedInsertions, 0),
  ];
};

const collectUntrackedDiff = Effect.fn("WorkspaceDiff.collectUntrackedDiff")(function* (input: {
  readonly rootAbsolute: string;
  readonly paths: ReadonlyArray<string>;
  readonly statOnly: boolean;
  readonly baseRef: string | undefined;
  readonly trackedLines: ReadonlyArray<string>;
}) {
  const vcs = yield* VcsProcess.VcsProcess;
  const lsFilesArgs = [
    "-c",
    "core.quotePath=false",
    "--no-optional-locks",
    "--literal-pathspecs",
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    ...(input.paths.length > 0 ? ["--", ...input.paths] : []),
  ];
  const lsResult = yield* vcs
    .run({
      operation: "WorkspaceHandlers.diff.untracked",
      command: "git",
      args: lsFilesArgs,
      cwd: input.rootAbsolute,
      allowNonZeroExit: true,
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      outputMode: "truncate",
      appendTruncationMarker: false,
    })
    .pipe(Effect.mapError((error) => ioFailure(`Failed to run git ls-files: ${error.message}`)));

  if (lsResult.exitCode !== 0) {
    const stderr = normalizeUtf8ProcessOutput(lsResult.stderr).trim();
    return yield* ioFailure(
      stderr.length > 0
        ? `git ls-files failed (exit ${lsResult.exitCode}): ${stderr}`
        : `git ls-files failed with exit code ${lsResult.exitCode}.`,
    );
  }

  const untrackedPaths = parseUntrackedPaths(lsResult.stdout, lsResult.stdoutTruncated);
  const digests: Array<readonly [string, string]> = [];
  let fingerprintComplete = true;
  const addFingerprint = Effect.fn("WorkspaceDiff.addUntrackedFingerprint")(function* (
    relPath: string,
    read: { bytes: Uint8Array; truncated: boolean } | undefined,
  ) {
    if (!fingerprintComplete) return;
    const digest =
      read === undefined || read.truncated ? undefined : yield* digestDiffBytes(read.bytes);
    if (digest === undefined) fingerprintComplete = false;
    else digests.push([relPath, digest]);
  });
  let processTruncated = lsResult.stdoutTruncated;
  let invalidUtf8 = lsResult.stdoutInvalidUtf8 === true;
  if (untrackedPaths.length === 0) {
    return {
      lines: [] as ReadonlyArray<string>,
      statRows: [] as ReadonlyArray<string>,
      fileCount: 0,
      insertions: 0,
      fingerprint: lsResult.stdout,
      processTruncated,
      invalidUtf8,
    };
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realRoot = yield* fileSystem
    .realPath(input.rootAbsolute)
    .pipe(Effect.orElseSucceed(() => input.rootAbsolute));

  let baseRefTrackedPaths: ReadonlySet<string> | undefined;
  let baseRefNameOnlyTruncated = false;
  if (input.baseRef !== undefined) {
    const nameOnlyResult = yield* vcs
      .run({
        operation: "WorkspaceHandlers.diff.baseRefNames",
        command: "git",
        args: [
          "-c",
          "core.quotePath=false",
          "--no-optional-locks",
          "--literal-pathspecs",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--name-only",
          "-z",
          input.baseRef,
          "--",
          ...input.paths,
        ],
        cwd: input.rootAbsolute,
        allowNonZeroExit: true,
        timeoutMs: GIT_DIFF_TIMEOUT_MS,
        outputMode: "truncate",
        appendTruncationMarker: false,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    fingerprintComplete =
      nameOnlyResult !== undefined &&
      nameOnlyResult.exitCode === 0 &&
      !nameOnlyResult.stdoutTruncated &&
      nameOnlyResult.stdoutInvalidUtf8 !== true;
    if (nameOnlyResult !== undefined && nameOnlyResult.exitCode === 0) {
      baseRefTrackedPaths = new Set(
        parseUntrackedPaths(nameOnlyResult.stdout, nameOnlyResult.stdoutTruncated),
      );
      baseRefNameOnlyTruncated = nameOnlyResult.stdoutTruncated;
    }
  }

  const lines: string[] = [];
  const statRows: string[] = [];
  let fileCount = 0;
  let insertions = 0;
  let emittedBytes = 0;

  for (const relPath of untrackedPaths) {
    if (input.baseRef !== undefined) {
      if (baseRefTrackedPaths?.has(relPath)) {
        // The tracked deletion does not represent the bytes of the untracked file.
        fingerprintComplete = false;
        continue;
      }
      if (baseRefTrackedPaths === undefined || baseRefNameOnlyTruncated) {
        if (
          !input.statOnly &&
          input.trackedLines.includes(`diff --git a/${relPath} b/${relPath}`)
        ) {
          continue;
        }
        if (
          input.statOnly &&
          input.trackedLines.some(
            (row) => row.trimStart().startsWith(`${relPath} `) && row.includes("|"),
          )
        ) {
          continue;
        }
      }
    }

    const absPath = path.resolve(realRoot, relPath);
    if (!isPathInsideRoot(realRoot, absPath, path)) {
      fingerprintComplete = false;
      continue;
    }
    const realTarget = yield* fileSystem
      .realPath(absPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (realTarget === undefined || !isPathInsideRoot(realRoot, realTarget, path)) {
      fingerprintComplete = false;
      continue;
    }

    if (input.statOnly) {
      const readLimit = MAX_UNTRACKED_DIFF_BYTES;
      const read = yield* readBoundedFileBytes(fileSystem, absPath, readLimit);
      yield* addFingerprint(relPath, read);
      if (read === undefined) continue;
      fileCount += 1;
      const sniff = read.bytes.subarray(0, Math.min(read.bytes.byteLength, BINARY_SNIFF_BYTES));
      if (sniff.includes(0) || read.bytes.includes(0)) {
        statRows.push(` ${relPath} | Bin 0 -> ${read.byteLength} bytes`);
        continue;
      }
      if (read.byteLength === 0) {
        statRows.push(` ${relPath} | 0`);
        continue;
      }
      const decoded = decodeUtf8Checked(read.bytes);
      if (decoded.invalidUtf8) invalidUtf8 = true;
      if (read.truncated) processTruncated = true;
      const fileLines = splitSourceLines(decoded.text);
      insertions += fileLines.length;
      if (fileLines.length === 0) {
        statRows.push(` ${relPath} | 0`);
      } else {
        const bar = "+".repeat(Math.min(fileLines.length, MAX_STAT_BAR_CHARS));
        statRows.push(` ${relPath} | ${fileLines.length} ${bar}`);
      }
      continue;
    }

    const remainingBytes = MAX_UNTRACKED_DIFF_BYTES - emittedBytes;
    if (remainingBytes <= 0) {
      processTruncated = true;
      break;
    }
    const read = yield* readBoundedFileBytes(fileSystem, absPath, remainingBytes);
    yield* addFingerprint(relPath, read);
    if (read === undefined) continue;
    fileCount += 1;

    const pushLine = (line: string) => {
      lines.push(line);
      emittedBytes += Buffer.byteLength(line, "utf8") + 1;
    };

    if (read.bytes.includes(0)) {
      pushLine(`diff --git a/${relPath} b/${relPath}`);
      pushLine("new file mode 100644");
      pushLine(`Binary files /dev/null and b/${relPath} differ`);
      continue;
    }
    if (read.byteLength === 0) {
      pushLine(`diff --git a/${relPath} b/${relPath}`);
      pushLine("new file mode 100644");
      continue;
    }
    const decoded = decodeUtf8Checked(read.bytes);
    if (decoded.invalidUtf8) invalidUtf8 = true;
    const fileLines = splitSourceLines(decoded.text);
    pushLine(`diff --git a/${relPath} b/${relPath}`);
    pushLine("new file mode 100644");
    if (fileLines.length === 0) continue;
    pushLine("--- /dev/null");
    pushLine(`+++ b/${relPath}`);
    pushLine(`@@ -0,0 +1,${fileLines.length} @@`);
    for (const fileLine of fileLines) {
      pushLine(`+${fileLine}`);
    }
    if (read.truncated) {
      processTruncated = true;
      break;
    }
  }

  return {
    lines,
    statRows,
    fileCount,
    insertions,
    fingerprint: fingerprintComplete
      ? yield* diffFingerprint([lsResult.stdout, digests])
      : undefined,
    processTruncated,
    invalidUtf8,
  };
});

const validateDiffMaxLines = Effect.fn("WorkspaceDiff.validateDiffMaxLines")(function* (
  maxLines: number | undefined,
) {
  if (maxLines === undefined) return DEFAULT_DIFF_MAX_LINES;
  if (!Number.isInteger(maxLines) || maxLines < 1 || maxLines > MAX_DIFF_MAX_LINES) {
    return yield* invalidRequest(
      `Invalid maxLines '${String(maxLines)}'. Expected an integer between 1 and ${MAX_DIFF_MAX_LINES}.`,
    );
  }
  return maxLines;
});

export const runWorkspaceDiff = Effect.fn("WorkspaceDiff.runWorkspaceDiff")(function* (
  input: RunWorkspaceDiffInput,
) {
  const baseRef = yield* validateBaseRef(input.baseRef, input.baseSha);
  const staged = input.staged === true;
  if (staged && baseRef !== undefined) {
    return yield* invalidRequest("Cannot combine 'staged' with 'baseRef'.");
  }
  const { offset, column } = yield* parseDiffCursor(input.cursor);
  const maxLines = yield* validateDiffMaxLines(input.maxLines);
  const paths = yield* validateDiffPaths(input.rootAbsolute, input.paths);
  const statOnly = input.statOnly === true;

  const vcs = yield* VcsProcess.VcsProcess;
  const probe = (operation: string, args: ReadonlyArray<string>) =>
    vcs
      .run({
        operation,
        command: "git",
        args,
        cwd: input.rootAbsolute,
        allowNonZeroExit: true,
        timeoutMs: GIT_DIFF_TIMEOUT_MS,
        outputMode: "truncate",
        appendTruncationMarker: false,
      })
      .pipe(Effect.orElseSucceed(() => undefined));

  const baseToResolve = baseRef ?? (staged ? "HEAD" : undefined);
  const baseProbe =
    input.cache !== undefined && baseToResolve !== undefined
      ? yield* probe("WorkspaceHandlers.diff.resolveBase", [
          "rev-parse",
          "--verify",
          "--end-of-options",
          baseToResolve,
        ])
      : undefined;
  const baseObject = baseProbe?.stdout.trim();
  const resolvedBase =
    baseProbe?.exitCode === 0 &&
    !baseProbe.stdoutTruncated &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseObject ?? "")
      ? baseObject
      : undefined;
  const comparisonBase = resolvedBase ?? baseRef;
  const prefix = [
    "-c",
    "core.quotePath=false",
    "-c",
    "color.ui=never",
    "--no-optional-locks",
    "--literal-pathspecs",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
  ];
  const suffix = [
    ...(staged ? ["--cached"] : []),
    ...(comparisonBase !== undefined ? [comparisonBase] : []),
    "--",
    ...paths,
  ];
  const args = [...prefix, ...(statOnly ? ["--stat"] : []), ...suffix];
  const result = yield* vcs
    .run({
      operation: "WorkspaceHandlers.diff",
      command: "git",
      args,
      cwd: input.rootAbsolute,
      allowNonZeroExit: true,
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      outputMode: "truncate",
      appendTruncationMarker: true,
    })
    .pipe(Effect.mapError((error) => ioFailure(`Failed to run git diff: ${error.message}`)));

  const scope = staged ? "staged" : baseRef !== undefined ? `base=${baseRef}` : "working";
  if (result.exitCode !== 0) {
    const stderr = normalizeUtf8ProcessOutput(result.stderr).trim();
    const isNonRepositoryGitStderr = (text: string) => /not a git repository/i.test(text);
    let notGitRepository = isNonRepositoryGitStderr(stderr);
    if (!notGitRepository && baseRef !== undefined && /could not access/i.test(stderr)) {
      const probe = yield* vcs
        .run({
          operation: "WorkspaceHandlers.diff.repoProbe",
          command: "git",
          args: ["rev-parse", "--is-inside-work-tree"],
          cwd: input.rootAbsolute,
          allowNonZeroExit: true,
          timeoutMs: GIT_DIFF_TIMEOUT_MS,
          outputMode: "truncate",
          appendTruncationMarker: false,
        })
        .pipe(Effect.mapError((error) => ioFailure(`Failed to run git diff: ${error.message}`)));
      notGitRepository =
        probe.exitCode !== 0 && isNonRepositoryGitStderr(normalizeUtf8ProcessOutput(probe.stderr));
    }
    if (notGitRepository) {
      return formatCappedDiffResult(
        {
          scope,
          statOnly,
          lines: [],
          offset: 0,
          totalLines: 0,
          processTruncated: false,
          invalidUtf8: false,
          notGitRepository: true,
        },
        input.inlineCapBytes,
      );
    }
    if (INVALID_GIT_REF_STDERR_RE.test(stderr)) {
      return yield* invalidRequest(
        baseRef !== undefined
          ? `Invalid git baseRef '${baseRef}': ${stderr}`
          : `Git diff rejected arguments: ${stderr}`,
      );
    }
    return yield* ioFailure(
      stderr.length > 0
        ? `git diff failed (exit ${result.exitCode}): ${stderr}`
        : `git diff failed with exit code ${result.exitCode}.`,
    );
  }

  const { lines: trackedLines, invalidUtf8: trackedInvalidUtf8 } = sanitizeDiffStdout(
    result.stdout,
    result.stdoutTruncated,
    result.stdoutInvalidUtf8 === true,
  );

  let allLines: ReadonlyArray<string> = trackedLines;
  let processTruncated = result.stdoutTruncated;
  let invalidUtf8 = trackedInvalidUtf8;
  let untrackedFingerprint: string | undefined = "";

  if (!staged && !result.stdoutTruncated) {
    const untracked = yield* collectUntrackedDiff({
      rootAbsolute: input.rootAbsolute,
      paths,
      statOnly,
      baseRef: comparisonBase,
      trackedLines,
    });
    processTruncated = processTruncated || untracked.processTruncated;
    invalidUtf8 = invalidUtf8 || untracked.invalidUtf8;
    untrackedFingerprint = untracked.fingerprint;
    allLines = statOnly
      ? mergeStatLines(trackedLines, untracked.statRows, untracked.fileCount, untracked.insertions)
      : untracked.lines.length > 0
        ? [...trackedLines, ...untracked.lines]
        : trackedLines;
  }

  const pageLines = yield* sliceDiffPageLines(allLines, offset, column, maxLines);
  const page = formatCappedDiffResult(
    {
      scope,
      statOnly,
      lines: pageLines,
      offset,
      column,
      totalLines: allLines.length,
      processTruncated,
      invalidUtf8,
    },
    input.inlineCapBytes,
  );
  if (
    input.cache === undefined ||
    processTruncated ||
    invalidUtf8 ||
    untrackedFingerprint === undefined ||
    (baseToResolve !== undefined && resolvedBase === undefined)
  )
    return page;

  // Stat output and abbreviated patches alone cannot distinguish equal-sized changes.
  const full = yield* probe("WorkspaceHandlers.diff.fingerprint", [
    ...prefix,
    "--binary",
    "--full-index",
    "--ignore-submodules=none",
    ...suffix,
  ]);
  if (
    full === undefined ||
    full.exitCode !== 0 ||
    full.stdoutTruncated ||
    full.stdoutInvalidUtf8 === true ||
    full.stderr.length > 0 ||
    /(?:^index .* 160000$|^(?:[-+]Subproject commit |Submodule ))/m.test(full.stdout)
  )
    return page;

  const fingerprint = yield* diffFingerprint([full.stdout, result.stdout, untrackedFingerprint]);
  return deliverDiffPage(
    input.cache,
    input.rootAbsolute,
    diffCacheKey([
      paths,
      scope,
      resolvedBase,
      statOnly,
      offset,
      column,
      maxLines,
      input.inlineCapBytes,
    ]),
    fingerprint,
    page,
    allLines.length,
  );
});
