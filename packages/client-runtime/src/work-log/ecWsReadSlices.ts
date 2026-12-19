import { PROJECT_READ_FILE_SLICE_MAX_LINES } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import {
  isEcMcpServerName,
  normalizeEcMcpToolLabel,
  parseMcpQualifiedToolName,
  resolveEcMcpToolId,
  unwrapMcpWrapperToolCall,
  unwrapMcpWrapperToolDetail,
} from "@egresscode/shared/ecMcpToolPresentation";
import { workspaceRelativeFilePath } from "@egresscode/shared/path";
import { formatInternalSpillOutputLabel } from "@egresscode/shared/toolActivity";
import {
  workEntryMcpWrapper,
  workEntryToolInput,
  type WorkLogPresentationEntry,
} from "./presentation.ts";

const EC_WS_READ_TOOL_ID = "ec_ws_read";
const MAX_CONTEXT_LINES = 50;
const GENERIC_TOOL_NAME_PATTERN = /^(?:tool|running tool|tool call|terminal)$/i;

export interface ParsedEcWsReadSlice {
  readonly key: string;
  readonly rawPath: string;
  readonly displayPath: string;
  readonly chipLabel: string;
  readonly chipSuffix: string;
  readonly cwd: string | null;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly symbol?: string | undefined;
  readonly contextLines?: number | undefined;
}

export interface ParseEcWsReadSlicesOptions {
  readonly workspaceRoot?: string | null | undefined;
}

