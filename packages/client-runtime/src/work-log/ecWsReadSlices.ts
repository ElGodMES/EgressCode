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

function formatDisplayPath(rawPath: string, cwd: string | null): string {
  const relative = workspaceRelativeFilePath(rawPath, cwd);
  if (relative !== null) {
    const cleaned = relative.replace(/^\/+/, "");
    return cleaned.length > 0 ? cleaned : ".";
  }
  return rawPath.replaceAll("\\", "/");
}

const OMITTED_READ_HEADER_RE =
  /^(.+?)(?: \[[^\s\]]+ ([^\s\]]+) L\d+-L\d+\])? \[omitted: batch output cap reached; re-read with start_line=(\d+)\] \([^)]*\)$/;
const PAST_EOF_READ_HEADER_RE =
  /^(.+?)(?: \[[^\s\]]+ ([^\s\]]+) L\d+-L\d+\])? \[past_eof\] \([^)]*\)$/;
const RANGE_READ_HEADER_RE =
  /^(.+?)(?: \[[^\s\]]+ ([^\s\]]+) L\d+-L\d+\])? L(\d+)-(\d+)\/(\d+) \(([^)]*)\)$/;
const NEXT_START_LINE_META_RE = /\bnext_start_line=(\d+)\b/;
const DEDUP_STUB_HEADER_RE =
  /^(.+?): already read earlier in this run at L(\d+)-L(\d+); pass force: true to re-read$/;

