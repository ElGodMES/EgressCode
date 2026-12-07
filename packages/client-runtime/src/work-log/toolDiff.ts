import {
  isEcMcpServerName,
  resolveEcMcpToolId,
  unwrapMcpWrapperToolCall,
} from "@egresscode/shared/ecMcpToolPresentation";

import { isJsonToolText, parseJson } from "./jsonText.ts";
import { workEntryMcpWrapper, type WorkLogPresentationEntry } from "./presentation.ts";

export interface ToolIdentity {
  readonly toolName?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly args?: unknown;
}

const GENERIC_NAME = /^(?:tool|running tool|tool call|terminal)$/i;
const DIFF_LABEL = /^(?:diff|diffing|diffed) the workspace$/i;
const REPLACE_LABEL =
  /^(?:edit|editing|edited|stopped editing|declined to edit|failed to edit) workspace files$/i;
const VERIFY_DIFF_LABEL =
  /^(?:verify|verifying|verified|stopped verifying|declined to verify|failed to verify) the diff$/i;

function isNamedTool(name: string | null | undefined): name is string {
  return !!name?.trim() && !GENERIC_NAME.test(name.trim());
}

export function isEcToolCall(input: ToolIdentity, toolId: string, label: RegExp): boolean {
  const wrapper = unwrapMcpWrapperToolCall(input);
  if (wrapper) {
    return isEcMcpServerName(wrapper.serverName) && resolveEcMcpToolId(wrapper.toolName) === toolId;
  }
  const identity = isNamedTool(input.toolName) ? input.toolName.trim() : input.title?.trim();
  return resolveEcMcpToolId(identity) === toolId || label.test(identity ?? "");
}

export function isEcDiffToolCall(input: ToolIdentity): boolean {
  return isEcToolCall(withRecordArgs(input), "ec_diff", DIFF_LABEL);
}

/** Some providers record tool input as JSON text rather than an object. */
function withRecordArgs(input: ToolIdentity): ToolIdentity {
  if (typeof input.args !== "string" || !input.args.trimStart().startsWith("{")) return input;
  const args = parseJson(input.args);
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? { ...input, args }
    : input;
}

export function isEcWsReplaceToolCall(input: ToolIdentity): boolean {
  return isEcToolCall(input, "ec_ws_replace", REPLACE_LABEL);
}

export function isEcVerifyDiffToolCall(input: ToolIdentity): boolean {
  return isEcToolCall(input, "ec_verify_diff", VERIFY_DIFF_LABEL);
}

export type ToolWorkEntry = Pick<
  WorkLogPresentationEntry,
  "label" | "toolTitle" | "toolData" | "structuredPayload" | "detail"
> & { readonly itemType?: WorkLogPresentationEntry["itemType"] };

export function isEcWsReplaceWorkEntry(entry: ToolWorkEntry): boolean {
  if (entry.itemType !== undefined && entry.itemType !== "dynamic_tool") return false;
  return matchesEcWorkEntry(entry, "ec_ws_replace", REPLACE_LABEL);
}

export function isEcDiffWorkEntry(entry: ToolWorkEntry): boolean {
  return matchesEcWorkEntry(entry, "ec_diff", DIFF_LABEL);
}

export function isEcVerifyDiffWorkEntry(entry: ToolWorkEntry): boolean {
  if (entry.itemType !== undefined && entry.itemType !== "dynamic_tool") return false;
  return matchesEcWorkEntry(entry, "ec_verify_diff", VERIFY_DIFF_LABEL);
}

export function isEcLessonReadWorkEntry(entry: ToolWorkEntry): boolean {
  return matchesEcWorkEntry(entry, "ec_lesson_read", /^(?:read|reading) workspace lessons$/i);
}