export interface EcWsReadResultBlock {
  readonly slice: ParsedEcWsReadSlice;
  readonly kind: "source" | "empty" | "dedup" | "omitted" | "past-eof" | "raw";
  readonly lines: ReadonlyArray<{ readonly number: number; readonly text: string }>;
  readonly note: string | null;
  readonly rawText: string;
  readonly symbolAnnotation?: string | undefined;
  readonly totalLines?: number;
  readonly language?: string;
  readonly bytes?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  if (!value.trimStart().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function asArgsRecord(value: unknown): Record<string, unknown> | undefined {
  if (isPlainRecord(value)) return value;
  if (typeof value === "string") return parseJsonRecord(value);
  return undefined;
}

export function normalizeEcWsReadToolArgs(value: unknown): unknown {
  return asArgsRecord(value) ?? value;
}

function isSummarizedValue(value: unknown): boolean {
  return isPlainRecord(value) && value.truncated === true && typeof value.summary === "string";
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function isEcWsReadToolIdentity(input: {
  readonly toolName?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly label?: string | null | undefined;
}): boolean {
  const toolName = readTrimmedString(input.toolName);
  if (toolName) {
    if (resolveEcMcpToolId(toolName) === EC_WS_READ_TOOL_ID) return true;
    const isGeneric = GENERIC_TOOL_NAME_PATTERN.test(toolName);
    if (
      !isGeneric &&
      (toolName.includes(".") ||
        parseMcpQualifiedToolName(normalizeEcMcpToolLabel(toolName)) !== null ||
        resolveEcMcpToolId(toolName) !== null)
    ) {
      return false;
    }
    for (const fallback of [input.title, input.label]) {
      const candidate = readTrimmedString(fallback);
      if (!candidate) continue;
      if (isGeneric && resolveEcMcpToolId(candidate) === EC_WS_READ_TOOL_ID) return true;
      if (
        parseMcpQualifiedToolName(normalizeEcMcpToolLabel(candidate))?.isEcServer &&
        resolveEcMcpToolId(candidate) === EC_WS_READ_TOOL_ID
      ) {
        return true;
      }
    }
    return false;
  }
  for (const fallback of [input.title, input.label]) {
    const candidate = readTrimmedString(fallback);
    if (candidate && resolveEcMcpToolId(candidate) === EC_WS_READ_TOOL_ID) return true;
  }
  return false;
}

export function isEcWsReadToolCall(input: {
  readonly toolName?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly label?: string | null | undefined;
  readonly args?: unknown;
}): boolean {
  const wrapper = unwrapMcpWrapperToolCall({
    ...input,
    args: normalizeEcWsReadToolArgs(input.args),
  });
  return wrapper ? isEcWsReadWrapper(wrapper) : isEcWsReadToolIdentity(input);
}

function isEcWsReadWrapper(wrapper: { serverName: string; toolName: string }): boolean {
  return (
    isEcMcpServerName(wrapper.serverName) &&
    resolveEcMcpToolId(wrapper.toolName) === EC_WS_READ_TOOL_ID
  );
}

function workEntryToolIdentity(
  entry: Pick<WorkLogPresentationEntry, "toolData" | "structuredPayload" | "toolTitle" | "label">,
) {
  const item = entry.structuredPayload;
  const data = isPlainRecord(entry.toolData) ? entry.toolData : undefined;
  const toolName =
    item?.type === "dynamic_tool"
      ? item.toolName
      : typeof data?.server === "string" && typeof data.tool === "string"
        ? `${data.server}.${data.tool}`
        : typeof data?.toolName === "string"
          ? data.toolName
          : undefined;
  return { toolName, title: item?.title ?? entry.toolTitle, label: entry.label };
}

export function isEcWsReadWorkEntry(entry: WorkLogPresentationEntry): boolean {
  const wrapper = workEntryMcpWrapper(entry);
  return wrapper
    ? isEcWsReadWrapper(wrapper)
    : isEcWsReadToolCall({ ...workEntryToolIdentity(entry), args: workEntryToolInput(entry) });
}

export function getEcWsReadRunEnd<T>(
  items: readonly T[],
  start: number,
  entryOf: (item: T) => WorkLogPresentationEntry | null,
  sameSection: (first: T, next: T) => boolean,
): number {
  if (start < 0 || start >= items.length) return start;
  const first = items[start]!;
  const firstEntry = entryOf(first);
  if (firstEntry === null || !isEcWsReadWorkEntry(firstEntry)) return start;

  let end = start + 1;
  for (; end < items.length; end++) {
    const next = items[end]!;
    if (!sameSection(first, next)) break;
    const entry = entryOf(next);
    if (entry === null || !isEcWsReadWorkEntry(entry)) break;
  }
  return end;
}

function formatDisplayPath(rawPath: string, cwd: string | null): string {
  const spill = formatInternalSpillOutputLabel(rawPath, cwd);
  if (spill !== null) return spill;
  const relative = workspaceRelativeFilePath(rawPath, cwd);
  if (relative !== null) {
    const cleaned = relative.replace(/^\/+/, "");
    return cleaned.length > 0 ? cleaned : ".";
  }
  return rawPath.replaceAll("\\", "/");
}

function formatChipSuffix(slice: {
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly symbol?: string | undefined;
}): string {
  if (slice.symbol !== undefined) return `#${slice.symbol}`;
  if (slice.startLine !== undefined && slice.endLine !== undefined) {
    if (slice.endLine < slice.startLine) return `:${slice.startLine}`;
    return `:${slice.startLine}-${slice.endLine}`;
  }
  if (slice.startLine !== undefined && slice.maxLines !== undefined) {
    return `:${slice.startLine}-${slice.startLine + slice.maxLines - 1}`;
  }
  if (slice.startLine !== undefined) return `:${slice.startLine}`;
  if (slice.maxLines !== undefined) return `:1-${slice.maxLines}`;
  if (slice.endLine !== undefined) return `:1-${slice.endLine}`;
  return "";
}

function buildParsedSlice(input: {
  readonly index: number;
  readonly rawPath: string;
  readonly cwd: string | null;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly symbol?: string | undefined;
  readonly contextLines?: number | undefined;
}): ParsedEcWsReadSlice {
  const normalizedEndLine =
    input.endLine !== undefined &&
    (input.startLine === undefined || input.endLine >= input.startLine)
      ? input.endLine
      : undefined;
  const displayPath = formatDisplayPath(input.rawPath, input.cwd);
  const chipSuffix = formatChipSuffix({
    startLine: input.startLine,
    endLine: normalizedEndLine,
    maxLines: input.maxLines,
    symbol: input.symbol,
  });
  const chipLabel = `${displayPath}${chipSuffix}`;
  const key = JSON.stringify([
    input.index,
    input.cwd,
    input.rawPath,
    input.startLine ?? null,
    normalizedEndLine ?? null,
    input.maxLines ?? null,
    input.symbol ?? null,
    input.contextLines ?? null,
  ]);

  return {
    key,
    rawPath: input.rawPath,
    displayPath,
    chipLabel,
    chipSuffix,
    cwd: input.cwd,
    ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
    ...(normalizedEndLine !== undefined ? { endLine: normalizedEndLine } : {}),
    ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
    ...(input.symbol !== undefined ? { symbol: input.symbol } : {}),
    ...(input.contextLines !== undefined ? { contextLines: input.contextLines } : {}),
  };
}

function parseSliceRecord(
  record: Record<string, unknown>,
  index: number,
  topLevelRoot: string | undefined,
  fallbackWorkspaceRoot: string | undefined,
): ParsedEcWsReadSlice | null {
  if (isSummarizedValue(record)) return null;
  const rawPath = readTrimmedString(record.path ?? record.Path);
  if (!rawPath) return null;

  const cwd =
    readTrimmedString(record.root ?? record.Root) ?? topLevelRoot ?? fallbackWorkspaceRoot ?? null;
  const startLine = readPositiveInt(record.start_line ?? record.startLine ?? record.StartLine);
  const endLine = readPositiveInt(record.end_line ?? record.endLine ?? record.EndLine);
  const parsedMaxLines = readPositiveInt(record.max_lines ?? record.maxLines ?? record.MaxLines);
  const maxLines =
    parsedMaxLines !== undefined
      ? Math.min(parsedMaxLines, PROJECT_READ_FILE_SLICE_MAX_LINES)
      : undefined;
  const symbol = readTrimmedString(record.symbol ?? record.Symbol);
  const parsedContextLines = readNonNegativeInt(
    record.context_lines ?? record.contextLines ?? record.ContextLines,
  );
  const contextLines =
    parsedContextLines !== undefined ? Math.min(parsedContextLines, MAX_CONTEXT_LINES) : undefined;

  return buildParsedSlice({
    index,
    rawPath,
    cwd,
    startLine,
    endLine,
    maxLines,
    symbol,
    contextLines,
  });
}

const DEFERRED_OMITTED_HEADER_PATTERN =
  /^(.+?)(?: \[(\S+) (.+?) L\d+-L\d+\])? \[omitted: batch output cap reached; re-read with start_line=(\d+)\](?: \(.*\))?$/;
const STANDARD_READ_HEADER_PATTERN =
  /^(.+?)(?: (\[\S+ (.+?) L\d+-L\d+\]))? L(\d+)-(\d+)\/(\d+) \((.*)\)$/;
const PAST_EOF_HEADER_PATTERN =
  /^(.+?)(?: \[(\S+) (.+?) L\d+-L\d+\])? \[past_eof(?::[^\]]*)?\](?: \(.*\))?$/;
const DEDUP_COLON_STUB_PATTERN =
  /^(.+?): already read earlier in this (?:run|conversation) at L(\d+)-L?(\d+)\b.*$/;
const DEDUP_BRACKET_STUB_PATTERN =
  /^(.+?) L(\d+)-L?(\d+) \[already read earlier in this (?:run|conversation)[^\]]*\]$/;

function extractTextFromOutput(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (!isPlainRecord(value)) return undefined;
  for (const key of ["text", "result", "output", "content"] as const) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate;
    }
  }
  if (Array.isArray(value.content)) {
    const parts: string[] = [];
    for (const part of value.content) {
      if (isPlainRecord(part) && typeof part.text === "string" && part.text.trim().length > 0) {
        parts.push(part.text);
      }
    }
    if (parts.length > 0) return parts.join("\n\n");
  }
  return undefined;
}

