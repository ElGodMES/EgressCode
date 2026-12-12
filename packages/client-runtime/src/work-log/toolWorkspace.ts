import type { OrchestrationV2TurnItem } from "@egresscode/contracts";
import { unwrapMcpWrapperToolCall } from "@egresscode/shared/ecMcpToolPresentation";

import {
  isEcToolCall,
  isEcVerifyDiffWorkEntry,
  matchesEcWorkEntry,
  parseHeaderFlag,
  type ToolDiffHeaderFlag,
  type ToolIdentity,
  type ToolWorkEntry,
} from "./toolDiff.ts";
import { isJsonToolText } from "./jsonText.ts";

export type EcWorkspaceToolId = "ec_ws_search" | "ec_ws_map" | "ec_ws_symbols" | "ec_ws_recent";

function toolLabel(base: string, gerund: string, past: string, object: string): RegExp {
  return new RegExp(
    `^(?:${base}|${gerund}|${past}|stopped ${gerund}|declined to ${base}|failed to ${base}) ${object}$`,
    "i",
  );
}

const WORKSPACE_TOOL_LABELS: ReadonlyArray<readonly [EcWorkspaceToolId, RegExp]> = [
  ["ec_ws_search", toolLabel("search", "searching", "searched", "workspace code")],
  ["ec_ws_map", toolLabel("map", "mapping", "mapped", "the workspace")],
  ["ec_ws_symbols", toolLabel("search", "searching", "searched", "workspace symbols")],
  ["ec_ws_recent", toolLabel("list", "listing", "listed", "recent workspace files")],
];

export function ecWorkspaceToolId(input: ToolIdentity): EcWorkspaceToolId | null {
  for (const [toolId, label] of WORKSPACE_TOOL_LABELS) {
    if (isEcToolCall(input, toolId, label)) return toolId;
  }
  return null;
}

export function isEcWorkspaceWorkEntry(entry: ToolWorkEntry): boolean {
  if (entry.itemType !== undefined && entry.itemType !== "dynamic_tool") return false;
  return WORKSPACE_TOOL_LABELS.some(([toolId, label]) => matchesEcWorkEntry(entry, toolId, label));
}

type NativeSearchToolId =
  | "claude-grep"
  | "claude-glob"
  | "claude-ls"
  | "pi-grep"
  | "pi-find"
  | "pi-ls";

// Names are case-sensitive: Claude's built-ins are PascalCase and Pi's are lowercase.
const NATIVE_SEARCH_TOOLS: Readonly<Record<string, NativeSearchToolId>> = {
  Grep: "claude-grep",
  Glob: "claude-glob",
  LS: "claude-ls",
  grep: "pi-grep",
  find: "pi-find",
  ls: "pi-ls",
};

/** Built-in provider search tools whose plain-text results have a known format. */
export function nativeSearchToolId(input: ToolIdentity): NativeSearchToolId | null {
  if (unwrapMcpWrapperToolCall(input)) return null;
  const name = input.toolName?.trim();
  return name && Object.hasOwn(NATIVE_SEARCH_TOOLS, name)
    ? (NATIVE_SEARCH_TOOLS[name] ?? null)
    : null;
}

/** Rows that render a workspace or verification card skip the plain read-path shortcut. */
export function isToolWorkspaceCardWorkEntry(entry: ToolWorkEntry): boolean {
  if (isEcWorkspaceWorkEntry(entry) || isEcVerifyDiffWorkEntry(entry)) return true;
  const payload = entry.structuredPayload;
  return (
    payload?.type === "dynamic_tool" &&
    nativeSearchToolId({ toolName: payload.toolName, args: payload.input }) !== null
  );
}

export type ToolWorkspaceKind =
  | "ec-search"
  | "ec-map"
  | "ec-symbols"
  | "ec-recent"
  | "native-search"
  | "native-files"
  | "native-tree"
  | "file-search"
  | "web-search";

export interface ToolWorkspaceHeader {
  readonly label: string;
  readonly labelKind: "count" | "path" | "query";
  readonly flags: ReadonlyArray<ToolDiffHeaderFlag>;
}