export function matchesEcWorkEntry(entry: ToolWorkEntry, toolId: string, label: RegExp): boolean {
  const wrapper = workEntryMcpWrapper(entry);
  if (wrapper) {
    return isEcMcpServerName(wrapper.serverName) && resolveEcMcpToolId(wrapper.toolName) === toolId;
  }
  const payload = entry.structuredPayload;
  const data =
    entry.toolData !== null && typeof entry.toolData === "object"
      ? (entry.toolData as Record<string, unknown>)
      : undefined;
  const dataName =
    typeof data?.server === "string" && typeof data.tool === "string"
      ? data.server + "." + data.tool
      : typeof data?.toolName === "string"
        ? data.toolName
        : undefined;
  const payloadName = payload?.type === "dynamic_tool" ? payload.toolName : undefined;
  const toolName = isNamedTool(payloadName) ? payloadName : dataName;
  const title = [payload?.title, entry.toolTitle, entry.label].find(isNamedTool);
  const identity = isNamedTool(toolName) ? toolName.trim() : title?.trim();
  return resolveEcMcpToolId(identity) === toolId || label.test(identity ?? "");
}

export type ToolArgValueKind =
  | "path-list"
  | "json-block"
  | "number"
  | "boolean"
  | "null"
  | "sha"
  | "ref"
  | "path"
  | "text";

type TextArgKind = Exclude<ToolArgValueKind, "path-list" | "boolean">;

export type FormattedToolArgValue =
  | { readonly kind: "path-list"; readonly items: ReadonlyArray<string> }
  | { readonly kind: "boolean"; readonly text: "true" | "false" }
  | { [Kind in TextArgKind]: { readonly kind: Kind; readonly text: string } }[TextArgKind];

const SHA_KEYS = new Set(["baseSha", "baseRef", "sha", "commit", "head", "base"]);
const REF_KEYS = new Set(["baseRef", "baseSha", "ref", "branch", "receiptId", "scope"]);
const PATH_KEYS = new Set([
  "root",
  "path",
  "cwd",
  "filePath",
  "file_path",
  "directory",
  "dir",
  "oldPath",
  "newPath",
]);

function parsePathList(value: string): ReadonlyArray<string> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((item: unknown) => typeof item === "string" && item.length > 0)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function classifyToolArgValue(key: string, value: string): FormattedToolArgValue {
  const start = value.trimStart()[0];
  if (start === "[" && (key === "paths" || key === "files")) {
    const items = parsePathList(value);
    if (items) return { kind: "path-list", items };
  }
  if ((start === "{" || start === "[") && isJsonToolText(value)) {
    return { kind: "json-block", text: value };
  }
  if (/^[0-9a-f]{7,40}$/i.test(value) && (/[a-f]/i.test(value) || SHA_KEYS.has(key))) {
    return { kind: "sha", text: value };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(value) || (key === "cursor" && /^\d+:\d+$/.test(value))) {
    return { kind: "number", text: value };
  }
  if (value === "true" || value === "false") return { kind: "boolean", text: value };
  if (value === "null" || value === '""') return { kind: "null", text: value };
  if (REF_KEYS.has(key)) return { kind: "ref", text: value };
  if (PATH_KEYS.has(key) || /^(?:[A-Za-z]:[\\/]|\\\\|\/[^\s])/.test(value)) {
    return { kind: "path", text: value };
  }
  return { kind: "text", text: value };
}

export interface ToolDiffHeaderFlag {
  readonly key: string | null;
  readonly value: string;
  readonly kind: "number" | "ref" | "warning" | "muted";
}

export type ToolDiffHeader =
  | {
      readonly kind: "ec-diff";
      readonly rangeLabel: string | null;
      readonly emptyLabel: string | null;
      /** A provider kept only the tail, so the range header and earlier rows are gone. */
      readonly earlierOutputTruncated?: true;
      readonly flags: ReadonlyArray<ToolDiffHeaderFlag>;
    }
  | {
      readonly kind: "ec-replace";
      readonly path: string;
      readonly summaryLabel: string;
      readonly rangeLabel: string;
      readonly additions: number;
      readonly deletions: number;
      readonly unchanged: boolean;
    };