function formatChipSuffix(slice: {
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly symbol?: string | undefined;
}): string {
  if (slice.symbol !== undefined) return `#${slice.symbol}`;
  if (
    slice.startLine !== undefined &&
    slice.endLine !== undefined &&
    slice.endLine >= slice.startLine
  ) {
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
  const { index, rawPath, cwd, startLine, maxLines, symbol, contextLines } = input;
  const endLine =
    input.endLine !== undefined && (startLine === undefined || input.endLine >= startLine)
      ? input.endLine
      : undefined;
  const displayPath = formatDisplayPath(rawPath, cwd);
  const chipSuffix = formatChipSuffix({ startLine, endLine, maxLines, symbol });
  const chipLabel = `${displayPath}${chipSuffix}`;
  const key = JSON.stringify([
    index,
    cwd,
    rawPath,
    startLine ?? null,
    endLine ?? null,
    maxLines ?? null,
    symbol ?? null,
    contextLines ?? null,
  ]);

  return {
    key,
    rawPath,
    displayPath,
    chipLabel,
    chipSuffix,
    cwd,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(maxLines !== undefined ? { maxLines } : {}),
    ...(symbol !== undefined ? { symbol } : {}),
    ...(contextLines !== undefined ? { contextLines } : {}),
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

function extractOutputText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (!isPlainRecord(value) || isSummarizedValue(value)) return undefined;
  for (const candidate of [value.text, value.output, value.result]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate;
    }
  }
  if (Array.isArray(value.content)) {
    const parts: string[] = [];
    for (const item of value.content) {
      if (isPlainRecord(item) && typeof item.text === "string" && item.text.trim().length > 0) {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) return parts.join("\n\n");
  }
  return undefined;
}

function parseReadOutputHeader(
  rawHeaderLine: string,
  index: number,
  fallbackWorkspaceRoot: string | undefined,
): ParsedEcWsReadSlice | null {
  const headerLine = rawHeaderLine.endsWith("\r") ? rawHeaderLine.slice(0, -1) : rawHeaderLine;
  if (headerLine.trim().length === 0) return null;
  const cwd = fallbackWorkspaceRoot ?? null;

  const omittedMatch = OMITTED_READ_HEADER_RE.exec(headerLine);
  if (omittedMatch !== null) {
    const rawPath = readTrimmedString(omittedMatch[1]);
    if (!rawPath) return null;
    const symbol = readTrimmedString(omittedMatch[2]);
    const startLine = readPositiveInt(Number(omittedMatch[3]));
    return buildParsedSlice({ index, rawPath, cwd, startLine, symbol });
  }

  const pastEofMatch = PAST_EOF_READ_HEADER_RE.exec(headerLine);
  if (pastEofMatch !== null) {
    const rawPath = readTrimmedString(pastEofMatch[1]);
    if (!rawPath) return null;
    const symbol = readTrimmedString(pastEofMatch[2]);
    return buildParsedSlice({ index, rawPath, cwd, symbol });
  }

  const rangeMatch = RANGE_READ_HEADER_RE.exec(headerLine);
  if (rangeMatch !== null) {
    const rawPath = readTrimmedString(rangeMatch[1]);
    if (!rawPath) return null;
    const symbol = readTrimmedString(rangeMatch[2]);
    const parsedStart = Number(rangeMatch[3]);
    const parsedEnd = Number(rangeMatch[4]);
    const totalLines = Number(rangeMatch[5]);
    const meta = rangeMatch[6] ?? "";
    if (totalLines === 0) {
      return buildParsedSlice({ index, rawPath, cwd, symbol });
    }
    if (parsedEnd >= parsedStart && parsedEnd > 0) {
      return buildParsedSlice({
        index,
        rawPath,
        cwd,
        startLine: readPositiveInt(parsedStart),
        endLine: readPositiveInt(parsedEnd),
        symbol,
      });
    }
    const nextStartMatch = NEXT_START_LINE_META_RE.exec(meta);
    const resumeLine =
      nextStartMatch !== null
        ? readPositiveInt(Number(nextStartMatch[1]))
        : parsedStart <= totalLines
          ? readPositiveInt(parsedStart)
          : undefined;
    return buildParsedSlice({ index, rawPath, cwd, startLine: resumeLine, symbol });
  }

  const dedupMatch = DEDUP_STUB_HEADER_RE.exec(headerLine);
  if (dedupMatch !== null) {
    const rawPath = readTrimmedString(dedupMatch[1]);
    if (!rawPath) return null;
    const startLine = readPositiveInt(Number(dedupMatch[2]));
    const endLine = readPositiveInt(Number(dedupMatch[3]));
    return buildParsedSlice({ index, rawPath, cwd, startLine, endLine });
  }

  return null;
}

function parseSlicesFromOutputText(
  outputText: string,
  options?: ParseEcWsReadSlicesOptions,
): ReadonlyArray<ParsedEcWsReadSlice> | null {
  const fallbackWorkspaceRoot = readTrimmedString(options?.workspaceRoot);
  const slices: Array<ParsedEcWsReadSlice> = [];
  for (const block of outputText.split(/\r?\n\r?\n/)) {
    const newlineIndex = block.indexOf("\n");
    const firstLine = newlineIndex >= 0 ? block.slice(0, newlineIndex) : block;
    const parsed = parseReadOutputHeader(firstLine, slices.length, fallbackWorkspaceRoot);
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

  const title = input.title ?? input.label;
  const wrapper =
    unwrapMcpWrapperToolCall({ toolName: input.toolName, title, args: parsedArgs }) ??
    unwrapMcpWrapperToolDetail({ toolName: input.toolName, title, detail: input.detail });
  if (wrapper) {
    if (
      !isEcMcpServerName(wrapper.serverName) ||
      resolveEcMcpToolId(wrapper.toolName) !== EC_WS_READ_TOOL_ID
    ) {
      return null;
    }
    if (isSummarizedValue(wrapper.argumentsRecord)) return null;
    const fromArgs = parseSlicesFromArgsRecord(wrapper.argumentsRecord, options);
    if (fromArgs !== null) return fromArgs;
    const outputText = extractOutputText(input.output);
    return outputText !== undefined ? parseSlicesFromOutputText(outputText, options) : null;
  }

  if (!isEcWsReadToolIdentity(input)) return null;
  const argsRecord =
    parsedArgs ?? (typeof input.detail === "string" ? parseJsonRecord(input.detail) : undefined);
  if (argsRecord) {
    return parseSlicesFromArgsRecord(argsRecord, options);
  }
  const outputText =
    extractOutputText(input.output) ??
    (typeof input.detail === "string" && input.detail.trim().length > 0 ? input.detail : undefined);
  return outputText !== undefined ? parseSlicesFromOutputText(outputText, options) : null;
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
  const output = item?.type === "dynamic_tool" ? item.output : (data?.output ?? data?.result);
  const wrapper = workEntryMcpWrapper(entry);
  if (wrapper) {
    if (
      !isEcMcpServerName(wrapper.serverName) ||
      resolveEcMcpToolId(wrapper.toolName) !== EC_WS_READ_TOOL_ID
    ) {
      return null;
    }
    if (isSummarizedValue(wrapper.argumentsRecord)) return null;
    const fromArgs = parseSlicesFromArgsRecord(wrapper.argumentsRecord, options);
    if (fromArgs !== null) return fromArgs;
    const outputText = extractOutputText(output);
    return outputText !== undefined ? parseSlicesFromOutputText(outputText, options) : null;
  }

  const toolName =
    item?.type === "dynamic_tool"
      ? item.toolName
      : typeof data?.server === "string" && typeof data.tool === "string"
        ? `${data.server}.${data.tool}`
        : typeof data?.toolName === "string"
          ? data.toolName
          : undefined;
  const title = item?.title ?? entry.toolTitle;
  const args = workEntryToolInput(entry);

  return parseEcWsReadSlicesFromToolCall(
    {
      toolName,
      title,
      label: entry.label,
      args,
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
