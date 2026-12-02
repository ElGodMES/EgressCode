import {
  DEFAULT_READ_LINES,
  MAX_BATCH_READ_SLICES,
  MAX_READ_LINES,
} from "./toolkits/workspace/limits.ts";

const DEFAULT_INSPECTOR_WARN_AT_CALL = 18;
const DEFAULT_INSPECTOR_MAX_CALLS = 25;
const DEFAULT_INSPECTOR_MAX_RUNS = 256;
const MAX_READ_CONTEXT_LINES = 20;
const MAX_READ_PATH_CHARS = 1_000;
const MAX_READ_SYMBOL_CHARS = 256;
const SINGLE_READ_ONLY_KEYS = [
  "path",
  "symbol",
  "start_line",
  "startLine",
  "StartLine",
  "end_line",
  "endLine",
  "EndLine",
  "max_lines",
  "maxLines",
  "MaxLines",
] as const;

const BUDGET_BLOCKED_TOOLS = new Set(["ec_ws_search", "ec_ws_read"]);
const READ_BLOCK_HEADER_RE = /^(.+) L(\d+)-(\d+)\/(\d+) \(([^)]+)\)$/;
const OMITTED_READ_BLOCK_RE =
  /^(.+) \[omitted: batch output cap reached; re-read with start_line=(\d+)\]$/;
const WORKSPACE_DEDUP_STUB_RE =
  /^(.+): already read earlier in this (?:run|conversation) at L(\d+)-L(\d+); pass force: true to re-read(?: \[stall_warning: [^\]]+\])?$/;
const SYMBOL_HEADER_SUFFIX_RE = /^(.+) \[([^\]]+) L(\d+)-L(\d+)\]$/;
const READ_LINE_PREFIX_RE = /^\d+\| /;
const ANTIGRAVITY_SPILL_RELATIVE_RE = /^[^/\\]+\/\.system_generated\/steps\/[^/\\]+\/output\.txt$/;

export interface ReadLineInterval {
  readonly start: number;
  readonly end: number;
}

export interface LeafInspectorGuardrailsOptions {
  readonly warnAtCall?: number | undefined;
  readonly maxCalls?: number | undefined;
  readonly maxRuns?: number | undefined;
}

export interface LeafInspectorTelemetry {
  readonly callCount: number;
  readonly budgetWarningAppended: boolean;
  readonly budgetBlocked: boolean;
  readonly dedupedSliceCount: number;
}

export interface LeafInspectorBeforeCallInput {
  readonly runKey: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly canonicalRoot?: string | undefined;
}

interface PendingSymbolTarget {
  readonly fileKey: string;
  readonly symbol: string;
}

type ReadSlicePlanEntry =
  | {
      readonly kind: "stub";
      readonly text: string;
    }
  | {
      readonly kind: "forwarded";
      readonly forwardedIndex: number;
      readonly fileKey: string;
      readonly displayPath: string;
      readonly omittedNote?: string | undefined;
      readonly requestedSymbol?: boolean | undefined;
      readonly requestedSymbolName?: string | undefined;
      readonly requestedRange?: ReadLineInterval | undefined;
      readonly requestedContextLines?: number | undefined;
      readonly requestedMaxLines?: number | undefined;
      readonly forced?: boolean | undefined;
      readonly symbolTarget?: PendingSymbolTarget | undefined;
    };

export interface LeafInspectorCallPlan {
  readonly runKey: string;
  readonly toolName: string;
  readonly effectiveRoot: string;
  readonly callCount: number;
  readonly dedupedSliceCount: number;
  readonly budgetWarning?: string | undefined;
  readonly readEntries?: ReadonlyArray<ReadSlicePlanEntry> | undefined;
  readonly forwardedCount: number;
}

export type LeafInspectorBeforeCallDecision =
  | {
      readonly action: "block";
      readonly message: string;
      readonly telemetry: LeafInspectorTelemetry;
    }
  | {
      readonly action: "short_circuit";
      readonly output: string;
      readonly telemetry: LeafInspectorTelemetry;
    }
  | {
      readonly action: "proceed";
      readonly args: unknown;
      readonly plan: LeafInspectorCallPlan;
      readonly telemetry: LeafInspectorTelemetry;
    };

export interface LeafInspectorAfterCallResult {
  readonly output: string;
  readonly telemetry: LeafInspectorTelemetry;
}

interface FileReadHistory {
  intervals: Array<ReadLineInterval>;
  knownTotalLines?: number | undefined;
  emptyFileSeen: boolean;
  seenSymbols: Map<string, ReadLineInterval | undefined>;
}

interface InspectorRunState {
  callCount: number;
  files: Map<string, FileReadHistory>;
}

interface ParsedReadBlock {
  readonly rawHeaderPath: string;
  readonly strippedHeaderPath?: string | undefined;
  readonly symbolHeaderLabel?: string | undefined;
  readonly symbolSpan?: ReadLineInterval | undefined;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly meta: string;
  readonly omitted?: boolean | undefined;
  readonly resumeLine?: number | undefined;
  readonly workspaceDedupStub?: boolean | undefined;
  readonly text: string;
}

const normalizeSymbolKey = (value: string): string => value.trim().replaceAll("::", ".");

const extractSymbolDisplayName = (label: string | undefined): string | undefined => {
  if (label === undefined) return undefined;
  const trimmed = label.trim();
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx <= 0) return undefined;
  return trimmed.slice(spaceIdx + 1).trim() || undefined;
};

const symbolKeyMatchesHeaderDisplay = (cachedKey: string, displayName: string): boolean => {
  const normCached = normalizeSymbolKey(cachedKey);
  const normDisplay = normalizeSymbolKey(displayName);
  if (normCached.length === 0 || normDisplay.length === 0) return false;
  const lowerCached = normCached.toLowerCase();
  const lowerDisplay = normDisplay.toLowerCase();
  return (
    normCached === normDisplay ||
    normDisplay.endsWith(`.${normCached}`) ||
    lowerCached === lowerDisplay ||
    lowerDisplay.endsWith(`.${lowerCached}`)
  );
};

const hasHeaderFlag = (meta: string, flag: string): boolean =>
  meta.split(",").some((part) => part.trim() === flag);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Matches a canonical POSIX path relative to Antigravity's `brain/` directory for tool spill files:
 * `<conversationId>/.system_generated/steps/<stepId>/output.txt`.
 */
export const isAntigravitySpillOutputRelativePath = (relativePosixPath: string): boolean => {
  if (
    relativePosixPath.length === 0 ||
    relativePosixPath.includes("\\") ||
    relativePosixPath.includes("\0")
  ) {
    return false;
  }
  if (!ANTIGRAVITY_SPILL_RELATIVE_RE.test(relativePosixPath)) {
    return false;
  }
  const segments = relativePosixPath.split("/");
  if (segments.length !== 5) return false;
  const convId = segments[0]!;
  const stepId = segments[3]!;
  return (
    convId.length > 0 &&
    convId !== "." &&
    convId !== ".." &&
    stepId.length > 0 &&
    stepId !== "." &&
    stepId !== ".."
  );
};

export const buildInspectorRunKey = (
  threadId: string,
  runToken: string | null | undefined,
  fallbackNamespace = "default",
): string => {
  const normalizedToken =
    typeof runToken === "string" && runToken.length > 0 ? runToken : fallbackNamespace;
  return `${threadId}::${normalizedToken}`;
};

const isWindowsShapedPath = (value: string): boolean =>
  /^[a-zA-Z]:([/\\]|$)/.test(value) || /^[/\\]{2}[^/\\]+[/\\][^/\\]+/.test(value);

const normalizeSlashes = (value: string): string => {
  const replaced = value.trim().replaceAll("\\", "/");
  if (replaced.startsWith("//")) {
    return `//${replaced.slice(2).replace(/\/+/g, "/")}`;
  }
  return replaced.replace(/\/+/g, "/");
};

const normalizeRootForKey = (root: string): { readonly key: string; readonly isWin: boolean } => {
  let slash = normalizeSlashes(root);
  if (slash.length === 0) return { key: "", isWin: false };
  const isWin = isWindowsShapedPath(slash);
  if (slash !== "/" && !/^[a-zA-Z]:\/$/.test(slash)) {
    slash = slash.replace(/\/+$/, "");
  }
  return {
    key: isWin ? slash.toLowerCase() : slash,
    isWin,
  };
};