export type ToolWorkspaceRowData =
  | { readonly kind: "file"; readonly path: string; readonly detail?: string }
  | { readonly kind: "scope"; readonly text: string }
  | {
      readonly kind: "hit";
      readonly line: number;
      readonly column?: number;
      readonly text: string;
    }
  | { readonly kind: "context"; readonly line: number; readonly text: string }
  | {
      readonly kind: "tree";
      readonly depth: number;
      readonly name: string;
      readonly directory: boolean;
      readonly size?: string;
    }
  | {
      readonly kind: "symbol";
      readonly line: number;
      readonly symbolKind: string;
      readonly text: string;
    }
  | { readonly kind: "section"; readonly text: string }
  | {
      readonly kind: "diagnostic";
      readonly path: string;
      readonly line: number;
      readonly column: number;
      readonly code?: string;
      readonly severity: string;
      readonly message: string;
    }
  | {
      readonly kind: "root";
      readonly selected: boolean;
      readonly label: string;
      readonly path: string;
    }
  | { readonly kind: "recent"; readonly timestamp: string; readonly path: string }
  | {
      readonly kind: "result";
      readonly path: string;
      readonly location?: string;
      readonly preview?: string;
    }
  | {
      readonly kind: "link";
      readonly title?: string;
      readonly url?: string;
      readonly snippet?: string;
    }
  | { readonly kind: "note"; readonly text: string; readonly tone: "muted" | "warning" };

export type ToolWorkspaceRow = ToolWorkspaceRowData & { readonly id: string };

export interface ParsedToolWorkspace {
  readonly kind: ToolWorkspaceKind;
  readonly header: ToolWorkspaceHeader | null;
  readonly rows: ReadonlyArray<ToolWorkspaceRow>;
}

type Row = ToolWorkspaceRowData;

interface ParsedBody {
  readonly header: ToolWorkspaceHeader | null;
  readonly rows: ReadonlyArray<Row>;
}

// Larger payloads stay raw; the server already caps on-demand detail at this size.
const MAX_PARSE_CHARS = 256 * 1024;
const TRANSPORT_TRUNCATION = "… output truncated for transport";
const WARNING_NOTE = /^\[inspector_budget: .*\]$/;

function withIds(rows: ReadonlyArray<Row>): ReadonlyArray<ToolWorkspaceRow> {
  return rows.map((row, index) => ({ ...row, id: index + ":" + row.kind }));
}

/** Splits trailing transport and budget notes off so they do not invalidate the body. */
function splitTrailingNotes(text: string): {
  readonly lines: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<Row>;
} {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const notes: Row[] = [];
  while (lines.length > 1) {
    const last = lines.at(-1) ?? "";
    if (last.trim() === "") {
      lines.pop();
    } else if (last === TRANSPORT_TRUNCATION || WARNING_NOTE.test(last)) {
      notes.unshift({ kind: "note", text: last, tone: "warning" });
      lines.pop();
    } else {
      break;
    }
  }
  return { lines, notes };
}

function countHeader(label: string, flagsText: string | undefined): ToolWorkspaceHeader {
  return {
    label,
    labelKind: "count",
    flags: flagsText ? flagsText.split(", ").map((flag) => parseHeaderFlag(flag.trim())) : [],
  };
}

const SEARCH_HEADER = /^(\d+\/\d+ hits)(?:, (.+))?$/;
const SEARCH_FILES_HEADER =
  /^(\d+\/\d+ files)(?:, (\d+ hits \(count, first line, path\)))?(?:, (.+))?$/;
const SEARCH_FILE_MATCH = /^(\d+) (L\d+) (.+)$/;
const SEARCH_HIT = /^ {2}(\d+):(\d+)\|(?: (.*))?$/;
const SEARCH_CONTEXT = /^ {2}(\d+)-(?: (.*))?$/;
const SEARCH_SCOPE = /^ {2}\[(.+)\]$/;

function parseSearchFiles(lines: ReadonlyArray<string>): ParsedBody | null {
  const head = SEARCH_FILES_HEADER.exec(lines[0] ?? "");
  if (!head?.[1]) return null;
  const header = countHeader(head[1], head[3]);
  const rows: Row[] = [];
  for (const line of lines.slice(1)) {
    if (line === "") return null;
    if (head[2] === undefined) {
      rows.push({ kind: "file", path: line });
      continue;
    }
    const match = SEARCH_FILE_MATCH.exec(line);
    if (!match?.[3]) return null;
    const count = match[1];
    const detail = `${count} ${count === "1" ? "hit" : "hits"}, ${match[2]}`;
    rows.push({ kind: "file", path: match[3], detail });
  }
  const flags = head[2] ? [parseHeaderFlag(head[2]), ...header.flags] : header.flags;
  return { header: { ...header, flags }, rows };
}