function parseOutputHeaderLine(
  headerLine: string,
  index: number,
  cwd: string | null,
): ParsedEcWsReadSlice | null {
  const line = headerLine.trim();
  if (line.length === 0 || /^\d+\| /.test(line)) return null;

  const omittedMatch = DEFERRED_OMITTED_HEADER_PATTERN.exec(line);
  if (omittedMatch !== null) {
    const rawPath = readTrimmedString(omittedMatch[1]);
    if (!rawPath) return null;
    const symbol = readTrimmedString(omittedMatch[3]);
    const startLine = readPositiveInt(Number(omittedMatch[4]));
    return buildParsedSlice({ index, rawPath, cwd, startLine, symbol });
  }

  const standardMatch = STANDARD_READ_HEADER_PATTERN.exec(line);
  if (standardMatch !== null) {
    const rawPath = readTrimmedString(standardMatch[1]);
    if (!rawPath) return null;
    const symbol = readTrimmedString(standardMatch[3]);
    const start = Number(standardMatch[4]);
    const end = Number(standardMatch[5]);
    const total = Number(standardMatch[6]);
    if (total === 0) {
      return buildParsedSlice({ index, rawPath, cwd, symbol });
    }
    if (Number.isSafeInteger(start) && start >= 1 && Number.isSafeInteger(end) && end >= start) {
      return buildParsedSlice({ index, rawPath, cwd, startLine: start, endLine: end, symbol });
    }
    if (Number.isSafeInteger(start) && start >= 1 && start <= total) {
      return buildParsedSlice({ index, rawPath, cwd, startLine: start, symbol });
    }
    return buildParsedSlice({ index, rawPath, cwd, symbol });
  }

  const pastEofMatch = PAST_EOF_HEADER_PATTERN.exec(line);
  if (pastEofMatch !== null) {
    const rawPath = readTrimmedString(pastEofMatch[1]);
    if (!rawPath) return null;
    const symbol = readTrimmedString(pastEofMatch[3]);
    return buildParsedSlice({ index, rawPath, cwd, symbol });
  }

  const dedupMatch = DEDUP_COLON_STUB_PATTERN.exec(line) ?? DEDUP_BRACKET_STUB_PATTERN.exec(line);
  if (dedupMatch !== null) {
    const rawPath = readTrimmedString(dedupMatch[1]);
    if (!rawPath) return null;
    // Symbol stubs do not delimit the file from the symbol unambiguously.
    if (rawPath.includes(" symbol ") && DEDUP_BRACKET_STUB_PATTERN.test(line)) return null;
    const startLine = readPositiveInt(Number(dedupMatch[2]));
    const endLine = readPositiveInt(Number(dedupMatch[3]));
    return buildParsedSlice({ index, rawPath, cwd, startLine, endLine });
  }

  return null;
}

