const DEFAULT_INSPECTOR_WARN_AT_CALL = 18;
const DEFAULT_INSPECTOR_MAX_CALLS = 25;
const DEFAULT_INSPECTOR_MAX_RUNS = 256;

const DEFAULT_READ_MAX_LINES = 200;
const MAX_READ_LINES = 500;
const BUDGET_BLOCKED_TOOLS = new Set(["ec_ws_search", "ec_ws_read"]);
const READ_BLOCK_HEADER_RE = /^(.+?) L(\d+)-(\d+)\/(\d+) \(([^)]+)\)$/;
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
  readonly headerPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly text: string;
}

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

const findCoveringInterval = (
  intervals: ReadonlyArray<ReadLineInterval>,
  line: number,
): ReadLineInterval | undefined =>
  intervals.find((interval) => interval.start <= line && line <= interval.end);

const getPositiveIntField = (
  record: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): { readonly present: boolean; readonly valid: boolean; readonly value?: number | undefined } => {
  for (const key of keys) {
    if (record[key] !== undefined) {
      const value = record[key];
      if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
        return { present: true, valid: true, value };
      }
      return { present: true, valid: false };
    }
  }
  return { present: false, valid: true };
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
    headerPath: string;
    startLine: number;
    endLine: number;
    totalLines: number;
    blockLines: Array<string>;
  }> = [];

  for (const line of lines) {
    if (!READ_LINE_PREFIX_RE.test(line)) {
      const match = READ_BLOCK_HEADER_RE.exec(line);
      if (match !== null) {
        blocks.push({
          headerPath: match[1]!,
          startLine: Number.parseInt(match[2]!, 10),
          endLine: Number.parseInt(match[3]!, 10),
          totalLines: Number.parseInt(match[4]!, 10),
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
      headerPath: block.headerPath,
      startLine: block.startLine,
      endLine: block.endLine,
      totalLines: block.totalLines,
      text: block.blockLines.join("\n"),
    };
  });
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

  private recordIntervalByKey(
    run: InspectorRunState,
    fileKey: string,
    startLine: number,
    endLine: number,
    totalLines?: number,
  ): void {
    const history = this.getOrCreateFileHistory(run, fileKey);
    if (totalLines !== undefined && Number.isInteger(totalLines) && totalLines >= 0) {
      history.knownTotalLines = totalLines;
      if (totalLines === 0) {
        history.emptyFileSeen = true;
      }
    }
    if (startLine >= 1 && endLine >= startLine) {
      history.intervals = mergeInterval(history.intervals, startLine, endLine);
    }
  }

  recordReadOutput(runKey: string, outputText: string, canonicalRoot = ""): void {
    const run = this.getOrCreateRun(runKey);
    const blocks = parseReadBlocks(outputText);
    for (const block of blocks) {
      const { fileKey } = buildCanonicalFileKey(canonicalRoot, block.headerPath);
      this.recordIntervalByKey(run, fileKey, block.startLine, block.endLine, block.totalLines);
    }
  }

  private evaluateReadSlice(
    run: InspectorRunState,
    effectiveRoot: string,
    slice: Record<string, unknown>,
  ):
    | { readonly kind: "stub"; readonly text: string }
    | {
        readonly kind: "forward";
        readonly slice: Record<string, unknown>;
        readonly fileKey: string;
        readonly displayPath: string;
        readonly trimmed: boolean;
        readonly omittedNote?: string | undefined;
        readonly symbolTarget?: PendingSymbolTarget | undefined;
      }
    | undefined {
    const rawPath = slice.path;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      return undefined;
    }

    const startField = getPositiveIntField(slice, ["start_line", "startLine", "StartLine"]);
    const endField = getPositiveIntField(slice, ["end_line", "endLine", "EndLine"]);
    const maxField = getPositiveIntField(slice, ["max_lines", "maxLines", "MaxLines"]);
    if (!startField.valid || !endField.valid || !maxField.valid) {
      return undefined;
    }
    if (maxField.value !== undefined && maxField.value > MAX_READ_LINES) {
      return undefined;
    }

    const { fileKey, displayPath } = buildCanonicalFileKey(effectiveRoot, rawPath);
    const history = run.files.get(fileKey);
    const symbol = getStringSymbol(slice);
    const hasExplicitRange = startField.present || endField.present || maxField.present;

    if (symbol !== undefined && !hasExplicitRange) {
      if (history !== undefined && history.seenSymbols.has(symbol)) {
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
        symbolTarget: { fileKey, symbol },
      };
    }

    if (history === undefined) {
      return {
        kind: "forward",
        slice,
        fileKey,
        displayPath,
        trimmed: false,
      };
    }

    if (history.knownTotalLines === 0 && history.emptyFileSeen && (startField.value ?? 1) === 1) {
      return {
        kind: "stub",
        text: formatEmptyFileStub(displayPath),
      };
    }

    const startLine = startField.value ?? 1;
    const maxLines =
      maxField.value !== undefined
        ? maxField.value
        : endField.value !== undefined
          ? Math.min(Math.max(1, endField.value - startLine + 1), MAX_READ_LINES)
          : DEFAULT_READ_MAX_LINES;
    const nominalEnd = startLine + maxLines - 1;

    if (history.knownTotalLines !== undefined && startLine > history.knownTotalLines) {
      return {
        kind: "forward",
        slice,
        fileKey,
        displayPath,
        trimmed: false,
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
        omittedNote: formatOmittedRangesNote(displayPath, omitted),
      };
    }

    return {
      kind: "forward",
      slice,
      fileKey,
      displayPath,
      trimmed: false,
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

    const hasReads = Array.isArray(argsRecord.reads);
    const hasPath = typeof argsRecord.path === "string" && argsRecord.path.trim().length > 0;

    // Leave invalid empty or mixed forms untouched so schema/handler validation rejects them.
    if ((hasReads && hasPath) || (!hasReads && !hasPath)) {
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
            forwardedCount: 1,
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
    if (rawSlices.length === 0) {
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
      const evaluated = this.evaluateReadSlice(run, effectiveRoot, item);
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
          (entry): entry is Extract<ReadSlicePlanEntry, { readonly kind: "forwarded" }> =>
            entry.kind === "forwarded",
        ) ?? [];

      const alignedByIndex =
        plan.readEntries !== undefined &&
        plan.forwardedCount > 0 &&
        parsedBlocks.length === forwardedEntries.length;

      if (alignedByIndex) {
        for (let index = 0; index < forwardedEntries.length; index += 1) {
          const entry = forwardedEntries[index]!;
          const block = parsedBlocks[index]!;
          this.recordIntervalByKey(
            run,
            entry.fileKey,
            block.startLine,
            block.endLine,
            block.totalLines,
          );
          if (entry.symbolTarget !== undefined) {
            const history = this.getOrCreateFileHistory(run, entry.symbolTarget.fileKey);
            const interval =
              block.startLine >= 1 && block.endLine >= block.startLine
                ? { start: block.startLine, end: block.endLine }
                : undefined;
            history.seenSymbols.set(entry.symbolTarget.symbol, interval);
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
        for (const block of parsedBlocks) {
          const { fileKey } = buildCanonicalFileKey(plan.effectiveRoot, block.headerPath);
          this.recordIntervalByKey(run, fileKey, block.startLine, block.endLine, block.totalLines);
        }
        for (const entry of forwardedEntries) {
          if (entry.symbolTarget !== undefined) {
            const history = this.getOrCreateFileHistory(run, entry.symbolTarget.fileKey);
            history.seenSymbols.set(entry.symbolTarget.symbol, undefined);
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