function parseSearch(lines: ReadonlyArray<string>): ParsedBody | null {
  const head = SEARCH_HEADER.exec(lines[0] ?? "");
  if (!head?.[1]) return parseSearchFiles(lines);
  const rows: Row[] = [];
  let inFile = false;
  for (const line of lines.slice(1)) {
    if (line === "") return null;
    if (!line.startsWith("  ")) {
      inFile = true;
      rows.push({ kind: "file", path: line });
      continue;
    }
    if (!inFile) return null;
    const hit = SEARCH_HIT.exec(line);
    if (hit) {
      rows.push({ kind: "hit", line: Number(hit[1]), column: Number(hit[2]), text: hit[3] ?? "" });
      continue;
    }
    const context = SEARCH_CONTEXT.exec(line);
    if (context) {
      rows.push({ kind: "context", line: Number(context[1]), text: context[2] ?? "" });
      continue;
    }
    const scope = SEARCH_SCOPE.exec(line);
    if (!scope?.[1]) return null;
    rows.push({ kind: "scope", text: scope[1] });
  }
  return { header: countHeader(head[1], head[2]), rows };
}

const MAP_HEADER =
  /^(?<path>.+?) \((?<files>\d+ files), (?<dirs>\d+ dirs), (?<depth>depth \d+)(?:, (?<truncation>truncated|walk truncated))?(?:, (?<overview>overview: narrow with path or set depth))?(?:, parent=(?<parent>.+?))?(?:, (?<cursor>next_cursor=\d+))?\)$/;
const MAP_ROOT = /^([*-]) (.+?) {2}(.+)$/;

function isMapRootContinuation(line: string | undefined): boolean {
  const path = MAP_ROOT.exec(line ?? "")?.[3];
  // Without the section marker, only absolute root paths distinguish these from tree rows.
  return path !== undefined && /^(?:[/\\]|[A-Za-z]:[/\\])/.test(path);
}

function parseMap(lines: ReadonlyArray<string>): ParsedBody | null {
  const head = MAP_HEADER.exec(lines[0] ?? "")?.groups;
  if (!head?.path || !head.files || !head.dirs || !head.depth) return null;
  const { path, files, dirs, depth, truncation, overview, parent, cursor } = head;
  const flags = [files, dirs, depth].map(parseHeaderFlag);
  if (truncation) flags.push({ key: null, value: truncation, kind: "warning" });
  if (overview) flags.push(parseHeaderFlag(overview));
  if (parent) flags.push({ key: "parent", value: parent, kind: "muted" });
  if (cursor) flags.push(parseHeaderFlag(cursor));
  const rows: Row[] = [];
  let inRoots = isMapRootContinuation(lines[1]);
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (inRoots) {
      const root = MAP_ROOT.exec(line);
      if (!root?.[2] || !root[3]) return null;
      rows.push({ kind: "root", selected: root[1] === "*", label: root[2], path: root[3] });
      continue;
    }
    if (line === "" && lines[index + 1] !== "roots") return null;
    if (
      line === "" ||
      (index === 1 &&
        line === "roots" &&
        (isMapRootContinuation(lines[2]) || (lines.length === 2 && cursor !== undefined)))
    ) {
      inRoots = true;
      if (line === "") index += 1;
      rows.push({ kind: "section", text: "roots" });
      continue;
    }
    const name = line.trimStart();
    const indent = line.length - name.length;
    if (indent % 2 !== 0) return null;
    const depth = indent / 2;
    if (name.endsWith("/")) {
      rows.push({ kind: "tree", depth, name: name.slice(0, -1), directory: true });
      continue;
    }
    const sizeStart = name.endsWith("B)") ? name.lastIndexOf(" (") : -1;
    const size = sizeStart > 0 ? name.slice(sizeStart + 2, -1) : undefined;
    rows.push(
      size !== undefined && /^\d+B$/.test(size)
        ? { kind: "tree", depth, name: name.slice(0, sizeStart), directory: false, size }
        : { kind: "tree", depth, name, directory: false },
    );
  }
  return { header: { label: path, labelKind: "path", flags }, rows };
}

const SYMBOLS_EMPTY = /^(0 symbols)(?:, (count incomplete))?$/;
const SYMBOLS_SUMMARY = /^(\d+\/\d+ symbols), (.+)$/;
const SYMBOL_FILE_SUFFIX = / \((\d+(?:\/\d+)? symbols(?:, truncated)?)\)$/;
const SYMBOL_ROW = /^(\d+) (def|ref|match|import|export|reexport) (.*)$/;
const DIAGNOSTICS_HEADER = /^diagnostics \(\d+\/\d+(?:, truncated)?\)$/;
const DIAGNOSTIC_LOCATION = /^(.+):(\d+):(\d+)$/;
const DIAGNOSTIC_TAG = /^\[(?:([^/\]]+)\/)?([^\]]+)\] (.*)$/;