const normalizeRelativeDisplayPath = (rawPath: string): string => {
  let slash = normalizeSlashes(rawPath);
  while (slash.startsWith("./")) {
    slash = slash.slice(2);
  }
  const parts: Array<string> = [];
  for (const segment of slash.split("/")) {
    if (segment === "" || segment === ".") continue;
    parts.push(segment);
  }
  return parts.join("/");
};

const isAbsoluteSlashPath = (slashPath: string): boolean =>
  slashPath.startsWith("/") || /^[a-zA-Z]:(\/|$)/.test(slashPath);

const buildCanonicalFileKey = (
  root: string,
  rawPath: string,
): { readonly fileKey: string; readonly displayPath: string } => {
  const normRoot = normalizeRootForKey(root);
  const slashPath = normalizeSlashes(rawPath);

  if (isAbsoluteSlashPath(slashPath)) {
    const absIsWin = isWindowsShapedPath(slashPath) || normRoot.isWin;
    let trimmedAbs = slashPath;
    if (trimmedAbs !== "/" && !/^[a-zA-Z]:\/$/.test(trimmedAbs)) {
      trimmedAbs = trimmedAbs.replace(/\/+$/, "");
    }
    const cmpAbs = absIsWin ? trimmedAbs.toLowerCase() : trimmedAbs;
    if (normRoot.key.length > 0) {
      const rootPrefix = normRoot.key.endsWith("/") ? normRoot.key : `${normRoot.key}/`;
      if (cmpAbs.startsWith(rootPrefix)) {
        const relDisplay = normalizeRelativeDisplayPath(trimmedAbs.slice(rootPrefix.length));
        const relKey = absIsWin ? relDisplay.toLowerCase() : relDisplay;
        return {
          fileKey: `${normRoot.key}::${relKey}`,
          displayPath: relDisplay,
        };
      }
    }
    return {
      fileKey: `abs::${cmpAbs}`,
      displayPath: trimmedAbs,
    };
  }

  const displayPath = normalizeRelativeDisplayPath(slashPath);
  const relKey = normRoot.isWin ? displayPath.toLowerCase() : displayPath;
  return {
    fileKey: `${normRoot.key}::${relKey}`,
    displayPath,
  };
};

const mergeInterval = (
  intervals: Array<ReadLineInterval>,
  start: number,
  end: number,
): Array<ReadLineInterval> => {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    return intervals;
  }
  const next = [...intervals, { start, end }].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<ReadLineInterval> = [];
  for (const current of next) {
    const prev = merged.at(-1);
    if (prev === undefined || current.start > prev.end + 1) {
      merged.push({ start: current.start, end: current.end });
    } else if (current.end > prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: current.end };
    }
  }
  return merged;
};

const subtractInterval = (
  intervals: ReadonlyArray<ReadLineInterval>,
  start: number,
  end: number,
): Array<ReadLineInterval> => {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    return [...intervals];
  }
  const next: Array<ReadLineInterval> = [];
  for (const interval of intervals) {
    if (interval.end < start || interval.start > end) {
      next.push(interval);
      continue;
    }
    if (interval.start < start) {
      next.push({ start: interval.start, end: start - 1 });
    }
    if (interval.end > end) {
      next.push({ start: end + 1, end: interval.end });
    }
  }
  return next;
};

const findCoveringInterval = (
  intervals: ReadonlyArray<ReadLineInterval>,
  line: number,
): ReadLineInterval | undefined =>
  intervals.find((interval) => interval.start <= line && line <= interval.end);

const getPositiveIntField = (
  record: Record<string, unknown>,
  keys: ReadonlyArray<string>,
  maxValue?: number,
): { readonly present: boolean; readonly valid: boolean; readonly value?: number | undefined } => {
  let present = false;
  let value: number | undefined;
  for (const key of keys) {
    if (record[key] !== undefined) {
      present = true;
      const raw = record[key];
      if (
        typeof raw !== "number" ||
        !Number.isSafeInteger(raw) ||
        raw < 1 ||
        (maxValue !== undefined && raw > maxValue)
      ) {
        return { present: true, valid: false };
      }
      if (value === undefined) {
        value = raw;
      } else if (value !== raw) {
        return { present: true, valid: false };
      }
    }
  }
  return { present, valid: true, ...(value !== undefined ? { value } : {}) };
};

interface ContextLinesField {
  readonly present: boolean;
  readonly valid: boolean;
  readonly value?: number | undefined;
}

const getContextLinesField = (record: Record<string, unknown>): ContextLinesField => {
  let present = false;
  let value: number | undefined;
  for (const key of ["context_lines", "contextLines"] as const) {
    if (record[key] !== undefined) {
      present = true;
      const raw = record[key];
      if (
        typeof raw !== "number" ||
        !Number.isSafeInteger(raw) ||
        raw < 0 ||
        raw > MAX_READ_CONTEXT_LINES
      ) {
        return { present: true, valid: false };
      }
      if (value === undefined) {
        value = raw;
      } else if (value !== raw) {
        return { present: true, valid: false };
      }
    }
  }
  return { present, valid: true, ...(value !== undefined ? { value } : {}) };
};