export type ToolDiffLine = { readonly id: string } & (
  | { readonly kind: "file-header"; readonly text: string }
  | { readonly kind: "file-meta"; readonly text: string }
  | { readonly kind: "meta-note"; readonly text: string }
  | { readonly kind: "hunk-header"; readonly range: string; readonly context: string }
  | ({ readonly content: string } & (
      | { readonly kind: "addition"; readonly marker: "+" }
      | { readonly kind: "deletion"; readonly marker: "-" }
      | { readonly kind: "context"; readonly marker: " " }
    ))
  | {
      readonly kind: "stat-file";
      readonly path: string;
      readonly count?: number;
      readonly plusPart?: string;
      readonly minusPart?: string;
      readonly detail?: string;
    }
  | {
      readonly kind: "stat-summary";
      readonly filesText: string;
      readonly insertionsText?: string;
      readonly deletionsText?: string;
    }
);

export interface ParsedToolDiff {
  readonly header: ToolDiffHeader | null;
  readonly lines: ReadonlyArray<ToolDiffLine>;
}

type WithoutId<Line> = Line extends { readonly id: string } ? Omit<Line, "id"> : never;
type DiffRow = WithoutId<ToolDiffLine>;

const EC_DIFF_HEADER = /^(?:diff (L\d+-\d+\/\d+)|(0(?:\/\d+)? diff lines)) \((.+)\)$/;
const EC_REPLACE_HEADER =
  /^OK (.+) \((\d+ replacements?), (L\d+-\d+), \+(\d+) -(\d+)(, unchanged)?\)$/;
const WARNING_FLAGS = new Set(["truncated", "output_truncated", "line_truncated", "invalid_utf8"]);

export function parseHeaderFlag(flag: string): ToolDiffHeaderFlag {
  const equals = flag.indexOf("=");
  const key = equals === -1 ? null : flag.slice(0, equals).trim();
  const value = equals === -1 ? flag : flag.slice(equals + 1).trim();
  const kind =
    key === "offset" || key === "next_cursor"
      ? "number"
      : key === "base" || key === "receipt"
        ? "ref"
        : key === null && WARNING_FLAGS.has(value)
          ? "warning"
          : "muted";
  return { key, value, kind };
}

function parseHeader(line: string): ToolDiffHeader | null {
  const diff = EC_DIFF_HEADER.exec(line);
  if (diff?.[3] !== undefined) {
    return {
      kind: "ec-diff",
      rangeLabel: diff[1] ?? null,
      emptyLabel: diff[2] ?? null,
      flags: diff[3].split(",").map((flag) => parseHeaderFlag(flag.trim())),
    };
  }
  const replace = EC_REPLACE_HEADER.exec(line);
  if (!replace) return null;
  const [, path = "", summaryLabel = "", rangeLabel = "", additions, deletions, unchanged] =
    replace;
  return {
    kind: "ec-replace",
    path,
    summaryLabel,
    rangeLabel,
    additions: Number(additions),
    deletions: Number(deletions),
    unchanged: unchanged !== undefined,
  };
}

const GIT_FILE_HEADER = "diff --git ";
const GIT_FILE_META =
  /^(?:index|new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|Binary files|---|\+\+\+) /;
const HUNK_HEADER = /^((@@@?) -\d+(?:,\d+)?(?: -\d+(?:,\d+)?)* \+\d+(?:,\d+)? \2)(?:[ \t](.*))?$/;
const META_NOTE =
  /^(?:\\ No newline at end of file|\[truncated\]|\[\.\.\. delegated receipt patch truncated \.\.\.\]| {2}\.\.\. \(\d+ lines omitted\))$/;
const STAT_SUMMARY =
  /^(\d+ files? changed)(?:, (\d+ insertions?\(\+\)))?(?:, (\d+ deletions?\(-\)))?$/;
// Antigravity keeps only the tail of long tool text, behind this line and a blank line.
const EARLIER_OUTPUT_TRUNCATED = "[Earlier output truncated]";
// A cut text block's tail: the closing quote of its text, then only closers and `isError: false`.
const TEXT_BLOCK_END = /"(?:\s*[}\]]|\s*,\s*"(?:isError|is_error)"\s*:\s*false)+\s*$/;
const MAX_TEXT_BLOCK_DECODES = 3;
// git --stat file rows, for a cut page that kept neither its summary nor its arguments.
const STAT_FILE_ROW = /^ \S(?:.*\S)? +\| +(?:\d+(?: \+*-*)?|Bin(?: \d+ -> \d+ bytes)?)$/;
const CHANGED_ROW = /^[+-]/;
const PATCH_ROW = /^[ +\-\\]/;