function parseDiagnostic(line: string): Row | null {
  const separator = line.indexOf("| [");
  if (separator === -1) return null;
  const location = DIAGNOSTIC_LOCATION.exec(line.slice(0, separator));
  const tag = DIAGNOSTIC_TAG.exec(line.slice(separator + 2));
  if (!location?.[1] || !tag?.[2]) return null;
  return {
    kind: "diagnostic",
    path: location[1],
    line: Number(location[2]),
    column: Number(location[3]),
    ...(tag[1] ? { code: tag[1] } : {}),
    severity: tag[2],
    message: tag[3] ?? "",
  };
}

function parseSymbols(lines: ReadonlyArray<string>): ParsedBody | null {
  let header: ToolWorkspaceHeader | null = null;
  const rows: Row[] = [];
  let inFile = false;
  let inDiagnostics = false;
  for (const [index, line] of lines.entries()) {
    if (inDiagnostics) {
      rows.push(parseDiagnostic(line) ?? { kind: "note", text: line, tone: "muted" });
      continue;
    }
    if (DIAGNOSTICS_HEADER.test(line)) {
      inDiagnostics = true;
      rows.push({ kind: "section", text: line });
      continue;
    }
    const empty = index === 0 ? SYMBOLS_EMPTY.exec(line) : null;
    if (empty?.[1]) {
      header = countHeader(empty[1], empty[2]);
      continue;
    }
    const symbol = inFile ? SYMBOL_ROW.exec(line) : null;
    if (symbol?.[2]) {
      rows.push({
        kind: "symbol",
        line: Number(symbol[1]),
        symbolKind: symbol[2],
        text: symbol[3] ?? "",
      });
      continue;
    }
    const file = line.endsWith(")") ? SYMBOL_FILE_SUFFIX.exec(line) : null;
    if (file?.[1] && file.index > 0) {
      inFile = true;
      rows.push({ kind: "file", path: line.slice(0, file.index), detail: file[1] });
      continue;
    }
    const summary = inFile && header === null ? SYMBOLS_SUMMARY.exec(line) : null;
    if (!summary?.[1]) return null;
    header = countHeader(summary[1], summary[2]);
  }
  return rows.length === 0 && header === null ? null : { header, rows };
}

const RECENT_HEADER = /^(\d+(?:\/\d+)? recent files)(?:, (truncated))?$/;
const RECENT_NOT_GIT = "0 recent files (not a git repository)";
const RECENT_ROW = /^(\d{4}-\d{2}-\d{2}[T ]\S+) {2}(.+)$/;

function parseRecent(lines: ReadonlyArray<string>): ParsedBody | null {
  const first = lines[0] ?? "";
  if (first === RECENT_NOT_GIT) {
    return lines.length === 1
      ? {
          header: {
            label: "0 recent files",
            labelKind: "count",
            flags: [{ key: null, value: "not a git repository", kind: "muted" }],
          },
          rows: [],
        }
      : null;
  }
  const head = RECENT_HEADER.exec(first);
  if (!head?.[1]) return null;
  const rows: Row[] = [];
  for (const line of lines.slice(1)) {
    const entry = RECENT_ROW.exec(line);
    if (!entry?.[1] || !entry[2]) return null;
    rows.push({ kind: "recent", timestamp: entry[1], path: entry[2] });
  }
  return { header: countHeader(head[1], head[2]), rows };
}

const PARSERS = {
  ec_ws_search: ["ec-search", parseSearch],
  ec_ws_map: ["ec-map", parseMap],
  ec_ws_symbols: ["ec-symbols", parseSymbols],
  ec_ws_recent: ["ec-recent", parseRecent],
} as const;

