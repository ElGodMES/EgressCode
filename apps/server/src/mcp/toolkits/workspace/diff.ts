import { OrchestratorMcpFailure } from "@egresscode/contracts";
import { isAbsolutePath } from "@egresscode/shared/path";
import { normalizeUtf8ProcessOutput } from "@egresscode/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import { formatCappedDiffResult, splitSourceLines } from "./format.ts";

const DEFAULT_DIFF_MAX_LINES = 200;
const MAX_DIFF_PATHS = 200;
const GIT_DIFF_TIMEOUT_MS = 15_000;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/;
const INVALID_GIT_REF_STDERR_RE =
  /bad revision|unknown revision|ambiguous argument|not a valid object name|invalid object name|bad object/i;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ioFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

export interface RunWorkspaceDiffInput {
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

const parseDiffCursor = Effect.fn("WorkspaceDiff.parseDiffCursor")(function* (
  cursor: string | undefined,
) {
  if (cursor === undefined) return 0;
  if (!/^(?:0|[1-9]\d*)$/.test(cursor)) {
    return yield* invalidRequest(
      `Invalid pagination cursor '${cursor}'. Expected a non-negative integer next_cursor.`,
    );
  }
  const parsed = Number(cursor);
  if (!Number.isSafeInteger(parsed)) {
    return yield* invalidRequest(
      `Invalid pagination cursor '${cursor}'. Cursor exceeds safe integer bounds.`,
    );
  }
  return parsed;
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

export const runWorkspaceDiff = Effect.fn("WorkspaceDiff.runWorkspaceDiff")(function* (
  input: RunWorkspaceDiffInput,
) {
  const baseRef = yield* validateBaseRef(input.baseRef, input.baseSha);
  const staged = input.staged === true;
  if (staged && baseRef !== undefined) {
    return yield* invalidRequest("Cannot combine 'staged' with 'baseRef'.");
  }
  const offset = yield* parseDiffCursor(input.cursor);
  const paths = yield* validateDiffPaths(input.rootAbsolute, input.paths);
  const statOnly = input.statOnly === true;
  const maxLines = input.maxLines ?? DEFAULT_DIFF_MAX_LINES;

  const args = [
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
    ...(statOnly ? ["--stat"] : []),
    ...(staged ? ["--cached"] : []),
    ...(baseRef !== undefined ? [baseRef] : []),
    "--",
    ...paths,
  ];

  const vcs = yield* VcsProcess.VcsProcess;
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
    if (/not a git repository/i.test(stderr)) {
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

  const { lines: allLines, invalidUtf8 } = sanitizeDiffStdout(
    result.stdout,
    result.stdoutTruncated,
    result.stdoutInvalidUtf8 === true,
  );
  const pageLines = allLines.slice(offset, offset + maxLines);
  return formatCappedDiffResult(
    {
      scope,
      statOnly,
      lines: pageLines,
      offset,
      totalLines: allLines.length,
      processTruncated: result.stdoutTruncated,
      invalidUtf8,
    },
    input.inlineCapBytes,
  );
});