const READ_RESULT_METADATA_PATTERN =
  /^(?<language>[^,\s]+), (?<bytes>\d+)B(?:, (?<flags>(?:truncated|symbol_truncated|batch_line_cap|line_truncated|next_start_line=[1-9]\d*)(?:, (?:truncated|symbol_truncated|batch_line_cap|line_truncated|next_start_line=[1-9]\d*))*))?$/;
const NUMBERED_READ_LINE_PATTERN = /^([1-9]\d*)\| (.*)$/s;
const COMPLETE_DEDUP_PATTERN =
  /^.+: (already read earlier in this (?:run|conversation) at L\d+-L?\d+; pass force: true to re-read(?: \[stall_warning: [^\]]+\])?)$/;
const PARTIAL_DEDUP_PATTERN =
  /^\[.+ L\d+-L?\d+(?:, L\d+-L?\d+)* already read earlier in this run\]$/;
const READ_RESULT_MAX_LENGTH = 128 * 1024;

function extractReadResultText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const output = Array.isArray(value) ? { content: value } : value;
  if (!isPlainRecord(output) || output.isError === true || output.truncated === true) {
    return undefined;
  }

  if (!Array.isArray(output.content)) return extractTextFromOutput(output);

  const parts: string[] = [];
  let length = 0;
  for (const part of output.content) {
    if (!isPlainRecord(part) || part.type !== "text" || typeof part.text !== "string") {
      return undefined;
    }
    length += part.text.length + (parts.length === 0 ? 0 : 2);
    if (length > READ_RESULT_MAX_LENGTH) return undefined;
    parts.push(part.text);
  }
  return parts.join("\n\n");
}