function textLines(text: string): string[] {
  return text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

type NoteTone = "muted" | "warning";

function takeTrailingNotes(
  lines: ReadonlyArray<string>,
  toneOf: (line: string) => NoteTone | null,
): { readonly body: ReadonlyArray<string>; readonly notes: ReadonlyArray<Row> } {
  const body = [...lines];
  const notes: Row[] = [];
  while (body.length > 1) {
    const last = body.at(-1) ?? "";
    const tone = last.trim() === "" ? null : toneOf(last);
    if (last.trim() !== "" && tone === null) break;
    body.pop();
    if (tone !== null) notes.unshift({ kind: "note", text: last, tone });
  }
  while (body.length > 1 && body.at(-1)?.trim() === "") body.pop();
  return { body, notes };
}

// "Error: ..." and tagged errors are prose, not entries; real paths rarely contain ": ".
function isListedPath(line: string): boolean {
  return (
    line !== "" &&
    line.trim() === line &&
    line !== TRANSPORT_TRUNCATION &&
    !line.includes("\t") &&
    !line.includes(": ") &&
    !line.startsWith("<") &&
    !/^[[{]"/.test(line)
  );
}

const GREP_HIT = /^(.+?):(\d+):(.*)$/;
const GREP_NUMBERED = /^(\d+)([:-])(.*)$/;

/**
 * Parses ripgrep-style `path:line:text` hits and `path-line-text` context. A context line is
 * attributed to the shortest hit path it starts with; ambiguous lines leave the output raw.
 */
function parseGrepLines(
  lines: ReadonlyArray<string>,
  options: { readonly spaced: boolean; readonly singlePath?: string | undefined },
): Row[] | null {
  const content = lines.filter((line) => line !== "--");
  if (content.length === 0 || content.some((line) => line.trim() === "")) return null;
  const textOf = (text: string) => (options.spaced && text.startsWith(" ") ? text.slice(1) : text);
  const lineRow = (separator: string, line: number, text: string): Row =>
    separator === ":"
      ? { kind: "hit", line, text: textOf(text) }
      : { kind: "context", line, text: textOf(text) };
  // Without a `N:` hit line, `001-init.sql:5:...` is a multi-file hit, not context.
  if (
    options.singlePath &&
    content.some((line) => /^\d+:/.test(line)) &&
    content.every((line) => GREP_NUMBERED.test(line))
  ) {
    return [
      { kind: "file", path: options.singlePath },
      ...content.map((line) => {
        const match = GREP_NUMBERED.exec(line);
        return lineRow(match?.[2] ?? ":", Number(match?.[1]), match?.[3] ?? "");
      }),
    ];
  }
  const paths = [...new Set(content.flatMap((line) => GREP_HIT.exec(line)?.[1] ?? []))].sort(
    (left, right) => left.length - right.length,
  );
  if (paths.length === 0) return null;
  const rows: Row[] = [];
  let current: string | null = null;
  for (const line of content) {
    let matched = false;
    for (const path of paths) {
      if (!line.startsWith(path)) continue;
      const rest = /^([:-])(\d+)\1(.*)$/.exec(line.slice(path.length));
      if (!rest?.[1] || !rest[2]) continue;
      if (path !== current) {
        current = path;
        rows.push({ kind: "file", path });
      }
      rows.push(lineRow(rest[1], Number(rest[2]), rest[3] ?? ""));
      matched = true;
      break;
    }
    if (!matched) return null;
  }
  return rows;
}

function scalarArg(args: unknown, key: string): string | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function queryHeader(
  label: string,
  flags: ReadonlyArray<ToolDiffHeaderFlag> = [],
): ToolWorkspaceHeader {
  return { label, labelKind: "query", flags };
}

const muted = (value: string): ToolDiffHeaderFlag => ({ key: null, value, kind: "muted" });
const mutedNote = (text: string): Row => ({ kind: "note", text, tone: "muted" });

const CLAUDE_FILES_HEADER = /^Found (\d+ files?)(?: (.+))?$/;
const CLAUDE_PAGINATION = /^\[Showing results with pagination = .+\]$/;
const CLAUDE_GLOB_TRUNCATED = /^\(Results are truncated\..*\)$/;
const CLAUDE_EMPTY = new Set(["No files found", "No matches found"]);
const CLAUDE_LS_ENTRY = /^((?: {2})*)- (.+)$/;
const PI_NOTICE = /^\[.+\]$/;

function parseClaudeGrep(lines: ReadonlyArray<string>, args: unknown): ParsedBody | null {
  const pattern = scalarArg(args, "pattern");
  if (pattern === undefined) return null;
  const { body, notes } = takeTrailingNotes(lines, (line) =>
    CLAUDE_PAGINATION.test(line) ? "warning" : null,
  );
  const first = body[0] ?? "";
  if (body.length === 1 && CLAUDE_EMPTY.has(first)) {
    return { header: queryHeader(pattern), rows: [mutedNote(first), ...notes] };
  }
  const mode = scalarArg(args, "output_mode") ?? "files_with_matches";
  if (mode === "files_with_matches") {
    const head = CLAUDE_FILES_HEADER.exec(first);
    const files = body.slice(1);
    if (!head?.[1] || !files.every(isListedPath)) return null;
    const flags = [muted(head[1]), ...(head[2] ? [muted(head[2])] : [])];
    return {
      header: queryHeader(pattern, flags),
      rows: [...files.map((path): Row => ({ kind: "result", path })), ...notes],
    };
  }
  if (mode !== "content" || (args as Record<string, unknown>)["-n"] === false) return null;
  const rows = parseGrepLines(body, { spaced: false, singlePath: scalarArg(args, "path") });
  return rows === null ? null : { header: queryHeader(pattern), rows: [...rows, ...notes] };
}

function parsePathList(
  lines: ReadonlyArray<string>,
  pattern: string | undefined,
  empty: ReadonlySet<string>,
  toneOf: (line: string) => NoteTone | null,
): ParsedBody | null {
  if (pattern === undefined) return null;
  const { body, notes } = takeTrailingNotes(lines, toneOf);
  const first = body[0] ?? "";
  if (body.length === 1 && empty.has(first)) {
    return { header: queryHeader(pattern), rows: [mutedNote(first), ...notes] };
  }
  if (!body.every(isListedPath)) return null;
  return {
    header: queryHeader(pattern),
    rows: [...body.map((path): Row => ({ kind: "result", path })), ...notes],
  };
}

function treeRow(depth: number, entry: string): Row {
  return entry.endsWith("/") && entry.length > 1
    ? { kind: "tree", depth, name: entry.slice(0, -1), directory: true }
    : { kind: "tree", depth, name: entry, directory: false };
}

function parseClaudeLs(lines: ReadonlyArray<string>): ParsedBody | null {
  const { body, notes } = takeTrailingNotes(lines, (line) =>
    line.startsWith("NOTE: ") ? "muted" : null,
  );
  const rows: Row[] = [];
  for (const [index, line] of body.entries()) {
    const entry = CLAUDE_LS_ENTRY.exec(line);
    if (!entry?.[2]) return null;
    const depth = (entry[1] ?? "").length / 2;
    if ((index === 0) !== (depth === 0)) return null;
    rows.push(treeRow(depth, entry[2]));
  }
  return { header: null, rows: [...rows, ...notes] };
}

function parsePiGrep(lines: ReadonlyArray<string>, args: unknown): ParsedBody | null {
  const pattern = scalarArg(args, "pattern");
  if (pattern === undefined) return null;
  const { body, notes } = takeTrailingNotes(lines, (line) =>
    PI_NOTICE.test(line) ? "warning" : null,
  );
  if (body.length === 1 && body[0] === "No matches found") {
    return { header: queryHeader(pattern), rows: [mutedNote(body[0]), ...notes] };
  }
  const rows = parseGrepLines(body, { spaced: true });
  return rows === null ? null : { header: queryHeader(pattern), rows: [...rows, ...notes] };
}

function parsePiLs(lines: ReadonlyArray<string>, args: unknown): ParsedBody | null {
  const path = scalarArg(args, "path");
  const header: ToolWorkspaceHeader | null =
    path === undefined ? null : { label: path, labelKind: "path", flags: [] };
  const { body, notes } = takeTrailingNotes(lines, (line) =>
    PI_NOTICE.test(line) ? "warning" : null,
  );
  if (body.length === 1 && body[0] === "(empty directory)") {
    return { header, rows: [mutedNote(body[0]), ...notes] };
  }
  if (!body.every(isListedPath)) return null;
  return { header, rows: [...body.map((entry) => treeRow(0, entry)), ...notes] };
}

const NATIVE_PARSERS: Record<
  NativeSearchToolId,
  readonly [ToolWorkspaceKind, (lines: ReadonlyArray<string>, args: unknown) => ParsedBody | null]
> = {
  "claude-grep": ["native-search", parseClaudeGrep],
  "claude-glob": [
    "native-files",
    (lines, args) =>
      parsePathList(lines, scalarArg(args, "pattern"), CLAUDE_EMPTY, (line) =>
        CLAUDE_GLOB_TRUNCATED.test(line) ? "warning" : null,
      ),
  ],
  "claude-ls": ["native-tree", parseClaudeLs],
  "pi-grep": ["native-search", parsePiGrep],
  "pi-find": [
    "native-files",
    (lines, args) =>
      parsePathList(
        lines,
        scalarArg(args, "pattern"),
        new Set(["No files found matching pattern"]),
        (line) => (PI_NOTICE.test(line) ? "warning" : null),
      ),
  ],
  "pi-ls": ["native-tree", parsePiLs],
};

/**
 * Parses EC workspace inspector text and recognized native search results into a card model.
 * Returns null for other tools, errors, JSON, and any text that does not match the known
 * format, so callers keep the raw output.
 */
export function parseToolWorkspaceOutput(
  text: string,
  identity: ToolIdentity,
): ParsedToolWorkspace | null {
  if (text.length > MAX_PARSE_CHARS || !text.trim()) return null;
  const toolId = ecWorkspaceToolId(identity);
  if (toolId === null) {
    const nativeId = nativeSearchToolId(identity);
    if (nativeId === null) return null;
    const trimmed = text.trim();
    if (/^[[{]/.test(trimmed) && isJsonToolText(trimmed)) return null;
    const [kind, parse] = NATIVE_PARSERS[nativeId];
    const { lines, notes } = splitTrailingNotes(text);
    const parsed = parse(lines, identity.args);
    return parsed === null
      ? null
      : { kind, header: parsed.header, rows: withIds([...parsed.rows, ...notes]) };
  }
  const [kind, parse] = PARSERS[toolId];
  const { lines, notes } = splitTrailingNotes(text);
  const parsed = parse(lines);
  return parsed === null
    ? null
    : { kind, header: parsed.header, rows: withIds([...parsed.rows, ...notes]) };
}

export interface ToolWorkspaceResultState {
  readonly status?: OrchestrationV2TurnItem["status"] | undefined;
  readonly failed?: boolean | undefined;
}

/** Only a completed, successful call is summarized; anything else keeps raw output and args. */
export function toolWorkspaceResultSettled(state: ToolWorkspaceResultState): boolean {
  return state.failed !== true && (state.status === undefined || state.status === "completed");
}

export function parseToolWorkspaceResult(
  input: ToolIdentity & ToolWorkspaceResultState & { readonly output: string | null | undefined },
): ParsedToolWorkspace | null {
  return input.output && toolWorkspaceResultSettled(input)
    ? parseToolWorkspaceOutput(input.output, input)
    : null;
}

type FileSearchItem = Extract<OrchestrationV2TurnItem, { readonly type: "file_search" }>;
type WebSearchItem = Extract<OrchestrationV2TurnItem, { readonly type: "web_search" }>;

function uniqueBy<Value>(values: ReadonlyArray<Value>, key: (value: Value) => string): Value[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const id = key(value);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const BARE_PATH = /^[^\s<>"|*?]+$/;

/** A preview that is only grep hits or bare paths becomes rows; anything else stays text. */
function previewRows(preview: string): Row[] | null {
  if (preview.length > MAX_PARSE_CHARS) return null;
  const { body } = takeTrailingNotes(textLines(preview), () => null);
  const grep = parseGrepLines(body, { spaced: false });
  if (grep !== null) return grep;
  // A separator or an extension marks a path; "Done." is prose.
  return body.every((line) => BARE_PATH.test(line) && /[\\/]|\.[^.]+$/.test(line))
    ? body.map((path): Row => ({ kind: "result", path }))
    : null;
}

/**
 * Card model for provider file searches. Rows that only repeat the query are dropped, and a
 * lone result that echoes the query with a preview (ACP, OpenCode) shows that path once.
 */
export function fileSearchWorkspaceCard(item: FileSearchItem): ParsedToolWorkspace | null {
  const pattern = item.pattern?.trim() ?? "";
  const results = uniqueBy(
    (item.results ?? []).flatMap((result) => {
      const fileName = result.fileName.trim();
      if (!fileName) return [];
      const preview = result.preview?.trim() ? result.preview : undefined;
      return [{ fileName, line: result.line, column: result.column, preview }];
    }),
    (result) => JSON.stringify([result.fileName, result.line, result.column, result.preview]),
  ).filter((result) => result.fileName !== pattern || result.line !== undefined || result.preview);
  if (!pattern && results.length === 0) return null;
  const only = results.length === 1 ? results[0] : undefined;
  if (
    only?.preview?.trim() &&
    pattern !== "" &&
    only.line === undefined &&
    only.fileName.trim() === pattern
  ) {
    const rows = previewRows(only.preview);
    return {
      kind: "file-search",
      header: rows === null ? null : queryHeader(pattern),
      rows: withIds(rows ?? [{ kind: "result", path: only.fileName, preview: only.preview }]),
    };
  }
  const rows = results.map((result): Row => {
    const location =
      result.line === undefined
        ? undefined
        : `${result.line}${result.column === undefined ? "" : `:${result.column}`}`;
    const preview = result.preview?.trim() ? result.preview : undefined;
    return {
      kind: "result",
      path: result.fileName,
      ...(location ? { location } : {}),
      ...(preview ? { preview } : {}),
    };
  });
  return {
    kind: "file-search",
    header: pattern ? { label: pattern, labelKind: "query", flags: [] } : null,
    rows: withIds(rows),
  };
}

/** Card model for provider web searches and fetches. A title equal to its URL is dropped. */
export function webSearchWorkspaceCard(item: WebSearchItem): ParsedToolWorkspace | null {
  const patterns = uniqueBy(
    (item.patterns ?? []).map((pattern) => pattern.trim()).filter(Boolean),
    (pattern) => pattern,
  );
  const results = uniqueBy(
    (item.results ?? []).flatMap((result): Row[] => {
      const url = result.url?.trim() || undefined;
      const title =
        result.title?.trim() && result.title.trim() !== url ? result.title.trim() : undefined;
      const snippet = result.snippet?.trim() || undefined;
      if (!url && !title && !snippet) return [];
      return [
        {
          kind: "link",
          ...(title ? { title } : {}),
          ...(url ? { url } : {}),
          ...(snippet ? { snippet } : {}),
        },
      ];
    }),
    (row) => (row.kind === "link" ? JSON.stringify([row.title, row.url, row.snippet]) : row.kind),
  );
  if (patterns.length === 0 && results.length === 0) return null;
  const only = results.length === 1 ? results[0] : undefined;
  const fetchedPattern = patterns.length === 1 && only?.kind === "link" && only.url === patterns[0];
  return {
    kind: "web-search",
    header:
      patterns.length === 0 || fetchedPattern
        ? null
        : { label: patterns.join("\n"), labelKind: "query", flags: [] },
    rows: withIds(results),
  };
}

function comparablePath(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
}

function isWindowsPath(normalized: string): boolean {
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//");
}

function samePath(left: string, right: string): boolean {
  return isWindowsPath(left) || isWindowsPath(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/** True when a raw path argument names the same location as a path shown in the card. */
export function toolArgPathMatches(rawPath: unknown, rawRoot: unknown, shown: string): boolean {
  if (typeof rawPath !== "string") return false;
  const shownPath = comparablePath(shown);
  const argPath = comparablePath(rawPath);
  if (!shownPath || !argPath) return false;
  if (samePath(argPath, shownPath)) return true;
  if (typeof rawRoot !== "string") return false;
  const root = comparablePath(rawRoot);
  return root !== "" && samePath(argPath, root + "/" + shownPath);
}

function onlyFilePath(parsed: ParsedToolWorkspace): string | null {
  const paths = new Set(parsed.rows.flatMap((row) => (row.kind === "file" ? [row.path] : [])));
  return paths.size === 1 ? ([...paths][0] ?? null) : null;
}

function scalarText(value: unknown): string | null {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : null;
}

/** Argument keys whose values the parsed card already shows verbatim. */
export function workspaceCardArgKeys(
  parsed: ParsedToolWorkspace,
  args: Record<string, unknown>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  const flag = (key: string) => parsed.header?.flags.find((item) => item.key === key)?.value;
  switch (parsed.kind) {
    case "ec-search": {
      const offset = flag("offset");
      for (const key of ["offset", "cursor"]) {
        if (offset !== undefined && scalarText(args[key]) === offset) keys.add(key);
      }
      const file = onlyFilePath(parsed);
      if (file !== null && toolArgPathMatches(args.path, args.root, file)) keys.add("path");
      break;
    }
    case "ec-symbols": {
      const file = onlyFilePath(parsed);
      if (file !== null && toolArgPathMatches(args.path, args.root, file)) keys.add("path");
      const hasDiagnostics = parsed.rows.some(
        (row) => row.kind === "section" && row.text.startsWith("diagnostics"),
      );
      for (const key of ["diagnostics", "include_diagnostics", "includeDiagnostics"]) {
        if (hasDiagnostics && args[key] === true) keys.add(key);
      }
      break;
    }
    case "ec-map": {
      const shown = parsed.header?.label ?? "";
      const hasPath = typeof args.path === "string" && comparablePath(args.path) !== "";
      if (hasPath && toolArgPathMatches(args.path, args.root, shown)) keys.add("path");
      if (!hasPath && toolArgPathMatches(args.root, undefined, shown)) keys.add("root");
      const depth = parsed.header?.flags.find((item) => item.value.startsWith("depth "));
      if (depth && scalarText(args.depth) === depth.value.slice("depth ".length)) {
        keys.add("depth");
      }
      break;
    }
    case "native-search":
    case "native-files": {
      if (parsed.header !== null && scalarText(args.pattern) === parsed.header.label) {
        keys.add("pattern");
      }
      const file = onlyFilePath(parsed);
      if (file !== null && toolArgPathMatches(args.path, undefined, file)) keys.add("path");
      break;
    }
    case "native-tree": {
      const first = parsed.rows[0];
      const shown =
        parsed.header?.label ?? (first?.kind === "tree" && first.depth === 0 ? first.name : "");
      if (toolArgPathMatches(args.path, undefined, shown)) keys.add("path");
      break;
    }
    default:
      break;
  }
  return keys;
}