const getStringSymbol = (record: Record<string, unknown>): string | undefined => {
  const raw = record.symbol;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const formatBudgetWarning = (callCount: number, maxCalls: number): string =>
  callCount >= maxCalls
    ? `[Inspector budget warning: call ${callCount}/${maxCalls}. Budget reached; stop exploring and synthesize your findings now.]`
    : `[Inspector budget warning: call ${callCount}/${maxCalls}. Wrap up exploration and synthesize your findings before call ${maxCalls}.]`;

const formatBudgetBlockedMessage = (
  toolName: string,
  callCount: number,
  maxCalls: number,
): string =>
  `[Inspector budget exceeded: call ${callCount}/${maxCalls}. Stop calling ${toolName}, synthesize your findings from evidence already gathered, and finish your turn.]`;

const formatRangeStub = (
  displayPath: string,
  reqStart: number,
  reqEnd: number,
  covering: ReadLineInterval,
): string =>
  `${displayPath} L${reqStart}-${reqEnd} [already read earlier in this run (covered by L${covering.start}-${covering.end}); reuse earlier output]`;

const formatEmptyFileStub = (displayPath: string): string =>
  `${displayPath} L1-0/0 [already read earlier in this run (empty file); reuse earlier output]`;

const formatSymbolStub = (
  displayPath: string,
  symbol: string,
  interval: ReadLineInterval | undefined,
): string =>
  interval === undefined
    ? `${displayPath} symbol ${symbol} [already read earlier in this run; reuse earlier output]`
    : `${displayPath} symbol ${symbol} L${interval.start}-${interval.end} [already read earlier in this run (covered by L${interval.start}-${interval.end}); reuse earlier output]`;

const formatOmittedRangesNote = (
  displayPath: string,
  omitted: ReadonlyArray<ReadLineInterval>,
): string => {
  const labels = omitted.map((range) => `L${range.start}-${range.end}`).join(", ");
  return `[${displayPath} ${labels} already read earlier in this run]`;
};

const buildTrimmedSliceRecord = (
  slice: Record<string, unknown>,
  startLine: number,
  endLine: number,
): Record<string, unknown> => {
  const copy: Record<string, unknown> = { ...slice };
  delete copy.startLine;
  delete copy.StartLine;
  delete copy.endLine;
  delete copy.EndLine;
  delete copy.maxLines;
  delete copy.MaxLines;
  copy.start_line = startLine;
  copy.end_line = endLine;
  copy.max_lines = Math.min(Math.max(1, endLine - startLine + 1), MAX_READ_LINES);
  return copy;
};

const parseReadBlocks = (output: string): ReadonlyArray<ParsedReadBlock> => {
  const lines = output.split("\n");
  const blocks: Array<{
    rawHeaderPath: string;
    strippedHeaderPath?: string | undefined;
    symbolHeaderLabel?: string | undefined;
    symbolSpan?: ReadLineInterval | undefined;
    startLine: number;
    endLine: number;
    totalLines: number;
    meta: string;
    omitted?: boolean | undefined;
    resumeLine?: number | undefined;
    workspaceDedupStub?: boolean | undefined;
    blockLines: Array<string>;
  }> = [];

  for (const line of lines) {
    if (!READ_LINE_PREFIX_RE.test(line)) {
      const match = READ_BLOCK_HEADER_RE.exec(line);
      if (match !== null) {
        const rawHeaderPath = match[1]!;
        const symbolHeaderMatch = SYMBOL_HEADER_SUFFIX_RE.exec(rawHeaderPath);
        const strippedHeaderPath = symbolHeaderMatch?.[1];
        const symbolHeaderLabel = symbolHeaderMatch?.[2];
        const symbolSpan =
          symbolHeaderMatch !== null
            ? {
                start: Number.parseInt(symbolHeaderMatch[3]!, 10),
                end: Number.parseInt(symbolHeaderMatch[4]!, 10),
              }
            : undefined;
        blocks.push({
          rawHeaderPath,
          ...(strippedHeaderPath !== undefined ? { strippedHeaderPath } : {}),
          ...(symbolHeaderLabel !== undefined ? { symbolHeaderLabel } : {}),
          ...(symbolSpan !== undefined ? { symbolSpan } : {}),
          startLine: Number.parseInt(match[2]!, 10),
          endLine: Number.parseInt(match[3]!, 10),
          totalLines: Number.parseInt(match[4]!, 10),
          meta: match[5]!,
          blockLines: [line],
        });
        continue;
      }
      const omittedMatch = OMITTED_READ_BLOCK_RE.exec(line);
      if (omittedMatch !== null) {
        const rawHeaderPath = omittedMatch[1]!;
        const parsedResumeLine = Number.parseInt(omittedMatch[2]!, 10);
        const resumeLine =
          Number.isSafeInteger(parsedResumeLine) && parsedResumeLine >= 1
            ? parsedResumeLine
            : undefined;
        const symbolHeaderMatch = SYMBOL_HEADER_SUFFIX_RE.exec(rawHeaderPath);
        const strippedHeaderPath = symbolHeaderMatch?.[1];
        const symbolHeaderLabel = symbolHeaderMatch?.[2];
        const symbolSpan =
          symbolHeaderMatch !== null
            ? {
                start: Number.parseInt(symbolHeaderMatch[3]!, 10),
                end: Number.parseInt(symbolHeaderMatch[4]!, 10),
              }
            : undefined;
        blocks.push({
          rawHeaderPath,
          ...(strippedHeaderPath !== undefined ? { strippedHeaderPath } : {}),
          ...(symbolHeaderLabel !== undefined ? { symbolHeaderLabel } : {}),
          ...(symbolSpan !== undefined ? { symbolSpan } : {}),
          startLine: 0,
          endLine: 0,
          totalLines: -1,
          meta: "",
          omitted: true,
          ...(resumeLine !== undefined ? { resumeLine } : {}),
          blockLines: [line],
        });
        continue;
      }
      const dedupMatch = WORKSPACE_DEDUP_STUB_RE.exec(line);
      if (dedupMatch !== null) {
        blocks.push({
          rawHeaderPath: dedupMatch[1]!,
          startLine: Number.parseInt(dedupMatch[2]!, 10),
          endLine: Number.parseInt(dedupMatch[3]!, 10),
          totalLines: -1,
          meta: "",
          workspaceDedupStub: true,
          blockLines: [line],
        });
        continue;
      }
    }
    const current = blocks.at(-1);
    if (current !== undefined) {
      current.blockLines.push(line);
    }
  }

  return blocks.map((block) => {
    while (block.blockLines.length > 1 && block.blockLines.at(-1) === "") {
      block.blockLines.pop();
    }
    return {
      rawHeaderPath: block.rawHeaderPath,
      ...(block.strippedHeaderPath !== undefined
        ? { strippedHeaderPath: block.strippedHeaderPath }
        : {}),
      ...(block.symbolHeaderLabel !== undefined
        ? { symbolHeaderLabel: block.symbolHeaderLabel }
        : {}),
      ...(block.symbolSpan !== undefined ? { symbolSpan: block.symbolSpan } : {}),
      startLine: block.startLine,
      endLine: block.endLine,
      totalLines: block.totalLines,
      meta: block.meta,
      ...(block.omitted ? { omitted: true } : {}),
      ...(block.resumeLine !== undefined ? { resumeLine: block.resumeLine } : {}),
      ...(block.workspaceDedupStub ? { workspaceDedupStub: true } : {}),
      text: block.blockLines.join("\n"),
    };
  });
};

const resolvePartialBatchCandidateFileKeys = (
  effectiveRoot: string,
  block: ParsedReadBlock,
  forwardedEntries: ReadonlyArray<Extract<ReadSlicePlanEntry, { readonly kind: "forwarded" }>>,
): ReadonlyArray<string> => {
  if (forwardedEntries.length === 0) return [];

  const matchedFileKeys = new Set<string>();
  const rawKey = buildCanonicalFileKey(effectiveRoot, block.rawHeaderPath).fileKey;
  for (const entry of forwardedEntries) {
    if (entry.fileKey === rawKey) {
      matchedFileKeys.add(entry.fileKey);
    }
  }

  if (block.strippedHeaderPath !== undefined) {
    const strippedKey = buildCanonicalFileKey(effectiveRoot, block.strippedHeaderPath).fileKey;
    for (const entry of forwardedEntries) {
      if (entry.requestedSymbol === true && entry.fileKey === strippedKey) {
        matchedFileKeys.add(entry.fileKey);
      }
    }
  }

  return [...matchedFileKeys];
};

type ForwardedReadSliceEntry = Extract<ReadSlicePlanEntry, { readonly kind: "forwarded" }>;
type PartialBatchMatchKind = "symbol" | "plain" | "all";

const entryCouldProduceBlock = (
  entry: ForwardedReadSliceEntry,
  block: ParsedReadBlock,
  matchKind: PartialBatchMatchKind,
): boolean => {
  if (block.workspaceDedupStub === true) {
    if (entry.forced === true) {
      return false;
    }
    if (entry.requestedSymbol !== true && entry.requestedRange !== undefined) {
      return (
        entry.requestedRange.start >= block.startLine && entry.requestedRange.start <= block.endLine
      );
    }
    return true;
  }
  if (matchKind === "plain" || entry.requestedSymbol !== true) {
    if (entry.requestedRange === undefined) {
      return true;
    }
    if (block.omitted === true) {
      return (
        block.resumeLine === undefined ||
        (block.resumeLine >= entry.requestedRange.start &&
          block.resumeLine <= entry.requestedRange.end + 1)
      );
    }
    if (block.endLine < block.startLine) {
      return block.totalLines === 0 || entry.requestedRange.start > block.totalLines;
    }
    if (block.startLine >= 1 && block.endLine >= block.startLine) {
      return (
        block.startLine === entry.requestedRange.start && block.endLine <= entry.requestedRange.end
      );
    }
    return true;
  }

  if (matchKind === "symbol") {
    const displayName = extractSymbolDisplayName(block.symbolHeaderLabel);
    if (
      displayName !== undefined &&
      entry.requestedSymbolName !== undefined &&
      !symbolKeyMatchesHeaderDisplay(entry.requestedSymbolName, displayName)
    ) {
      return false;
    }
    if (block.symbolSpan !== undefined) {
      const ctx = entry.requestedContextLines ?? 0;
      const desiredStart = Math.max(1, block.symbolSpan.start - ctx);
      const maxEnd = Math.min(
        block.symbolSpan.end + ctx,
        desiredStart + (entry.requestedMaxLines ?? MAX_READ_LINES) - 1,
      );
      if (block.omitted === true) {
        return (
          block.resumeLine === undefined ||
          (block.resumeLine >= desiredStart && block.resumeLine <= maxEnd + 1)
        );
      }
      if (block.startLine >= 1 && block.endLine >= block.startLine) {
        return block.startLine === desiredStart && block.endLine <= maxEnd;
      }
    }
    return true;
  }

  return true;
};

const computeMaxBipartiteMatchingSize = (adj: ReadonlyArray<ReadonlyArray<number>>): number => {
  const matchRight = new Map<number, number>();
  const tryMatch = (left: number, visited: Set<number>): boolean => {
    for (const right of adj[left] ?? []) {
      if (visited.has(right)) continue;
      visited.add(right);
      const currentLeft = matchRight.get(right);
      if (currentLeft === undefined || tryMatch(currentLeft, visited)) {
        matchRight.set(right, left);
        return true;
      }
    }
    return false;
  };

  let matched = 0;
  for (let left = 0; left < adj.length; left += 1) {
    if (tryMatch(left, new Set<number>())) {
      matched += 1;
    }
  }
  return matched;
};

const resolvePlausibleForwardedEntries = (
  effectiveRoot: string,
  block: ParsedReadBlock,
  fileKey: string,
  forwardedEntries: ReadonlyArray<ForwardedReadSliceEntry>,
): {
  readonly matchKind: PartialBatchMatchKind;
  readonly entries: ReadonlyArray<ForwardedReadSliceEntry>;
} => {
  const rawKey = buildCanonicalFileKey(effectiveRoot, block.rawHeaderPath).fileKey;
  if (block.workspaceDedupStub === true) {
    if (rawKey !== fileKey) {
      return { matchKind: "all", entries: [] };
    }
    return {
      matchKind: "all",
      entries: forwardedEntries
        .filter((entry) => entry.fileKey === fileKey && entry.forced !== true)
        .filter((entry) => entryCouldProduceBlock(entry, block, "all")),
    };
  }
  const strippedKey =
    block.strippedHeaderPath !== undefined
      ? buildCanonicalFileKey(effectiveRoot, block.strippedHeaderPath).fileKey
      : undefined;
  if (strippedKey === fileKey && rawKey !== fileKey) {
    const matched = forwardedEntries.filter(
      (entry) => entry.fileKey === fileKey && entry.requestedSymbol === true,
    );
    if (matched.length > 0) {
      return {
        matchKind: "symbol",
        entries: matched.filter((entry) => entryCouldProduceBlock(entry, block, "symbol")),
      };
    }
  } else if (rawKey === fileKey && strippedKey !== fileKey) {
    const matched = forwardedEntries.filter(
      (entry) => entry.fileKey === fileKey && entry.requestedSymbol !== true,
    );
    if (matched.length > 0) {
      return {
        matchKind: "plain",
        entries: matched.filter((entry) => entryCouldProduceBlock(entry, block, "plain")),
      };
    }
  }
  return {
    matchKind: "all",
    entries: forwardedEntries
      .filter((entry) => entry.fileKey === fileKey)
      .filter((entry) => entryCouldProduceBlock(entry, block, "all")),
  };
};

export class LeafInspectorGuardrails {
  private readonly warnAtCall: number;
  private readonly maxCalls: number;
  private readonly maxRuns: number;
  private readonly runs = new Map<string, InspectorRunState>();

  constructor(options?: LeafInspectorGuardrailsOptions) {
    this.warnAtCall = Math.max(1, options?.warnAtCall ?? DEFAULT_INSPECTOR_WARN_AT_CALL);
    this.maxCalls = Math.max(this.warnAtCall, options?.maxCalls ?? DEFAULT_INSPECTOR_MAX_CALLS);
    this.maxRuns = Math.max(1, options?.maxRuns ?? DEFAULT_INSPECTOR_MAX_RUNS);
  }

  private getOrCreateRun(runKey: string): InspectorRunState {
    const existing = this.runs.get(runKey);
    if (existing !== undefined) {
      this.runs.delete(runKey);
      this.runs.set(runKey, existing);
      return existing;
    }
    if (this.runs.size >= this.maxRuns) {
      const oldestKey = this.runs.keys().next().value;
      if (oldestKey !== undefined) {
        this.runs.delete(oldestKey);
      }
    }
    const created: InspectorRunState = {
      callCount: 0,
      files: new Map(),
    };
    this.runs.set(runKey, created);
    return created;
  }

  private getOrCreateFileHistory(run: InspectorRunState, fileKey: string): FileReadHistory {
    let history = run.files.get(fileKey);
    if (history === undefined) {
      history = {
        intervals: [],
        knownTotalLines: undefined,
        emptyFileSeen: false,
        seenSymbols: new Map(),
      };
      run.files.set(fileKey, history);
    }
    return history;
  }

  clearRun(runKey: string): void {
    this.runs.delete(runKey);
  }

  clearThread(threadId: string): void {
    const prefix = `${threadId}::`;
    for (const key of this.runs.keys()) {
      if (key === threadId || key.startsWith(prefix)) {
        this.runs.delete(key);
      }
    }
  }

  activeRunCount(): number {
    return this.runs.size;
  }

  getCallCount(runKey: string): number {
    return this.runs.get(runKey)?.callCount ?? 0;
  }

  getReadIntervals(
    runKey: string,
    root: string,
    relativePath: string,
  ): ReadonlyArray<ReadLineInterval> {
    const run = this.runs.get(runKey);
    if (run === undefined) return [];
    const { fileKey } = buildCanonicalFileKey(root, relativePath);
    const history = run.files.get(fileKey);
    return history === undefined ? [] : [...history.intervals];
  }

  recordReadInterval(
    runKey: string,
    root: string,
    relativePath: string,
    startLine: number,
    endLine: number,
    totalLines?: number,
  ): void {
    const run = this.getOrCreateRun(runKey);
    const { fileKey } = buildCanonicalFileKey(root, relativePath);
    this.recordIntervalByKey(run, fileKey, startLine, endLine, totalLines);
  }

  private clipHistoryToTotalLines(history: FileReadHistory, totalLines: number): void {
    if (totalLines === 0) {
      history.intervals = [];
      history.seenSymbols.clear();
      return;
    }
    history.intervals = history.intervals
      .filter((interval) => interval.start <= totalLines)
      .map((interval) =>
        interval.end > totalLines ? { start: interval.start, end: totalLines } : interval,
      );
    for (const [symbol, interval] of history.seenSymbols) {
      if (interval !== undefined && interval.end > totalLines) {
        history.seenSymbols.delete(symbol);
      }
    }
  }

  private recordKnownTotalLines(
    run: InspectorRunState,
    fileKey: string,
    totalLines?: number,
  ): FileReadHistory | undefined {
    if (totalLines === undefined || !Number.isInteger(totalLines) || totalLines < 0) {
      return undefined;
    }
    const history = this.getOrCreateFileHistory(run, fileKey);
    history.knownTotalLines = totalLines;
    history.emptyFileSeen = totalLines === 0;
    this.clipHistoryToTotalLines(history, totalLines);
    return history;
  }

  private recordIntervalByKey(
    run: InspectorRunState,
    fileKey: string,
    startLine: number,
    endLine: number,
    totalLines?: number,
  ): void {
    const history =
      this.recordKnownTotalLines(run, fileKey, totalLines) ??
      this.getOrCreateFileHistory(run, fileKey);
    if (startLine >= 1 && endLine >= startLine) {
      history.intervals = mergeInterval(history.intervals, startLine, endLine);
    }
  }

  private evictOverlappingSymbols(
    history: FileReadHistory,
    startLine: number,
    endLine: number,
  ): void {
    for (const [symbol, interval] of history.seenSymbols) {
      if (interval === undefined || (interval.start <= endLine && interval.end >= startLine)) {
        history.seenSymbols.delete(symbol);
      }
    }
  }

  private evictMismatchedRequestedSymbol(
    history: FileReadHistory,
    symbolName: string,
    block: ParsedReadBlock,
    truncated: boolean,
  ): void {
    if (truncated) {
      history.seenSymbols.delete(symbolName);
      return;
    }
    if (block.symbolSpan !== undefined) {
      const cached = history.seenSymbols.get(symbolName);
      if (
        cached === undefined ||
        cached.start !== block.symbolSpan.start ||
        cached.end !== block.symbolSpan.end
      ) {
        history.seenSymbols.delete(symbolName);
      }
    }
  }

  private invalidateIncompleteCoverage(
    history: FileReadHistory,
    startLine: number,
    endLine: number,
  ): void {
    if (startLine >= 1 && endLine >= startLine) {
      history.intervals = subtractInterval(history.intervals, startLine, endLine);
      this.evictOverlappingSymbols(history, startLine, endLine);
    }
  }

  private invalidateConflictingEof(history: FileReadHistory, totalLines: number): void {
    if (!Number.isInteger(totalLines) || totalLines < 0) {
      return;
    }
    if (history.knownTotalLines !== undefined && history.knownTotalLines !== totalLines) {
      history.knownTotalLines = undefined;
      history.emptyFileSeen = false;
    } else if (totalLines > 0 && history.emptyFileSeen) {
      history.emptyFileSeen = false;
    }
    this.clipHistoryToTotalLines(history, totalLines);
  }

  private invalidateOmittedBlockState(
    history: FileReadHistory,
    block: ParsedReadBlock,
    includeSymbolSpan: boolean,
  ): void {
    const minObservedLines = Math.max(
      1,
      block.resumeLine ?? 1,
      includeSymbolSpan ? (block.symbolSpan?.end ?? 0) : 0,
    );
    history.emptyFileSeen = false;
    if (history.knownTotalLines !== undefined && history.knownTotalLines < minObservedLines) {
      history.knownTotalLines = undefined;
    }
  }

  private invalidateHeaderSymbolState(
    history: FileReadHistory,
    block: ParsedReadBlock,
    evictMatchedUnconditionally: boolean,
  ): void {
    const displayName = extractSymbolDisplayName(block.symbolHeaderLabel);
    if (displayName === undefined || block.symbolSpan === undefined) {
      history.seenSymbols.clear();
      return;
    }
    for (const [cachedKey, cachedSpan] of history.seenSymbols) {
      if (symbolKeyMatchesHeaderDisplay(cachedKey, displayName)) {
        if (
          evictMatchedUnconditionally ||
          cachedSpan === undefined ||
          cachedSpan.start !== block.symbolSpan.start ||
          cachedSpan.end !== block.symbolSpan.end
        ) {
          history.seenSymbols.delete(cachedKey);
        }
      } else if (
        evictMatchedUnconditionally &&
        (cachedSpan === undefined ||
          (cachedSpan.start <= block.symbolSpan.end && cachedSpan.end >= block.symbolSpan.start))
      ) {
        history.seenSymbols.delete(cachedKey);
      }
    }
  }

  recordReadOutput(runKey: string, outputText: string, canonicalRoot = ""): void {
    const run = this.getOrCreateRun(runKey);
    const blocks = parseReadBlocks(outputText);
    for (const block of blocks) {
      if (block.workspaceDedupStub === true) {
        continue;
      }
      if (block.omitted === true) {
        const rawKey = buildCanonicalFileKey(canonicalRoot, block.rawHeaderPath).fileKey;
        const rawHistory = run.files.get(rawKey);
        if (rawHistory !== undefined) {
          this.invalidateOmittedBlockState(rawHistory, block, false);
        }
        if (block.strippedHeaderPath !== undefined) {
          const strippedKey = buildCanonicalFileKey(
            canonicalRoot,
            block.strippedHeaderPath,
          ).fileKey;
          if (strippedKey !== rawKey) {
            const strippedHistory = run.files.get(strippedKey);
            if (strippedHistory !== undefined) {
              this.invalidateOmittedBlockState(strippedHistory, block, true);
              this.invalidateHeaderSymbolState(strippedHistory, block, true);
            }
          }
        }
        continue;
      }
      const lineTruncated = hasHeaderFlag(block.meta, "line_truncated");
      const symbolTruncated = hasHeaderFlag(block.meta, "symbol_truncated");
      if (block.strippedHeaderPath !== undefined) {
        const rawKey = buildCanonicalFileKey(canonicalRoot, block.rawHeaderPath).fileKey;
        const strippedKey = buildCanonicalFileKey(canonicalRoot, block.strippedHeaderPath).fileKey;
        const candidateKeys = new Set([rawKey, strippedKey]);
        for (const candidateKey of candidateKeys) {
          const history = run.files.get(candidateKey);
          if (history === undefined) continue;
          this.invalidateConflictingEof(history, block.totalLines);
          if (lineTruncated) {
            this.invalidateIncompleteCoverage(history, block.startLine, block.endLine);
          }
          if (candidateKey === strippedKey) {
            this.invalidateHeaderSymbolState(history, block, lineTruncated || symbolTruncated);
          }
          if (
            !lineTruncated &&
            symbolTruncated &&
            block.startLine >= 1 &&
            block.endLine >= block.startLine
          ) {
            this.evictOverlappingSymbols(history, block.startLine, block.endLine);
          }
        }
        continue;
      }
      const { fileKey } = buildCanonicalFileKey(canonicalRoot, block.rawHeaderPath);
      if (lineTruncated) {
        const history =
          this.recordKnownTotalLines(run, fileKey, block.totalLines) ?? run.files.get(fileKey);
        if (history !== undefined) {
          this.invalidateIncompleteCoverage(history, block.startLine, block.endLine);
        }
        continue;
      }
      this.recordIntervalByKey(run, fileKey, block.startLine, block.endLine, block.totalLines);
      if (symbolTruncated && block.startLine >= 1 && block.endLine >= block.startLine) {
        const history = run.files.get(fileKey);
        if (history !== undefined) {
          this.evictOverlappingSymbols(history, block.startLine, block.endLine);
        }
      }
    }
  }

  private evaluateReadSlice(
    run: InspectorRunState,
    effectiveRoot: string,
    slice: Record<string, unknown>,
    topContextField?: ContextLinesField,
    topForce?: boolean,
    bypassDedup = false,
  ):
    | { readonly kind: "stub"; readonly text: string }
    | {
        readonly kind: "forward";
        readonly slice: Record<string, unknown>;
        readonly fileKey: string;
        readonly displayPath: string;
        readonly trimmed: boolean;
        readonly omittedNote?: string | undefined;
        readonly requestedSymbol?: boolean | undefined;
        readonly requestedSymbolName?: string | undefined;
        readonly requestedRange?: ReadLineInterval | undefined;
        readonly requestedContextLines?: number | undefined;
        readonly requestedMaxLines?: number | undefined;
        readonly forced?: boolean | undefined;
        readonly symbolTarget?: PendingSymbolTarget | undefined;
      }
    | undefined {
    const rawPath = slice.path;
    if (
      typeof rawPath !== "string" ||
      rawPath.trim().length === 0 ||
      rawPath.length > MAX_READ_PATH_CHARS
    ) {
      return undefined;
    }
    if (
      slice.symbol !== undefined &&
      (typeof slice.symbol !== "string" ||
        slice.symbol.trim().length === 0 ||
        slice.symbol.length > MAX_READ_SYMBOL_CHARS)
    ) {
      return undefined;
    }
    if (slice.force !== undefined && typeof slice.force !== "boolean") {
      return undefined;
    }

    const startField = getPositiveIntField(slice, ["start_line", "startLine", "StartLine"]);
    const endField = getPositiveIntField(slice, ["end_line", "endLine", "EndLine"]);
    const maxField = getPositiveIntField(
      slice,
      ["max_lines", "maxLines", "MaxLines"],
      MAX_READ_LINES,
    );
    const sliceContextField = getContextLinesField(slice);
    if (!startField.valid || !endField.valid || !maxField.valid || !sliceContextField.valid) {
      return undefined;
    }

    const effectiveForce = (slice.force as boolean | undefined) ?? topForce ?? false;
    const { fileKey, displayPath } = buildCanonicalFileKey(effectiveRoot, rawPath);
    const history = run.files.get(fileKey);
    const symbol = getStringSymbol(slice);
    const hasExplicitRange = startField.present || endField.present || maxField.present;
    const effectiveContextLines = sliceContextField.present
      ? (sliceContextField.value ?? 0)
      : (topContextField?.value ?? 0);
    const hasContextLines = effectiveContextLines > 0;

    if (symbol !== undefined) {
      if (startField.present || endField.present) {
        return undefined;
      }
      if (
        !effectiveForce &&
        !bypassDedup &&
        !hasExplicitRange &&
        !hasContextLines &&
        history !== undefined &&
        history.seenSymbols.has(symbol)
      ) {
        return {
          kind: "stub",
          text: formatSymbolStub(displayPath, symbol, history.seenSymbols.get(symbol)),
        };
      }
      return {
        kind: "forward",
        slice,
        fileKey,
        displayPath,
        trimmed: false,
        requestedSymbol: true,
        requestedSymbolName: symbol,
        requestedContextLines: effectiveContextLines,
        requestedMaxLines: maxField.value ?? MAX_READ_LINES,
        ...(effectiveForce ? { forced: true } : {}),
        ...(!hasExplicitRange && !hasContextLines ? { symbolTarget: { fileKey, symbol } } : {}),
      };
    }

    const startLine = startField.value ?? 1;
    const maxLines =
      maxField.value !== undefined
        ? maxField.value
        : endField.value !== undefined
          ? Math.min(Math.max(1, endField.value - startLine + 1), MAX_READ_LINES)
          : DEFAULT_READ_LINES;
    const nominalEnd = startLine + maxLines - 1;

    if (history === undefined || effectiveForce || bypassDedup) {
      return {
        kind: "forward",
        slice,
        fileKey,
        displayPath,
        trimmed: false,
        requestedRange: { start: startLine, end: nominalEnd },
        ...(effectiveForce ? { forced: true } : {}),
      };
    }

    if (history.knownTotalLines === 0 && history.emptyFileSeen && startLine === 1) {
      return {
        kind: "stub",
        text: formatEmptyFileStub(displayPath),
      };
    }

    if (history.knownTotalLines !== undefined && startLine > history.knownTotalLines) {
      return {
        kind: "forward",
        slice,
        fileKey,
        displayPath,
        trimmed: false,
        requestedRange: { start: startLine, end: nominalEnd },
      };
    }

    const effectiveEnd =
      history.knownTotalLines !== undefined
        ? Math.min(nominalEnd, history.knownTotalLines)
        : nominalEnd;

    let curStart = startLine;
    let curEnd = effectiveEnd;
    const omitted: Array<ReadLineInterval> = [];

    const prefixCover = findCoveringInterval(history.intervals, curStart);
    if (prefixCover !== undefined) {
      if (prefixCover.end >= curEnd) {
        return {
          kind: "stub",
          text: formatRangeStub(displayPath, startLine, effectiveEnd, prefixCover),
        };
      }
      omitted.push({ start: curStart, end: prefixCover.end });
      curStart = prefixCover.end + 1;
    }

    const suffixCover = findCoveringInterval(history.intervals, curEnd);
    if (suffixCover !== undefined) {
      if (suffixCover.start <= curStart) {
        return {
          kind: "stub",
          text: formatRangeStub(displayPath, startLine, effectiveEnd, suffixCover),
        };
      }
      omitted.push({ start: suffixCover.start, end: curEnd });
      curEnd = suffixCover.start - 1;
    }

    if (omitted.length > 0 && curStart <= curEnd) {
      return {
        kind: "forward",
        slice: buildTrimmedSliceRecord(slice, curStart, curEnd),
        fileKey,
        displayPath,
        trimmed: true,
        requestedRange: { start: curStart, end: curEnd },
        omittedNote: formatOmittedRangesNote(displayPath, omitted),
      };
    }

    return {
      kind: "forward",
      slice,
      fileKey,
      displayPath,
      trimmed: false,
      requestedRange: { start: startLine, end: nominalEnd },
    };
  }

  beforeCall(input: LeafInspectorBeforeCallInput): LeafInspectorBeforeCallDecision {
    const run = this.getOrCreateRun(input.runKey);
    run.callCount += 1;
    const callCount = run.callCount;

    if (callCount > this.maxCalls && BUDGET_BLOCKED_TOOLS.has(input.toolName)) {
      return {
        action: "block",
        message: formatBudgetBlockedMessage(input.toolName, callCount, this.maxCalls),
        telemetry: {
          callCount,
          budgetWarningAppended: false,
          budgetBlocked: true,
          dedupedSliceCount: 0,
        },
      };
    }

    const budgetWarning =
      callCount >= this.warnAtCall ? formatBudgetWarning(callCount, this.maxCalls) : undefined;
    const argsRecord = isPlainRecord(input.args) ? input.args : undefined;
    const explicitRoot =
      argsRecord !== undefined &&
      typeof argsRecord.root === "string" &&
      argsRecord.root.trim().length > 0
        ? argsRecord.root
        : undefined;
    const effectiveRoot = explicitRoot ?? input.canonicalRoot ?? "";

    if (input.toolName !== "ec_ws_read" || argsRecord === undefined) {
      return {
        action: "proceed",
        args: input.args,
        plan: {
          runKey: input.runKey,
          toolName: input.toolName,
          effectiveRoot,
          callCount,
          dedupedSliceCount: 0,
          budgetWarning,
          forwardedCount: 0,
        },
        telemetry: {
          callCount,
          budgetWarningAppended: budgetWarning !== undefined,
          budgetBlocked: false,
          dedupedSliceCount: 0,
        },
      };
    }

    if (
      (argsRecord.root !== undefined &&
        (typeof argsRecord.root !== "string" || argsRecord.root.length > MAX_READ_PATH_CHARS)) ||
      (argsRecord.force !== undefined && typeof argsRecord.force !== "boolean") ||
      (argsRecord.reads !== undefined && !Array.isArray(argsRecord.reads))
    ) {
      return {
        action: "proceed",
        args: input.args,
        plan: {
          runKey: input.runKey,
          toolName: input.toolName,
          effectiveRoot,
          callCount,
          dedupedSliceCount: 0,
          budgetWarning,
          forwardedCount: 0,
        },
        telemetry: {
          callCount,
          budgetWarningAppended: budgetWarning !== undefined,
          budgetBlocked: false,
          dedupedSliceCount: 0,
        },
      };
    }

    const hasReads = Array.isArray(argsRecord.reads);
    const hasPath = typeof argsRecord.path === "string" && argsRecord.path.trim().length > 0;
    const hasMixedBatchSingleParam =
      hasReads && SINGLE_READ_ONLY_KEYS.some((key) => argsRecord[key] !== undefined);

    // Leave invalid empty or mixed forms untouched so schema/handler validation rejects them.
    if (hasMixedBatchSingleParam || (!hasReads && !hasPath)) {
      return {
        action: "proceed",
        args: input.args,
        plan: {
          runKey: input.runKey,
          toolName: input.toolName,
          effectiveRoot,
          callCount,
          dedupedSliceCount: 0,
          budgetWarning,
          forwardedCount: 0,
        },
        telemetry: {
          callCount,
          budgetWarningAppended: budgetWarning !== undefined,
          budgetBlocked: false,
          dedupedSliceCount: 0,
        },
      };
    }

    if (!hasReads) {
      const evaluated = this.evaluateReadSlice(run, effectiveRoot, argsRecord);
      if (evaluated === undefined) {
        return {
          action: "proceed",
          args: input.args,
          plan: {
            runKey: input.runKey,
            toolName: input.toolName,
            effectiveRoot,
            callCount,
            dedupedSliceCount: 0,
            budgetWarning,
            forwardedCount: 0,
          },
          telemetry: {
            callCount,
            budgetWarningAppended: budgetWarning !== undefined,
            budgetBlocked: false,
            dedupedSliceCount: 0,
          },
        };
      }

      if (evaluated.kind === "stub") {
        const output =
          budgetWarning === undefined ? evaluated.text : `${evaluated.text}\n\n${budgetWarning}`;
        return {
          action: "short_circuit",
          output,
          telemetry: {
            callCount,
            budgetWarningAppended: budgetWarning !== undefined,
            budgetBlocked: false,
            dedupedSliceCount: 1,
          },
        };
      }

      const dedupedSliceCount = evaluated.trimmed ? 1 : 0;
      const entry: ReadSlicePlanEntry = {
        kind: "forwarded",
        forwardedIndex: 0,
        fileKey: evaluated.fileKey,
        displayPath: evaluated.displayPath,
        omittedNote: evaluated.omittedNote,
        requestedSymbol: evaluated.requestedSymbol,
        requestedSymbolName: evaluated.requestedSymbolName,
        requestedRange: evaluated.requestedRange,
        requestedContextLines: evaluated.requestedContextLines,
        requestedMaxLines: evaluated.requestedMaxLines,
        forced: evaluated.forced,
        symbolTarget: evaluated.symbolTarget,
      };
      return {
        action: "proceed",
        args: evaluated.slice,
        plan: {
          runKey: input.runKey,
          toolName: input.toolName,
          effectiveRoot,
          callCount,
          dedupedSliceCount,
          budgetWarning,
          readEntries: [entry],
          forwardedCount: 1,
        },
        telemetry: {
          callCount,
          budgetWarningAppended: budgetWarning !== undefined,
          budgetBlocked: false,
          dedupedSliceCount,
        },
      };
    }

    const rawSlices = argsRecord.reads as ReadonlyArray<unknown>;
    if (rawSlices.length === 0 || rawSlices.length > MAX_BATCH_READ_SLICES) {
      return {
        action: "proceed",
        args: input.args,
        plan: {
          runKey: input.runKey,
          toolName: input.toolName,
          effectiveRoot,
          callCount,
          dedupedSliceCount: 0,
          budgetWarning,
          forwardedCount: 0,
        },
        telemetry: {
          callCount,
          budgetWarningAppended: budgetWarning !== undefined,
          budgetBlocked: false,
          dedupedSliceCount: 0,
        },
      };
    }

    const topContextField = getContextLinesField(argsRecord);
    if (!topContextField.valid) {
      return {
        action: "proceed",
        args: input.args,
        plan: {
          runKey: input.runKey,
          toolName: input.toolName,
          effectiveRoot,
          callCount,
          dedupedSliceCount: 0,
          budgetWarning,
          forwardedCount: 0,
        },
        telemetry: {
          callCount,
          budgetWarningAppended: budgetWarning !== undefined,
          budgetBlocked: false,
          dedupedSliceCount: 0,
        },
      };
    }

    const topForce = typeof argsRecord.force === "boolean" ? argsRecord.force : undefined;
    const forcedBatchFileKeys = new Set<string>();
    for (const item of rawSlices) {
      if (
        isPlainRecord(item) &&
        typeof item.path === "string" &&
        item.path.trim().length > 0 &&
        item.path.length <= MAX_READ_PATH_CHARS &&
        (item.force === true || (item.force === undefined && topForce === true))
      ) {
        forcedBatchFileKeys.add(buildCanonicalFileKey(effectiveRoot, item.path).fileKey);
      }
    }
    const entries: Array<ReadSlicePlanEntry> = [];
    const forwardedSlices: Array<unknown> = [];
    let dedupedSliceCount = 0;

    for (const item of rawSlices) {
      if (!isPlainRecord(item)) {
        // Leave malformed batch items untouched for normal schema/handler validation.
        return {
          action: "proceed",
          args: input.args,
          plan: {
            runKey: input.runKey,
            toolName: input.toolName,
            effectiveRoot,
            callCount,
            dedupedSliceCount: 0,
            budgetWarning,
            forwardedCount: 0,
          },
          telemetry: {
            callCount,
            budgetWarningAppended: budgetWarning !== undefined,
            budgetBlocked: false,
            dedupedSliceCount: 0,
          },
        };
      }
      const sliceBypassDedup =
        typeof item.path === "string" &&
        item.path.trim().length > 0 &&
        item.path.length <= MAX_READ_PATH_CHARS &&
        forcedBatchFileKeys.has(buildCanonicalFileKey(effectiveRoot, item.path).fileKey);
      const evaluated = this.evaluateReadSlice(
        run,
        effectiveRoot,
        item,
        topContextField,
        topForce,
        sliceBypassDedup,
      );
      if (evaluated === undefined) {
        return {
          action: "proceed",
          args: input.args,
          plan: {
            runKey: input.runKey,
            toolName: input.toolName,
            effectiveRoot,
            callCount,
            dedupedSliceCount: 0,
            budgetWarning,
            forwardedCount: 0,
          },
          telemetry: {
            callCount,
            budgetWarningAppended: budgetWarning !== undefined,
            budgetBlocked: false,
            dedupedSliceCount: 0,
          },
        };
      }
      if (evaluated.kind === "stub") {
        dedupedSliceCount += 1;
        entries.push({ kind: "stub", text: evaluated.text });
      } else {
        if (evaluated.trimmed) {
          dedupedSliceCount += 1;
        }
        const forwardedIndex = forwardedSlices.length;
        forwardedSlices.push(evaluated.slice);
        entries.push({
          kind: "forwarded",
          forwardedIndex,
          fileKey: evaluated.fileKey,
          displayPath: evaluated.displayPath,
          omittedNote: evaluated.omittedNote,
          requestedSymbol: evaluated.requestedSymbol,
          requestedSymbolName: evaluated.requestedSymbolName,
          requestedRange: evaluated.requestedRange,
          requestedContextLines: evaluated.requestedContextLines,
          requestedMaxLines: evaluated.requestedMaxLines,
          forced: evaluated.forced,
          symbolTarget: evaluated.symbolTarget,
        });
      }
    }

    if (forwardedSlices.length === 0) {
      const joined = entries
        .map((entry) => (entry.kind === "stub" ? entry.text : ""))
        .filter((text) => text.length > 0)
        .join("\n\n");
      const output = budgetWarning === undefined ? joined : `${joined}\n\n${budgetWarning}`;
      return {
        action: "short_circuit",
        output,
        telemetry: {
          callCount,
          budgetWarningAppended: budgetWarning !== undefined,
          budgetBlocked: false,
          dedupedSliceCount,
        },
      };
    }

    const forwardedArgs =
      dedupedSliceCount === 0 ? input.args : { ...argsRecord, reads: forwardedSlices };
    return {
      action: "proceed",
      args: forwardedArgs,
      plan: {
        runKey: input.runKey,
        toolName: input.toolName,
        effectiveRoot,
        callCount,
        dedupedSliceCount,
        budgetWarning,
        readEntries: entries,
        forwardedCount: forwardedSlices.length,
      },
      telemetry: {
        callCount,
        budgetWarningAppended: budgetWarning !== undefined,
        budgetBlocked: false,
        dedupedSliceCount,
      },
    };
  }

  afterCall(plan: LeafInspectorCallPlan, rawOutput: string): LeafInspectorAfterCallResult {
    let output = rawOutput;

    if (plan.toolName === "ec_ws_read") {
      const run = this.getOrCreateRun(plan.runKey);
      const parsedBlocks = parseReadBlocks(rawOutput);
      const forwardedEntries =
        plan.readEntries?.filter(
          (entry): entry is ForwardedReadSliceEntry => entry.kind === "forwarded",
        ) ?? [];

      const alignedByIndex =
        plan.readEntries !== undefined &&
        plan.forwardedCount > 0 &&
        parsedBlocks.length === forwardedEntries.length;

      if (alignedByIndex) {
        const nonOmittedForcedFileKeys = new Set<string>();
        for (let index = 0; index < forwardedEntries.length; index += 1) {
          const entry = forwardedEntries[index]!;
          const block = parsedBlocks[index]!;
          if (
            block.omitted !== true &&
            block.workspaceDedupStub !== true &&
            entry.forced === true
          ) {
            nonOmittedForcedFileKeys.add(entry.fileKey);
            if (entry.symbolTarget !== undefined) {
              nonOmittedForcedFileKeys.add(entry.symbolTarget.fileKey);
            }
          }
        }
        for (const fileKey of nonOmittedForcedFileKeys) {
          run.files.delete(fileKey);
        }

        for (let index = 0; index < forwardedEntries.length; index += 1) {
          const entry = forwardedEntries[index]!;
          const block = parsedBlocks[index]!;
          if (block.workspaceDedupStub === true) {
            continue;
          }
          if (block.omitted === true) {
            const history = run.files.get(entry.fileKey);
            if (history !== undefined) {
              this.invalidateOmittedBlockState(history, block, entry.requestedSymbol === true);
              if (entry.forced === true) {
                history.seenSymbols.clear();
              } else if (entry.requestedSymbol === true) {
                this.invalidateHeaderSymbolState(history, block, true);
              }
            }
            if (entry.symbolTarget !== undefined || entry.requestedSymbolName !== undefined) {
              run.files
                .get(entry.symbolTarget?.fileKey ?? entry.fileKey)
                ?.seenSymbols.delete(entry.symbolTarget?.symbol ?? entry.requestedSymbolName!);
            }
            continue;
          }
          const lineTruncated = hasHeaderFlag(block.meta, "line_truncated");
          const symbolTruncated = hasHeaderFlag(block.meta, "symbol_truncated");
          if (lineTruncated) {
            const history =
              this.recordKnownTotalLines(run, entry.fileKey, block.totalLines) ??
              run.files.get(entry.fileKey);
            if (history !== undefined) {
              this.invalidateIncompleteCoverage(history, block.startLine, block.endLine);
            }
          } else {
            this.recordIntervalByKey(
              run,
              entry.fileKey,
              block.startLine,
              block.endLine,
              block.totalLines,
            );
            if (symbolTruncated && block.startLine >= 1 && block.endLine >= block.startLine) {
              const history = run.files.get(entry.fileKey);
              if (history !== undefined) {
                this.evictOverlappingSymbols(history, block.startLine, block.endLine);
              }
            }
          }
          if (entry.requestedSymbol === true && block.strippedHeaderPath !== undefined) {
            const history = run.files.get(entry.fileKey);
            if (history !== undefined) {
              this.invalidateHeaderSymbolState(history, block, lineTruncated || symbolTruncated);
            }
          }
          if (
            entry.symbolTarget !== undefined &&
            !lineTruncated &&
            !symbolTruncated &&
            block.startLine >= 1 &&
            block.endLine >= block.startLine
          ) {
            const history = this.getOrCreateFileHistory(run, entry.symbolTarget.fileKey);
            history.seenSymbols.set(entry.symbolTarget.symbol, {
              start: block.startLine,
              end: block.endLine,
            });
          } else if (entry.symbolTarget !== undefined) {
            run.files
              .get(entry.symbolTarget.fileKey)
              ?.seenSymbols.delete(entry.symbolTarget.symbol);
          } else if (entry.requestedSymbolName !== undefined) {
            const history = run.files.get(entry.fileKey);
            if (history !== undefined) {
              this.evictMismatchedRequestedSymbol(
                history,
                entry.requestedSymbolName,
                block,
                lineTruncated || symbolTruncated,
              );
            }
          }
        }

        if (plan.dedupedSliceCount > 0) {
          const parts: Array<string> = [];
          for (const entry of plan.readEntries!) {
            if (entry.kind === "stub") {
              parts.push(entry.text);
            } else {
              const block = parsedBlocks[entry.forwardedIndex]!;
              parts.push(
                entry.omittedNote === undefined
                  ? block.text
                  : `${entry.omittedNote}\n${block.text}`,
              );
            }
          }
          output = parts.join("\n\n");
        }
      } else {
        const resolvedBlocks = parsedBlocks.map((block) => ({
          block,
          candidates: resolvePartialBatchCandidateFileKeys(
            plan.effectiveRoot,
            block,
            forwardedEntries,
          ),
        }));
        const unambiguousNonOmittedByFile = new Map<
          string,
          Array<{
            readonly block: ParsedReadBlock;
            readonly plausibleEntries: ReadonlyArray<ForwardedReadSliceEntry>;
          }>
        >();
        for (const { block, candidates } of resolvedBlocks) {
          if (candidates.length !== 1 || block.omitted === true) continue;
          const fileKey = candidates[0]!;
          const { entries: plausibleEntries } = resolvePlausibleForwardedEntries(
            plan.effectiveRoot,
            block,
            fileKey,
            forwardedEntries,
          );
          const existing = unambiguousNonOmittedByFile.get(fileKey);
          if (existing !== undefined) {
            existing.push({ block, plausibleEntries });
          } else {
            unambiguousNonOmittedByFile.set(fileKey, [{ block, plausibleEntries }]);
          }
        }
        for (const [fileKey, fileBlocks] of unambiguousNonOmittedByFile) {
          const hasRealContent = fileBlocks.some((item) => item.block.workspaceDedupStub !== true);
          const allMatch = computeMaxBipartiteMatchingSize(
            fileBlocks.map(({ plausibleEntries }) =>
              plausibleEntries.map((entry) => entry.forwardedIndex),
            ),
          );
          const ordinaryMatch = computeMaxBipartiteMatchingSize(
            fileBlocks.map(({ plausibleEntries }) =>
              plausibleEntries
                .filter((entry) => entry.forced !== true)
                .map((entry) => entry.forwardedIndex),
            ),
          );
          if (hasRealContent && allMatch > ordinaryMatch) {
            run.files.delete(fileKey);
          }
        }

        for (const { block, candidates } of resolvedBlocks) {
          if (candidates.length === 0) continue;
          const strippedKey =
            block.strippedHeaderPath !== undefined
              ? buildCanonicalFileKey(plan.effectiveRoot, block.strippedHeaderPath).fileKey
              : undefined;
          if (block.omitted === true) {
            for (const fileKey of candidates) {
              const history = run.files.get(fileKey);
              if (history === undefined) continue;
              const { entries: plausibleEntries } = resolvePlausibleForwardedEntries(
                plan.effectiveRoot,
                block,
                fileKey,
                forwardedEntries,
              );
              const includeSymbolSpan =
                strippedKey !== undefined &&
                strippedKey === fileKey &&
                forwardedEntries.some(
                  (entry) => entry.fileKey === fileKey && entry.requestedSymbol === true,
                );
              this.invalidateOmittedBlockState(history, block, includeSymbolSpan);
              if (plausibleEntries.some((entry) => entry.forced === true)) {
                history.seenSymbols.clear();
              } else if (includeSymbolSpan) {
                this.invalidateHeaderSymbolState(history, block, true);
              }
              for (const entry of plausibleEntries) {
                if (entry.fileKey === fileKey && entry.requestedSymbolName !== undefined) {
                  history.seenSymbols.delete(entry.requestedSymbolName);
                }
              }
            }
            continue;
          }
          if (block.workspaceDedupStub === true) continue;
          const lineTruncated = hasHeaderFlag(block.meta, "line_truncated");
          const symbolTruncated = hasHeaderFlag(block.meta, "symbol_truncated");
          if (candidates.length === 1) {
            const fileKey = candidates[0]!;
            if (lineTruncated) {
              const history =
                this.recordKnownTotalLines(run, fileKey, block.totalLines) ??
                run.files.get(fileKey);
              if (history !== undefined) {
                this.invalidateIncompleteCoverage(history, block.startLine, block.endLine);
              }
            } else {
              this.recordIntervalByKey(
                run,
                fileKey,
                block.startLine,
                block.endLine,
                block.totalLines,
              );
              if (symbolTruncated && block.startLine >= 1 && block.endLine >= block.startLine) {
                const history = run.files.get(fileKey);
                if (history !== undefined) {
                  this.evictOverlappingSymbols(history, block.startLine, block.endLine);
                }
              }
            }
          } else {
            for (const fileKey of candidates) {
              const history = run.files.get(fileKey);
              if (history === undefined) continue;
              this.invalidateConflictingEof(history, block.totalLines);
              if (lineTruncated) {
                this.invalidateIncompleteCoverage(history, block.startLine, block.endLine);
              } else if (
                symbolTruncated &&
                block.startLine >= 1 &&
                block.endLine >= block.startLine
              ) {
                this.evictOverlappingSymbols(history, block.startLine, block.endLine);
              }
              const { entries: plausibleEntries } = resolvePlausibleForwardedEntries(
                plan.effectiveRoot,
                block,
                fileKey,
                forwardedEntries,
              );
              if (plausibleEntries.some((entry) => entry.forced === true)) {
                history.seenSymbols.clear();
              }
            }
          }
          for (const fileKey of candidates) {
            const history = run.files.get(fileKey);
            if (history === undefined) continue;
            if (
              strippedKey !== undefined &&
              strippedKey === fileKey &&
              forwardedEntries.some(
                (entry) => entry.fileKey === fileKey && entry.requestedSymbol === true,
              )
            ) {
              this.invalidateHeaderSymbolState(history, block, lineTruncated || symbolTruncated);
            }
            const { entries: plausibleEntries } = resolvePlausibleForwardedEntries(
              plan.effectiveRoot,
              block,
              fileKey,
              forwardedEntries,
            );
            for (const entry of plausibleEntries) {
              if (entry.fileKey === fileKey && entry.requestedSymbolName !== undefined) {
                this.evictMismatchedRequestedSymbol(
                  history,
                  entry.requestedSymbolName,
                  block,
                  lineTruncated || symbolTruncated,
                );
              }
            }
          }
        }
        if (plan.readEntries !== undefined && plan.dedupedSliceCount > 0) {
          const prefixParts: Array<string> = [];
          for (const entry of plan.readEntries) {
            if (entry.kind === "stub") {
              prefixParts.push(entry.text);
            } else if (entry.omittedNote !== undefined) {
              prefixParts.push(entry.omittedNote);
            }
          }
          if (prefixParts.length > 0) {
            output = `${prefixParts.join("\n\n")}\n\n${rawOutput}`;
          }
        }
      }
    }

    const budgetWarningAppended = plan.budgetWarning !== undefined;
    if (plan.budgetWarning !== undefined) {
      output = output.length > 0 ? `${output}\n\n${plan.budgetWarning}` : plan.budgetWarning;
    }

    return {
      output,
      telemetry: {
        callCount: plan.callCount,
        budgetWarningAppended,
        budgetBlocked: false,
        dedupedSliceCount: plan.dedupedSliceCount,
      },
    };
  }
}