function hasUnifiedDiffStructure(rows: ReadonlyArray<string>): boolean {
  const first = rows[0];
  if (first?.startsWith(GIT_FILE_HEADER)) {
    return rows.some((row) => /^(?:@@@?|---|\+\+\+|Binary files) /.test(row));
  }
  return (
    first?.startsWith("--- ") === true &&
    rows[1]?.startsWith("+++ ") === true &&
    rows.some((row) => HUNK_HEADER.test(row.replace(/\r$/, "")))
  );
}

function parseStatRow(text: string): DiffRow {
  const summary = STAT_SUMMARY.exec(text.trim());
  if (summary?.[1] !== undefined) {
    const [, filesText, insertionsText, deletionsText] = summary;
    return {
      kind: "stat-summary",
      filesText,
      ...(insertionsText === undefined ? {} : { insertionsText }),
      ...(deletionsText === undefined ? {} : { deletionsText }),
    };
  }
  const separator = text.lastIndexOf("|");
  const path = text.slice(0, separator).trim();
  if (separator === -1 || !path) return { kind: "meta-note", text };
  const detail = text.slice(separator + 1).trim();
  const graph = /^(\d+)(?:\s+(\+*)(-*))?$/.exec(detail);
  const short = /^(?:(\+\d+)(?:\s+(-\d+))?|(-\d+))$/.exec(detail);
  if (!graph && !short) return { kind: "stat-file", path, detail };
  const plusPart = graph?.[2] ?? short?.[1];
  const minusPart = graph?.[3] ?? short?.[2] ?? short?.[3];
  return {
    kind: "stat-file",
    path,
    ...(graph ? { count: Number(graph[1]) } : {}),
    ...(plusPart ? { plusPart } : {}),
    ...(minusPart ? { minusPart } : {}),
  };
}

function parseCodeRow(text: string, prefixLength: 1 | 2): DiffRow {
  const content = text.slice(prefixLength);
  if (text.startsWith("+")) return { kind: "addition", marker: "+", content };
  if (text.startsWith("-")) return { kind: "deletion", marker: "-", content };
  return { kind: "context", marker: " ", content };
}

function ecDiffStatOnlyArg(input: ToolIdentity): boolean | undefined {
  const options = withRecordArgs(input);
  const wrapper = unwrapMcpWrapperToolCall(options);
  const args =
    wrapper?.argumentsRecord ??
    (typeof options.args === "object" && options.args !== null && !Array.isArray(options.args)
      ? (options.args as Record<string, unknown>)
      : undefined);
  const value = args?.statOnly;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
}

function escapedByBackslashes(text: string, index: number): boolean {
  let count = 0;
  for (let at = index - 1; at >= 0 && text[at] === "\\"; at--) count++;
  return count % 2 === 1;
}

/**
 * Decodes the JSON-escaped text of a content block whose start a provider cut off. Backslashes
 * or a quote at the cut have unknown escape parity, so they are dropped with the character they
 * may escape; they only belong to the partial first row, which is never parsed.
 */