function parseReadResultBlock(
  rawText: string,
  index: number,
  cwd: string | null,
): EcWsReadResultBlock | null {
  const rows = rawText.split(/\r?\n/);
  const omission = PARTIAL_DEDUP_PATTERN.test(rows[0] ?? "") ? rows.shift() : undefined;
  const header = rows.shift() ?? "";
  const slice = parseOutputHeaderLine(header, index, cwd);
  if (slice === null) return null;

  const block = { slice, rawText, lines: [] };
  const standard = STANDARD_READ_HEADER_PATTERN.exec(header);
  if (standard !== null) {
    const [, , symbolAnnotation, , startText, endText, totalText, metadata] = standard;
    const start = readPositiveInt(Number(startText));
    const end = readNonNegativeInt(Number(endText));
    const total = readNonNegativeInt(Number(totalText));
    const groups = READ_RESULT_METADATA_PATTERN.exec(metadata ?? "")?.groups;
    const language = groups?.language;
    const bytes = readNonNegativeInt(Number(groups?.bytes));
    if (
      start === undefined ||
      end === undefined ||
      total === undefined ||
      !language ||
      bytes === undefined
    ) {
      return null;
    }

    const recordedMetadata = { symbolAnnotation, totalLines: total, language, bytes };
    const note = [omission, groups?.flags].filter(Boolean).join("\n") || null;
    if (rows.length === 0 && start - 1 === total && end === total) {
      return { ...block, ...recordedMetadata, kind: total === 0 ? "empty" : "past-eof", note };
    }
    if (end < start || end > total || rows.length !== end - start + 1) return null;

    const lines: { number: number; text: string }[] = [];
    for (let offset = 0; offset < rows.length; offset++) {
      const row = NUMBERED_READ_LINE_PATTERN.exec(rows[offset]!);
      if (!row || Number(row[1]) !== start + offset) return null;
      lines.push({ number: start + offset, text: row[2]! });
    }
    return { ...block, ...recordedMetadata, kind: "source", lines, note };
  }

  if (rows.length > 0 || omission !== undefined) return null;
  if (DEFERRED_OMITTED_HEADER_PATTERN.test(header) && slice.startLine !== undefined) {
    return { ...block, kind: "omitted", note: header.slice(header.lastIndexOf("[omitted:")) };
  }
  if (PAST_EOF_HEADER_PATTERN.test(header)) {
    return { ...block, kind: "past-eof", note: header.slice(header.lastIndexOf("[past_eof")) };
  }
  const colonDedup = COMPLETE_DEDUP_PATTERN.exec(header);
  const bracketDedup = DEDUP_BRACKET_STUB_PATTERN.test(header);
  if (
    slice.startLine !== undefined &&
    slice.endLine !== undefined &&
    (colonDedup || bracketDedup)
  ) {
    return {
      ...block,
      kind: "dedup",
      note: colonDedup?.[1] ?? header.slice(header.lastIndexOf("[already read")),
    };
  }
  return null;
}

export function parseEcWsReadResult(
  output: unknown,
  options?: ParseEcWsReadSlicesOptions,
): readonly EcWsReadResultBlock[] | null {
  const text = extractReadResultText(output);
  if (!text || text.length > READ_RESULT_MAX_LENGTH) return null;

  const cwd = readTrimmedString(options?.workspaceRoot) ?? null;
  const blocks: EcWsReadResultBlock[] = [];
  let hasReadBlock = false;
  // Formatter separators cannot occur between numbered source rows.
  for (const rawText of text.split(/\r?\n\r?\n/)) {
    if (!rawText || /^\d+\|(?: |$)/.test(rawText)) return null;
    const block = parseReadResultBlock(rawText, blocks.length, cwd);
    if (block !== null) {
      hasReadBlock = true;
      blocks.push(block);
    } else {
      const slice = buildParsedSlice({ index: blocks.length, rawPath: "", cwd });
      blocks.push({
        slice: { ...slice, displayPath: "", chipLabel: "" },
        kind: "raw",
        rawText,
        lines: [],
        note: null,
      });
    }
  }
  return hasReadBlock ? blocks : null;
}

function parseSlicesFromOutputText(
  text: string,
  options?: ParseEcWsReadSlicesOptions,
): ReadonlyArray<ParsedEcWsReadSlice> | null {
  const cwd = readTrimmedString(options?.workspaceRoot) ?? null;
  const blocks = text.split(/\r?\n\r?\n/);
  const slices: Array<ParsedEcWsReadSlice> = [];
  for (const block of blocks) {
    const firstLine = block.split(/\r?\n/, 1)[0];
    if (firstLine === undefined) continue;
    const parsed = parseOutputHeaderLine(firstLine, slices.length, cwd);
    if (parsed !== null) slices.push(parsed);
  }
  return slices.length > 0 ? slices : null;
}

function parseSlicesFromArgsRecord(
  args: Record<string, unknown>,
  options?: ParseEcWsReadSlicesOptions,
): ReadonlyArray<ParsedEcWsReadSlice> | null {
  if (isSummarizedValue(args)) return null;
  const topLevelRoot = readTrimmedString(args.root ?? args.Root);
  const fallbackWorkspaceRoot = readTrimmedString(options?.workspaceRoot);
  const rawItems = Array.isArray(args.reads) && args.reads.length > 0 ? args.reads : [args];

  const slices: Array<ParsedEcWsReadSlice> = [];
  for (let index = 0; index < rawItems.length; index++) {
    const item = rawItems[index];
    if (!isPlainRecord(item)) continue;
    const parsed = parseSliceRecord(item, index, topLevelRoot, fallbackWorkspaceRoot);
    if (parsed !== null) slices.push(parsed);
  }
  return slices.length > 0 ? slices : null;
}