function decodeCutTextBlock(fragment: string): string | null {
  const end = TEXT_BLOCK_END.exec(fragment);
  if (!end || escapedByBackslashes(fragment, end.index)) return null;
  const content = fragment.slice(0, end.index);
  const start = /^(?:\\+[\s\S]?|")/.exec(content)?.[0].length ?? 0;
  const decoded = parseJson('"' + content.slice(start) + '"');
  return typeof decoded === "string" ? decoded : null;
}

/** JSON text holds no raw newlines, so a one-line cut tail may still be encoded content blocks. */
function decodeCutTextBlocks(body: string): string {
  let text = body;
  for (let level = 0; level < MAX_TEXT_BLOCK_DECODES && !text.trimEnd().includes("\n"); level++) {
    const decoded = decodeCutTextBlock(text);
    if (decoded === null) break;
    text = decoded;
  }
  return text;
}

function looksLikeStat(body: ReadonlyArray<string>): boolean {
  const rows = body.filter((row) => !META_NOTE.test(row));
  if (STAT_SUMMARY.test(rows.at(-1)?.trim() ?? "")) return true;
  return rows.length > 0 && rows.every((row) => STAT_FILE_ROW.test(row));
}

/**
 * A cut ec_diff result lost its header and starts at an arbitrary character, so its first
 * row stays raw. Only accept a tail whose whole rows all fit the requested output shape.
 */
function earlierTruncatedHeader(
  rows: ReadonlyArray<string>,
  bodyStart: number,
  options: ToolIdentity | undefined,
): ToolDiffHeader | null {
  if (!options || !isEcDiffToolCall(options)) return null;
  const body = rows
    .slice(bodyStart)
    .map((row) => row.replace(/\r$/, ""))
    .filter((row) => row.trim() !== "");
  if (body.length === 0) return null;
  const stat = ecDiffStatOnlyArg(options) ?? looksLikeStat(body);
  const fits = stat
    ? body.every((row) => META_NOTE.test(row) || parseStatRow(row).kind !== "meta-note")
    : body.every(
        (row) =>
          PATCH_ROW.test(row) ||
          row.startsWith(GIT_FILE_HEADER) ||
          HUNK_HEADER.test(row) ||
          GIT_FILE_META.test(row) ||
          META_NOTE.test(row),
      ) &&
      body.some(
        (row) => CHANGED_ROW.test(row) || row.startsWith(GIT_FILE_HEADER) || HUNK_HEADER.test(row),
      );
  if (!fits) return null;
  return {
    kind: "ec-diff",
    rangeLabel: null,
    emptyLabel: null,
    earlierOutputTruncated: true,
    flags: stat ? [{ key: null, value: "stat", kind: "muted" }] : [],
  };
}

export function parseToolDiffOutput(text: string, options?: ToolIdentity): ParsedToolDiff | null {
  let rows = text.split("\n");
  const firstRow = rows[0]?.replace(/\r$/, "") ?? "";
  const cut = firstRow === EARLIER_OUTPUT_TRUNCATED;
  const cutStart = cut && rows[1]?.replace(/\r$/, "") === "" ? 2 : 1;
  if (cut && options && isEcDiffToolCall(options)) {
    const body = rows.slice(cutStart).join("\n");
    const decoded = decodeCutTextBlocks(body);
    if (decoded !== body) rows = [...rows.slice(0, cutStart), ...decoded.split("\n")];
  }
  const header = cut ? earlierTruncatedHeader(rows, cutStart + 1, options) : parseHeader(firstRow);
  if (header === null && (cut || !hasUnifiedDiffStructure(rows))) return null;

  const stat =
    header?.kind === "ec-diff" &&
    header.flags.some((flag) => flag.key === null && flag.value === "stat");
  // A paginated workspace patch can begin inside a hunk without repeating its header.
  let inHunk = header?.kind === "ec-diff" && !stat;
  const start = cut ? cutStart : header === null ? 0 : 1;
  let offset = rows.slice(0, start).reduce((total, row) => total + row.length + 1, 0);
  const lines: ToolDiffLine[] = [];
  for (let index = start; index < rows.length; index += 1) {
    const raw = rows[index] ?? "";
    if (index === rows.length - 1 && raw === "") break;
    const row = raw.replace(/\r$/, "");
    let parsed: DiffRow;
    if (cut && index === start) {
      // The cut can land mid-row, so its first row is shown as received, never parsed.
      if (row === "") {
        offset += raw.length + 1;
        continue;
      }
      parsed = { kind: "meta-note", text: row };
    } else if (META_NOTE.test(row)) {
      parsed = { kind: "meta-note", text: row };
    } else if (stat) {
      parsed = parseStatRow(row);
    } else if (header?.kind === "ec-replace") {
      parsed = /^[+-] /.test(row) ? parseCodeRow(row, 2) : { kind: "meta-note", text: row };
    } else if (row.startsWith(GIT_FILE_HEADER)) {
      inHunk = false;
      parsed = { kind: "file-header", text: row };
    } else if (row.startsWith("--- ") && rows[index + 1]?.startsWith("+++ ")) {
      inHunk = false;
      parsed = { kind: "file-meta", text: row };
    } else {
      const hunk = HUNK_HEADER.exec(row);
      if (hunk?.[1] !== undefined) {
        inHunk = true;
        parsed = { kind: "hunk-header", range: hunk[1], context: hunk[3] ?? "" };
      } else if (inHunk && /^[ +-]/.test(row)) {
        parsed = parseCodeRow(row, 1);
      } else {
        parsed = { kind: GIT_FILE_META.test(row) ? "file-meta" : "meta-note", text: row };
      }
    }
    lines.push({ ...parsed, id: offset + ":" + parsed.kind });
    offset += raw.length + 1;
  }
  return { header, lines };
}

export type ToolDiffCodeTokenKind =
  | "comment"
  | "string"
  | "keyword"
  | "type"
  | "number"
  | "punctuation"
  | "plain";

export interface ToolDiffCodeToken {
  readonly kind: ToolDiffCodeTokenKind;
  readonly text: string;
  readonly offset: number;
}

const KEYWORDS = new Set([
  "abstract",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "defer",
  "del",
  "do",
  "else",
  "elif",
  "enum",
  "except",
  "export",
  "extends",
  "fallthrough",
  "final",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "go",
  "goto",
  "if",
  "impl",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "is",
  "lambda",
  "let",
  "loop",
  "match",
  "mod",
  "move",
  "mut",
  "new",
  "nonlocal",
  "not",
  "or",
  "package",
  "pass",
  "private",
  "protected",
  "pub",
  "public",
  "raise",
  "readonly",
  "ref",
  "return",
  "select",
  "self",
  "static",
  "struct",
  "super",
  "switch",
  "throw",
  "trait",
  "try",
  "type",
  "typeof",
  "unsafe",
  "use",
  "var",
  "where",
  "while",
  "with",
  "yield",
  "true",
  "false",
  "null",
  "undefined",
  "None",
  "True",
  "False",
  "nil",
  "inherit",
  "initial",
  "important",
  "revert",
  "unset",
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "JOIN",
  "ON",
  "GROUP",
  "ORDER",
  "BY",
  "HAVING",
  "LIMIT",
  "CREATE",
  "ALTER",
  "DROP",
  "TABLE",
  "AS",
  "AND",
  "OR",
  "NOT",
]);
const BUILTIN_TYPES = new Set([
  "any",
  "bool",
  "boolean",
  "byte",
  "bytes",
  "char",
  "complex64",
  "complex128",
  "dict",
  "f32",
  "f64",
  "float",
  "float32",
  "float64",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "isize",
  "list",
  "never",
  "number",
  "object",
  "rune",
  "set",
  "str",
  "string",
  "symbol",
  "bigint",
  "tuple",
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "uint",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "uintptr",
  "unknown",
  "usize",
  "void",
  "JSON",
  "URL",
  "UUID",
]);
const IDENTIFIER_START = /^[A-Za-z_$]$/;
const IDENTIFIER_CHAR = /^[A-Za-z0-9_$]$/;
const WHITESPACE = /^\s$/;
const LOWERCASE = /^[a-z]$/;
const TYPE_CHAR = /^[A-Za-z0-9_]$/;
const DECIMAL = /^[0-9]$/;
const RADIX_DIGITS: Readonly<Record<string, RegExp>> = {
  x: /^[0-9a-f]$/i,
  b: /^[01]$/,
  o: /^[0-7]$/,
};
const NUMBER_UNITS = ["rem", "px", "em", "ms", "n", "%", "s"];
const OPERATORS_3 = new Set(["===", "!==", "..."]);
const OPERATORS_2 = new Set(["=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "::", "->"]);
const OPERATORS_1 = "{}()[]<>;,.:=?!+-*/%&|^~@";

function matchesAt(pattern: RegExp, text: string, offset: number): boolean {
  return pattern.test(text[offset] ?? "");
}

function scanDigits(text: string, offset: number, pattern: RegExp): number {
  while (matchesAt(pattern, text, offset)) offset += 1;
  return offset;
}

function scanNumber(text: string, start: number): number {
  let end = start;
  if (text[start] === "0") {
    const radix = RADIX_DIGITS[text[start + 1]?.toLowerCase() ?? ""];
    if (radix && matchesAt(radix, text, start + 2)) end = scanDigits(text, start + 2, radix);
  }
  if (end === start) {
    end = scanDigits(text, start, DECIMAL);
    if (text[end] === "." && text[end + 1] !== ".") {
      end = scanDigits(text, end + 1, DECIMAL);
    }
    if (text[end] === "e" || text[end] === "E") {
      const afterE = end + 1;
      const digits = text[afterE] === "+" || text[afterE] === "-" ? afterE + 1 : afterE;
      if (matchesAt(DECIMAL, text, digits)) end = scanDigits(text, digits, DECIMAL);
    }
  }
  for (const unit of NUMBER_UNITS) {
    if (
      text.startsWith(unit, end) &&
      (unit === "%" || !matchesAt(IDENTIFIER_CHAR, text, end + unit.length))
    ) {
      return end + unit.length;
    }
  }
  return end;
}

function scanString(text: string, start: number, quote: string): number {
  let end = start + 1;
  while (end < text.length) {
    const next = text[end];
    end += 1;
    if (next === quote) break;
    if (next === "\\" && end < text.length) end += 1;
  }
  return end;
}

function identifierKind(word: string): ToolDiffCodeTokenKind {
  if (KEYWORDS.has(word)) return "keyword";
  if (BUILTIN_TYPES.has(word)) return "type";
  if (!/^[A-Z]/.test(word)) return "plain";
  let hasLowercase = false;
  for (let index = 1; index < word.length; index += 1) {
    if (!matchesAt(TYPE_CHAR, word, index)) return "plain";
    if (matchesAt(LOWERCASE, word, index)) hasLowercase = true;
  }
  return hasLowercase ? "type" : "plain";
}

export function tokenizeDiffCodeLine(content: string): ReadonlyArray<ToolDiffCodeToken> {
  if (content.length > 1_000) return [{ kind: "plain", text: content, offset: 0 }];
  const tokens: ToolDiffCodeToken[] = [];
  let plainStart = 0;
  let start = 0;
  while (start < content.length) {
    const char = content[start] ?? "";
    const next = content[start + 1];
    let end = start + 1;
    let kind: ToolDiffCodeTokenKind = "plain";
    if (
      (char === "/" && next === "/") ||
      (char === "#" &&
        (start === 0 || matchesAt(WHITESPACE, content, start - 1)) &&
        (next === undefined || next === "!" || matchesAt(WHITESPACE, content, start + 1)))
    ) {
      kind = "comment";
      end = content.length;
    } else if (char === "/" && next === "*") {
      kind = "comment";
      const close = content.indexOf("*/", start + 2);
      end = close === -1 ? content.length : close + 2;
    } else if (char === '"' || char === "'" || char === "`") {
      kind = "string";
      end = scanString(content, start, char);
    } else if (
      !matchesAt(IDENTIFIER_CHAR, content, start - 1) &&
      (DECIMAL.test(char) || (char === "." && matchesAt(DECIMAL, content, start + 1)))
    ) {
      kind = "number";
      end = scanNumber(content, start);
    } else if (IDENTIFIER_START.test(char)) {
      end = scanDigits(content, end, IDENTIFIER_CHAR);
      kind = identifierKind(content.slice(start, end));
    } else if (OPERATORS_1.includes(char)) {
      kind = "punctuation";
      if (OPERATORS_3.has(content.slice(start, start + 3))) end = start + 3;
      else if (OPERATORS_2.has(content.slice(start, start + 2))) end = start + 2;
    }
    if (kind !== "plain") {
      if (plainStart < start) {
        tokens.push({ kind: "plain", text: content.slice(plainStart, start), offset: plainStart });
      }
      tokens.push({ kind, text: content.slice(start, end), offset: start });
      plainStart = end;
    }
    start = end;
  }
  if (plainStart < content.length) {
    tokens.push({ kind: "plain", text: content.slice(plainStart), offset: plainStart });
  }
  return tokens;
}