export function parseEcWsReadSlicesFromToolCall(
  input: {
    readonly toolName?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly label?: string | null | undefined;
    readonly args?: unknown;
    readonly detail?: string | null | undefined;
    readonly output?: unknown;
  },
  options?: ParseEcWsReadSlicesOptions,
): ReadonlyArray<ParsedEcWsReadSlice> | null {
  const parsedArgs = asArgsRecord(input.args);
  if (isSummarizedValue(parsedArgs)) return null;

  const parseFallbackOutput = (
    detailWasJson: boolean,
  ): ReadonlyArray<ParsedEcWsReadSlice> | null => {
    const outputText = extractTextFromOutput(input.output);
    if (outputText !== undefined) {
      const fromOutput = parseSlicesFromOutputText(outputText, options);
      if (fromOutput !== null) return fromOutput;
    }
    if (!detailWasJson && typeof input.detail === "string") {
      return parseSlicesFromOutputText(input.detail, options);
    }
    return null;
  };

  const title = input.title ?? input.label;
  const wrapper =
    unwrapMcpWrapperToolCall({ toolName: input.toolName, title, args: parsedArgs }) ??
    unwrapMcpWrapperToolDetail({ toolName: input.toolName, title, detail: input.detail });
  if (wrapper) {
    if (!isEcWsReadWrapper(wrapper) || isSummarizedValue(wrapper.argumentsRecord)) return null;
    return parseSlicesFromArgsRecord(wrapper.argumentsRecord, options) ?? parseFallbackOutput(true);
  }

  if (!isEcWsReadToolIdentity(input)) return null;
  const detailJson = typeof input.detail === "string" ? parseJsonRecord(input.detail) : undefined;
  const argsRecord = parsedArgs ?? detailJson;
  if (argsRecord) {
    if (isSummarizedValue(argsRecord)) return null;
    const fromArgs = parseSlicesFromArgsRecord(argsRecord, options);
    if (fromArgs !== null) return fromArgs;
  }
  return parseFallbackOutput(detailJson !== undefined);
}

export function parseEcWsReadSlicesFromWorkEntry(
  entry: Pick<
    WorkLogPresentationEntry,
    "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
  >,
  options?: ParseEcWsReadSlicesOptions,
): ReadonlyArray<ParsedEcWsReadSlice> | null {
  const item = entry.structuredPayload;
  const data = isPlainRecord(entry.toolData) ? entry.toolData : undefined;
  const output =
    item?.type === "dynamic_tool"
      ? item.output
      : (data?.output ?? data?.result ?? data?.rawOutput ?? data?.content);

  const wrapper = workEntryMcpWrapper(entry);
  if (wrapper) {
    if (!isEcWsReadWrapper(wrapper) || isSummarizedValue(wrapper.argumentsRecord)) return null;
    const fromArgs = parseSlicesFromArgsRecord(wrapper.argumentsRecord, options);
    if (fromArgs !== null) return fromArgs;
    const outputText = extractTextFromOutput(output);
    return outputText !== undefined ? parseSlicesFromOutputText(outputText, options) : null;
  }

  return parseEcWsReadSlicesFromToolCall(
    {
      ...workEntryToolIdentity(entry),
      args: workEntryToolInput(entry),
      detail: entry.detail,
      output,
    },
    options,
  );
}

type EcWsReadTimestampInput = string | DateTime.DateTime | null | undefined;

export function resolveEcWsReadTimestampMs(timestamps: {
  readonly completedAt?: EcWsReadTimestampInput;
  readonly updatedAt?: EcWsReadTimestampInput;
  readonly startedAt?: EcWsReadTimestampInput;
  readonly createdAt?: EcWsReadTimestampInput;
}): number | undefined {
  for (const candidate of [
    timestamps.completedAt,
    timestamps.updatedAt,
    timestamps.startedAt,
    timestamps.createdAt,
  ]) {
    if (DateTime.isDateTime(candidate)) {
      const epochMillis = DateTime.toEpochMillis(candidate);
      if (Number.isFinite(epochMillis) && epochMillis >= 0) return epochMillis;
      continue;
    }
    const trimmed = readTrimmedString(candidate);
    if (!trimmed) continue;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}
