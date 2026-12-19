// @effect-diagnostics nodeBuiltinImport:off - Synchronous resolver and parsers
// shared by ReviewVerificationService and completion receipts; callers wrap
// them in Effect where they need services.
// Scoped diff verification for "Verify This Diff". resolveAffectedVerificationPlan
// maps a pinned diff's files to the exact workspace packages, typecheck
// directories, format/lint file lists, and focused test files a check should
// run — using .github/scripts/ci-changes.cjs (the same package discovery and
// test selection CI and `vp run check:changed` use) when the workspace ships
// it, and a generic pnpm/npm workspace fallback when it does not. The
// parse*VerifyDiagnostics functions turn raw process output (UTF-8, UTF-16,
// ANSI-colored) from effect-tsgo/tsc, oxlint, Vitest, and Cargo into
// deterministic VerifyDiagnostic entries with workspace-relative POSIX paths.
// Diagnostics are partitioned against the pinned scope: pre-existing errors in
// untouched files count as outOfScopeErrorCount and never fail a scoped verify.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { normalizeUtf8ProcessOutput } from "@egresscode/shared/shell";

export const MAX_VERIFY_DIAGNOSTICS = 50;

export type VerifyDiagnosticSource = "typecheck" | "lint" | "test" | "cargo" | "verify_cmd";

export type VerifyDiagnosticSeverity = "error" | "warning" | "info";

export interface VerifyDiagnostic {
  readonly id: string;
  readonly source: VerifyDiagnosticSource;
  readonly severity: VerifyDiagnosticSeverity;
  // Workspace-relative POSIX path. Files outside the workspace keep their
  // POSIX-normalized absolute path; file-less diagnostics use "".
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
  readonly code?: string;
  readonly message: string;
}

export interface VerifyDiagnosticsResult {
  // In-scope diagnostics only, sorted and capped at MAX_VERIFY_DIAGNOSTICS.
  readonly diagnostics: ReadonlyArray<VerifyDiagnostic>;
  // Uncapped in-scope counts (these drive pass/fail).
  readonly errorCount: number;
  readonly warningCount: number;
  // Uncapped count of errors in files outside scopedFiles. Zero when
  // scopedFiles is undefined.
  readonly outOfScopeErrorCount: number;
  // In-scope diagnostics before the MAX_VERIFY_DIAGNOSTICS cap.
  readonly totalDiagnostics: number;
  readonly truncated: boolean;
}

export interface VerifyParseInput {
  // Raw child-process output. Buffers are decoded UTF-8/UTF-16 through
  // normalizeUtf8ProcessOutput; strings are used as-is. ANSI escapes are
  // stripped either way.
  readonly output: Uint8Array | string;
  readonly workspaceRoot: string;
  // Workspace-relative (or absolute) files the verify run is scoped to.
  // undefined = every diagnostic is in scope. [] = none are.
  readonly scopedFiles?: ReadonlyArray<string>;
  // Optional cap override (defaults to MAX_VERIFY_DIAGNOSTICS).
  readonly maxDiagnostics?: number;
}

export interface VerificationPlanPackage {
  readonly name: string;
  // Workspace-relative POSIX package directory.
  readonly dir: string;
  readonly hasTest: boolean;
}

export interface VerificationPlan {
  // "ci-changes" when .github/scripts/ci-changes.cjs supplied package
  // discovery and affected-package decisions; "fallback" for the generic
  // workspace scanner used in repos without that script.
  readonly engine: "ci-changes" | "fallback";
  // Normalized workspace-relative POSIX input files (existing or deleted).
  readonly files: ReadonlyArray<string>;
  readonly affectedPackages: ReadonlyArray<VerificationPlanPackage>;
  // Workspace-relative dirs of affectedPackages, for per-package typecheck.
  readonly typecheckDirs: ReadonlyArray<string>;
  // Existing files (any extension) to format-check.
  readonly formatFiles: ReadonlyArray<string>;
  // Existing code files to lint.
  readonly lintFiles: ReadonlyArray<string>;
  // Changed test files plus the test files beside changed sources.
  readonly vitestFiles: ReadonlyArray<string>;
  // Tests under .github/scripts, which CI runs with `node --test`.
  readonly nodeTestFiles: ReadonlyArray<string>;
}

// Path normalization

const toPosix = (value: string): string => value.replaceAll("\\", "/");

const normalizeDriveLetter = (value: string): string =>
  /^[A-Za-z]:/.test(value) ? value[0]!.toLowerCase() + value.slice(1) : value;

const isAbsolutePosixPath = (value: string): boolean =>
  /^[A-Za-z]:\//.test(value) || value.startsWith("/");

const normalizePosixPath = (value: string): string => {
  const segments = value.split("/");
  const out: Array<string> = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0 || out.at(-1) === "..") out.push("..");
      else out.pop();
      continue;
    }
    out.push(segment);
  }
  const prefix = value.startsWith("//") ? "//" : value.startsWith("/") ? "/" : "";
  const joined = out.join("/");
  if (prefix !== "") return joined === "" ? prefix : prefix + joined;
  return joined;
};

/**
 * Normalizes a raw path to a workspace-relative POSIX path, or returns
 * undefined when it resolves outside workspaceRoot. Accepts Windows absolute
 * (`C:\x`, `\\share\x`), POSIX absolute, and relative paths. Drive-letter
 * paths compare case-insensitively against the root.
 */
export const toWorkspaceRelativePosixPath = (
  workspaceRoot: string,
  file: string,
): string | undefined => {
  // NodePath.resolve would drive-anchor a POSIX-style root on Windows
  // ("/home/x" -> "C:\home\x"), so only relative roots go through it.
  const rootInput = toPosix(workspaceRoot.trim());
  const root = normalizePosixPath(
    normalizeDriveLetter(
      isAbsolutePosixPath(rootInput) ? rootInput : toPosix(NodePath.resolve(workspaceRoot)),
    ),
  );
  let value = toPosix(file.trim());
  if (value === "") return undefined;
  // file:///C:/x and file:///home/x diagnostics normalize to plain paths.
  if (value.startsWith("file://")) {
    value = value.slice("file://".length);
    if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
    value = normalizePosixPath(value);
    if (value === "") return undefined;
  }
  if (isAbsolutePosixPath(value)) {
    const candidate = normalizeDriveLetter(normalizePosixPath(value));
    const driveForm = /^[a-z]:\//.test(candidate) && /^[a-z]:\//.test(root);
    const equal = driveForm ? candidate.toLowerCase() === root.toLowerCase() : candidate === root;
    const inside = driveForm
      ? candidate.toLowerCase().startsWith(`${root.toLowerCase()}/`)
      : candidate.startsWith(`${root}/`);
    if (equal) return "";
    if (!inside) return undefined;
    return candidate.slice(root.length + 1);
  }
  const relative = normalizePosixPath(value);
  if (relative === "" || relative === ".." || relative.startsWith("../")) return undefined;
  return relative;
};

/**
 * Normalizes a diagnostic file path: workspace-relative POSIX when inside the
 * root, otherwise the cleaned POSIX form of the input (never a `C:\`
 * backslash path). Empty input stays empty.
 */
export const normalizeDiagnosticFilePath = (workspaceRoot: string, file: string): string => {
  let value = toPosix(file.trim());
  if (value.startsWith("file://")) {
    value = value.slice("file://".length);
    if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
  }
  const relative = toWorkspaceRelativePosixPath(workspaceRoot, value);
  if (relative !== undefined) return relative;
  return normalizeDriveLetter(normalizePosixPath(value));
};

// Output normalization

// CSI sequences, OSC sequences (hyperlinks, titles), and charset selects.
const ANSI_ESCAPE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;:?]*[ -/]*[@-~]|\u001b[()][0-9AB]/g;

const outputLines = (output: Uint8Array | string): Array<string> =>
  normalizeUtf8ProcessOutput(output).replace(ANSI_ESCAPE, "").split(/\r?\n/);

// Diagnostic assembly

interface RawDiagnostic {
  readonly severity: VerifyDiagnosticSeverity;
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
  readonly code?: string;
  readonly message: string;
}

const fnv1a64 = (value: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
};

const finishDiagnostics = (
  source: VerifyDiagnosticSource,
  raw: ReadonlyArray<RawDiagnostic>,
  input: VerifyParseInput,
): VerifyDiagnosticsResult => {
  const scope =
    input.scopedFiles === undefined
      ? undefined
      : new Set(
          input.scopedFiles.flatMap((file) => {
            const relative = toWorkspaceRelativePosixPath(input.workspaceRoot, file);
            return relative === undefined ? [] : [relative];
          }),
        );
  const entries = new Map<string, VerifyDiagnostic>();
  let errorCount = 0;
  let warningCount = 0;
  let outOfScopeErrorCount = 0;
  for (const item of raw) {
    const file = normalizeDiagnosticFilePath(input.workspaceRoot, item.file);
    // File-less diagnostics cannot be matched to the pinned scope; they belong
    // to the command that ran inside it, so they count as in scope.
    const inScope = scope === undefined || file === "" || scope.has(file);
    if (!inScope) {
      if (item.severity === "error") outOfScopeErrorCount += 1;
      continue;
    }
    const base = { file, line: item.line ?? 0, column: item.column ?? 0 };
    const key = [
      base.file,
      base.line,
      base.column,
      item.severity,
      item.code ?? "",
      item.message,
    ].join("\0");
    if (entries.has(key)) continue;
    if (item.severity === "error") errorCount += 1;
    else if (item.severity === "warning") warningCount += 1;
    entries.set(key, {
      id: `vd_${fnv1a64(`${source}\0${key}`)}`,
      source,
      severity: item.severity,
      file: base.file,
      ...(item.line === undefined ? {} : { line: item.line }),
      ...(item.column === undefined ? {} : { column: item.column }),
      ...(item.code === undefined ? {} : { code: item.code }),
      message: item.message,
    });
  }
  const sorted = [...entries.values()].sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      (left.line ?? 0) - (right.line ?? 0) ||
      (left.column ?? 0) - (right.column ?? 0) ||
      (left.code ?? left.severity).localeCompare(right.code ?? right.severity) ||
      left.message.localeCompare(right.message),
  );
  const maxDiagnostics = input.maxDiagnostics ?? MAX_VERIFY_DIAGNOSTICS;
  const limited =
    Number.isFinite(maxDiagnostics) && maxDiagnostics >= 0
      ? sorted.slice(0, maxDiagnostics)
      : sorted;
  return {
    diagnostics: limited,
    errorCount,
    warningCount,
    outOfScopeErrorCount,
    totalDiagnostics: sorted.length,
    truncated: limited.length < sorted.length,
  };
};

const severityOf = (value: string): VerifyDiagnosticSeverity => {
  const lower = value.toLowerCase();
  if (lower === "error" || lower === "failure") return "error";
  if (lower === "warning" || lower === "advice") return "warning";
  return "info";
};

// TypeScript / effect-tsgo / tsc

const TS_PAREN_RE =
  /^(.*)\((\d+),(\d+)\):\s+(error|warning|message|suggestion|info)\s+(TS\d+):\s*(.*)$/;
const TS_COLON_RE =
  /^(.*):(\d+):(\d+)\s*[:-]?\s*(error|warning|message|suggestion|info)\s+(TS\d+):\s*(.*)$/;
const TS_FILELESS_RE = /^\s*(error|warning|message|suggestion|info)\s+(TS\d+):\s*(.*)$/;

interface MatchedTypeScriptDiagnosticLine {
  readonly severityRaw: string;
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
  readonly code: string;
  readonly message: string;
}

const matchTypeScriptDiagnosticLine = (
  plainLine: string,
): MatchedTypeScriptDiagnosticLine | undefined => {
  const paren = TS_PAREN_RE.exec(plainLine);
  const colon = paren === null ? TS_COLON_RE.exec(plainLine) : null;
  if (paren !== null || colon !== null) {
    const match = (paren ?? colon)!;
    return {
      severityRaw: match[4]!,
      file: match[1]!.trim(),
      line: Number(match[2]),
      column: Number(match[3]),
      code: match[5]!,
      message: match[6]!.trim(),
    };
  }
  const fileless = TS_FILELESS_RE.exec(plainLine);
  if (fileless !== null) {
    return {
      severityRaw: fileless[1]!,
      file: "",
      code: fileless[2]!,
      message: fileless[3]!.trim(),
    };
  }
  return undefined;
};

/**
 * Drops TypeScript suggestion lines (for example `suggestion TS377141: ...`)
 * before display clipping or preview extraction, leaving errors, warnings, and
 * informational messages intact.
 */
export const stripTypeScriptSuggestionLines = (text: string): string => {
  if (!text.includes("suggestion") || !text.includes("TS")) return text;
  const lines = text.split(/\r?\n/);
  const kept: Array<string> = [];
  let removed = false;
  for (const line of lines) {
    const match = matchTypeScriptDiagnosticLine(line.replace(ANSI_ESCAPE, ""));
    if (match?.severityRaw === "suggestion") {
      removed = true;
      continue;
    }
    kept.push(line);
  }
  return removed ? kept.join("\n") : text;
};

export const parseTypeScriptVerifyDiagnostics = (
  input: VerifyParseInput,
): VerifyDiagnosticsResult => {
  const raw: Array<RawDiagnostic> = [];
  for (const line of outputLines(input.output)) {
    const match = matchTypeScriptDiagnosticLine(line);
    if (match === undefined || match.severityRaw === "suggestion") continue;
    raw.push({
      severity: severityOf(match.severityRaw),
      file: match.file,
      ...(match.line === undefined ? {} : { line: match.line }),
      ...(match.column === undefined ? {} : { column: match.column }),
      code: match.code,
      message: match.message,
    });
  }
  return finishDiagnostics("typecheck", raw, input);
};

// oxlint / vp lint

const jsonObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const parseJson = (source: string): unknown => {
  try {
    return JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
};

const jsonDiagnostics = (root: unknown): ReadonlyArray<Record<string, unknown>> => {
  let entries: ReadonlyArray<unknown> | undefined;
  if (Array.isArray(root)) {
    entries = root;
  } else {
    const object = jsonObject(root);
    if (object !== undefined) {
      entries = ["diagnostics", "errors", "results", "items"]
        .map((key) => object[key])
        .find((nested): nested is ReadonlyArray<unknown> => Array.isArray(nested));
    }
  }
  if (entries === undefined) return [];
  return entries.flatMap((entry) => {
    const object = jsonObject(entry);
    return object === undefined ? [] : [object];
  });
};

const jsonSpanLocation = (
  entry: Record<string, unknown>,
): { line: number; column?: number } | undefined => {
  const labels: ReadonlyArray<unknown> = Array.isArray(entry.labels) ? entry.labels : [];
  const candidates = [...labels, jsonObject(entry.span), jsonObject(entry.location)].flatMap(
    (label) => {
      const object = jsonObject(label);
      if (object === undefined) return [];
      const span = jsonObject(object.span) ?? object;
      return [span];
    },
  );
  const locations = [...candidates, entry];
  for (const candidate of locations) {
    const start = jsonObject(candidate.start) ?? candidate;
    const line = start.line;
    const column = start.column;
    if (typeof line === "number") {
      return typeof column === "number" ? { line, column } : { line };
    }
  }
  return undefined;
};

const parseOxlintJson = (text: string): ReadonlyArray<RawDiagnostic> | undefined => {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  const entries = jsonDiagnostics(parseJson(trimmed));
  if (entries.length === 0) return undefined;
  return entries.flatMap((entry) => {
    const file = entry.filename ?? entry.filepath ?? entry.file ?? entry.path;
    const message = entry.message;
    if (typeof file !== "string" || typeof message !== "string") return [];
    const location = jsonSpanLocation(entry);
    const code = entry.code ?? entry.rule ?? entry.ruleId;
    return [
      {
        severity: severityOf(typeof entry.severity === "string" ? entry.severity : "error"),
        file,
        ...(location === undefined ? {} : location),
        ...(typeof code === "string" && code !== "" ? { code } : {}),
        message: message.trim(),
      },
    ];
  });
};

export const parseOxlintVerifyDiagnostics = (input: VerifyParseInput): VerifyDiagnosticsResult => {
  const lines = outputLines(input.output);
  const fromJson = parseOxlintJson(lines.join("\n"));
  if (fromJson !== undefined) return finishDiagnostics("lint", fromJson, input);

  const raw: Array<RawDiagnostic> = [];
  let currentFile = "";
  let pending: RawDiagnostic | undefined;
  const flush = () => {
    if (pending !== undefined) raw.push(pending);
    pending = undefined;
  };
  for (const line of lines) {
    if (line.trim() === "") continue;
    // oxlint's fancy reporter: "  × eslint(no-console): message" then
    // "   ╭─[file:line:col]" on the next line(s).
    const fancy = /^\s*([×✗⚠ℹ]|advice|help|note)\s+(.+)$/.exec(line);
    const location = /^[\s╭├╰│]*─\[([^\]]+):(\d+):(\d+)\]/.exec(line);
    if (fancy !== null) {
      flush();
      const marker = fancy[1]!;
      const severity =
        marker === "×" || marker === "✗"
          ? "error"
          : marker === "⚠" || marker === "advice"
            ? "warning"
            : "info";
      // Rules print as either eslint(rule) or namespace/rule before the colon.
      const coded = /^([^\s()]+?\([^()]*\)|[^\s()]+?\/[^\s()]+?):\s*(.*)$/.exec(fancy[2]!);
      pending = {
        severity,
        file: "",
        ...(coded === null ? {} : { code: coded[1] }),
        message: (coded === null ? fancy[2]! : coded[2]!).trim(),
      };
      continue;
    }
    if (location !== null) {
      if (pending !== undefined && pending.file === "") {
        pending = {
          ...pending,
          file: location[1]!,
          line: Number(location[2]),
          column: Number(location[3]),
        };
      }
      continue;
    }
    // eslint-style reporter: a bare file line, then "  10:5  error  msg  rule".
    const stylish = /^\s*(\d+):(\d+)\s+(error|warning|info)\s+(.+)$/.exec(line);
    if (stylish !== null && currentFile !== "") {
      flush();
      const rest = stylish[4]!;
      const ruled = /^(.*?)\s{2,}(\S+)\s*$/.exec(rest);
      raw.push({
        severity: severityOf(stylish[3]!),
        file: currentFile,
        line: Number(stylish[1]),
        column: Number(stylish[2]),
        ...(ruled === null ? {} : { code: ruled[2] }),
        message: (ruled === null ? rest : ruled[1]!).trim(),
      });
      continue;
    }
    if (/^\S.*\.(?:[cm]?[jt]sx?|astro|vue|svelte)\s*$/.test(line)) {
      flush();
      currentFile = line.trim();
    }
  }
  flush();
  return finishDiagnostics("lint", raw, input);
};

// Vitest

const TEST_FILE = /\.(?:test|browser\.test)\.[cm]?[jt]sx?$/;

export const parseVitestVerifyDiagnostics = (input: VerifyParseInput): VerifyDiagnosticsResult => {
  const raw: Array<RawDiagnostic> = [];
  let current: RawDiagnostic | undefined;
  let currentIndex = -1;
  for (const line of outputLines(input.output)) {
    const failed =
      /^\s*(?:FAIL|✗|×)\s+(.+?\.(?:test|browser\.test)\.[cm]?[jt]sx?)\s*(?:>\s*(.*))?$/.exec(line);
    if (failed !== null) {
      const name = failed[2]?.trim();
      const entry: RawDiagnostic = {
        severity: "error",
        file: failed[1]!.trim(),
        message: name === undefined || name === "" ? "test failed" : name,
      };
      raw.push(entry);
      current = entry;
      currentIndex = raw.length - 1;
      continue;
    }
    const errorLine =
      /^\s*((?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Serialized\s+\w+\s*Error|Unhandled Rejection|Unhandled Error|Error)\s*:\s*.*)$/.exec(
        line,
      );
    if (errorLine !== null) {
      const text = errorLine[1]!.trim();
      if (current === undefined || /^Unhandled/.test(text)) {
        const entry: RawDiagnostic = { severity: "error", file: "", message: text };
        raw.push(entry);
        current = entry;
        currentIndex = raw.length - 1;
      } else if (currentIndex >= 0) {
        const prior = raw[currentIndex]!;
        raw[currentIndex] = {
          ...prior,
          message: prior.message === "" ? text : `${text}; ${prior.message}`,
        };
        current = raw[currentIndex];
      }
      continue;
    }
    const stack =
      /^\s*❯\s+(.+?):(\d+):(\d+)\s*$/.exec(line) ??
      /^\s*at\s+.+?\(?([^\s()]+):(\d+):(\d+)\)?\s*$/.exec(line);
    if (stack !== null && current !== undefined && current.line === undefined) {
      const file = stack[1]!.trim();
      if (TEST_FILE.test(file) || current.file === "") {
        raw[currentIndex] = {
          ...current,
          file: current.file === "" ? file : current.file,
          line: Number(stack[2]),
          column: Number(stack[3]),
        };
        current = raw[currentIndex];
      }
    }
  }
  return finishDiagnostics("test", raw, input);
};

// Cargo / rustc

const parseCargoJsonLines = (lines: ReadonlyArray<string>): Array<RawDiagnostic> =>
  lines.flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return [];
    const event = jsonObject(parseJson(trimmed));
    if (event?.reason !== "compiler-message") return [];
    const message = jsonObject(event.message);
    if (
      message === undefined ||
      typeof message.message !== "string" ||
      typeof message.level !== "string" ||
      !Array.isArray(message.spans)
    )
      return [];
    const code = jsonObject(message.code)?.code;
    const level = message.level;
    const text = message.message.replace(/\s+/g, " ").trim();
    return message.spans.flatMap((span) => {
      const object = jsonObject(span);
      if (object?.is_primary !== true || typeof object.file_name !== "string") return [];
      return [
        {
          severity: severityOf(level),
          file: object.file_name,
          ...(typeof object.line_start === "number" ? { line: object.line_start } : {}),
          ...(typeof object.column_start === "number" ? { column: object.column_start } : {}),
          ...(typeof code === "string" ? { code } : {}),
          message: text,
        } satisfies RawDiagnostic,
      ];
    });
  });

export const parseCargoVerifyDiagnostics = (input: VerifyParseInput): VerifyDiagnosticsResult => {
  const lines = outputLines(input.output);
  const raw = parseCargoJsonLines(lines);
  let currentIndex = -1;
  for (const line of lines) {
    const header = /^(error|warning|help|note|failure-note)(\[[^\]]+\])?:\s+(.*)$/.exec(
      line.trim(),
    );
    if (header !== null) {
      raw.push({
        severity: severityOf(header[1]!),
        file: "",
        ...(header[2] === undefined ? {} : { code: header[2].slice(1, -1) }),
        message: header[3]!.trim(),
      });
      currentIndex = raw.length - 1;
      continue;
    }
    const location = /^\s*-->\s+(.+?):(\d+):(\d+)\s*$/.exec(line);
    if (location !== null && currentIndex >= 0 && raw[currentIndex]!.file === "") {
      raw[currentIndex] = {
        ...raw[currentIndex]!,
        file: location[1]!.trim(),
        line: Number(location[2]),
        column: Number(location[3]),
      };
    }
  }
  return finishDiagnostics("cargo", raw, input);
};

// Affected-package & gate plan resolver

const requireHere = NodeModule.createRequire(import.meta.url);

const CI_CHANGES_PATH = NodePath.join(".github", "scripts", "ci-changes.cjs");

const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
const TYPECHECK_RELEVANT_FILE =
  /(?:\.[cm]?[jt]sx?|\.astro|(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|package\.json))$/i;
const DIRECT_TYPECHECK_INERT_DIR =
  /^(?:docs|\.(?:agents|cursor|vscode|devcontainer|macroscope|repos))(?:\/|$)/;
const TEST = /\.test\.[cm]?[jt]sx?$/;
const NODE_TEST = /^\.github\/scripts\//;

// Mirrors check-changed.ts: docs can select the tests that read them, and the
// context budget test runs whenever the server package is affected.
const docReaderTests = (files: ReadonlyArray<string>): ReadonlyArray<string> =>
  files.includes("docs/user/ec-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

interface WorkspacePackageEntry {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
}

interface CiChangesModule {
  readonly readWorkspace: () => Array<WorkspacePackageEntry>;
  readonly decide: (
    files: ReadonlyArray<string> | null,
    packages: Array<WorkspacePackageEntry>,
    full: boolean,
  ) => { readonly affected: Array<string> };
}

const loadCiChanges = (workspaceRoot: string): CiChangesModule | undefined => {
  const scriptPath = NodePath.join(workspaceRoot, CI_CHANGES_PATH);
  if (!NodeFS.existsSync(scriptPath)) return undefined;
  try {
    return requireHere(scriptPath) as CiChangesModule;
  } catch {
    return undefined;
  }
};

const GENERIC_INERT = [/^docs\//, /^[^/]+\.md$/, /^LICENSE$/];

const readManifest = (manifestPath: string): Record<string, unknown> | undefined => {
  try {
    return jsonObject(parseJson(NodeFS.readFileSync(manifestPath, "utf8")));
  } catch {
    return undefined;
  }
};

const manifestObject = (manifest: Record<string, unknown>, key: string) =>
  jsonObject(manifest[key]) ?? {};

// Fallback package discovery for workspaces without .github/scripts/ci-changes.cjs:
// pnpm-workspace.yaml `packages:` globs or package.json `workspaces`, one level
// of `*` expansion, with the same {name, dir, hasTest, deps} shape ci-changes
// produces.
const readWorkspaceFallback = (workspaceRoot: string): Array<WorkspacePackageEntry> => {
  const patterns: Array<string> = [];
  const pnpmWorkspace = NodePath.join(workspaceRoot, "pnpm-workspace.yaml");
  let inPackages = false;
  if (NodeFS.existsSync(pnpmWorkspace)) {
    for (const line of NodeFS.readFileSync(pnpmWorkspace, "utf8").split("\n")) {
      if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
      const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
      if (entry) patterns.push(entry[1]!);
    }
  }
  if (patterns.length === 0) {
    const manifest = readManifest(NodePath.join(workspaceRoot, "package.json"));
    if (manifest !== undefined) {
      const workspaces = manifest.workspaces;
      const nested = jsonObject(workspaces)?.packages;
      const listed: ReadonlyArray<unknown> = Array.isArray(workspaces)
        ? workspaces
        : Array.isArray(nested)
          ? nested
          : [];
      for (const pattern of listed) {
        if (typeof pattern === "string" && !pattern.startsWith("!")) patterns.push(pattern);
      }
    }
  }
  const dirs = patterns.flatMap((pattern) => {
    const cleaned = toPosix(pattern).replace(/\/+$/, "");
    if (!cleaned.endsWith("/*")) return [cleaned];
    const parent = cleaned.slice(0, -2);
    const absolute = NodePath.join(workspaceRoot, parent);
    if (!NodeFS.existsSync(absolute)) return [];
    return NodeFS.readdirSync(absolute, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`);
  });
  const packages: Array<WorkspacePackageEntry> = [];
  for (const dir of dirs) {
    const manifest = readManifest(NodePath.join(workspaceRoot, dir, "package.json"));
    if (manifest === undefined) continue;
    const name = manifest.name;
    if (typeof name !== "string") continue;
    const deps = {
      ...manifestObject(manifest, "dependencies"),
      ...manifestObject(manifest, "devDependencies"),
      ...manifestObject(manifest, "peerDependencies"),
    };
    packages.push({
      name,
      dir: normalizePosixPath(dir),
      hasTest: typeof manifestObject(manifest, "scripts").test === "string",
      deps: Object.keys(deps).filter((dep) => String(deps[dep]).startsWith("workspace:")),
    });
  }
  return packages;
};

// Generic equivalent of ci-changes' decide(): an inert change affects nothing,
// a manifest or unrecognized path affects everything, and package changes pull
// in their workspace dependents.
const decideFallback = (
  files: ReadonlyArray<string>,
  packages: ReadonlyArray<WorkspacePackageEntry>,
): Array<string> => {
  const affected = new Set<string>();
  let everything = false;
  for (const file of files) {
    if (GENERIC_INERT.some((pattern) => pattern.test(file))) continue;
    if (NodePath.posix.basename(file) === "package.json") {
      everything = true;
      continue;
    }
    const owner = packages
      .filter((pkg) => file.startsWith(`${pkg.dir}/`))
      .sort((left, right) => right.dir.length - left.dir.length)[0];
    if (owner === undefined) everything = true;
    else affected.add(owner.name);
  }
  if (everything) return packages.map((pkg) => pkg.name).sort();
  let grew = true;
  while (grew) {
    grew = false;
    for (const pkg of packages) {
      if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
        affected.add(pkg.name);
        grew = true;
      }
    }
  }
  return [...affected].sort();
};

const isFile = (absolute: string): boolean => {
  try {
    return NodeFS.statSync(absolute).isFile();
  } catch {
    return false;
  }
};

const isDirectory = (absolute: string): boolean => {
  try {
    return NodeFS.statSync(absolute).isDirectory();
  } catch {
    return false;
  }
};

const readWorkspacePackages = (workspaceRoot: string): ReadonlyArray<WorkspacePackageEntry> => {
  const ci = loadCiChanges(workspaceRoot);
  if (ci !== undefined) {
    try {
      return ci.readWorkspace();
    } catch {
      return readWorkspaceFallback(workspaceRoot);
    }
  }
  return readWorkspaceFallback(workspaceRoot);
};

const SAFELY_SCOPED_DOCS_FILE = /\.mdx?$/i;
const SAFELY_SCOPED_TEST_FILE =
  /(?:^|\/)[^/]+\.(?:(?:browser|logic)\.)?(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * Matches markdown docs and unit/spec test files whose typecheck impact stays
 * inside their direct owning package (or none for docs).
 */
export const isDocsOrTestOnlyFile = (file: string): boolean => {
  const normalized = toPosix(file.trim());
  if (normalized === "" || normalized.endsWith("/")) return false;
  return SAFELY_SCOPED_DOCS_FILE.test(normalized) || SAFELY_SCOPED_TEST_FILE.test(normalized);
};

/**
 * Resolves only the direct owning workspace package directories for scoped
 * typecheck (no reverse-dependent fan-out); returns `[]` for inert files.
 */
export const resolveDirectTypecheckDirs = (
  workspaceRoot: string,
  files: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const normalized = [
    ...new Set(
      files.flatMap((file) => {
        const relative = toWorkspaceRelativePosixPath(workspaceRoot, file);
        return relative === undefined || relative === "" ? [] : [relative];
      }),
    ),
  ].sort();

  if (normalized.length === 0) return [];

  const packages = readWorkspacePackages(workspaceRoot).map((pkg) => ({
    ...pkg,
    dir: normalizePosixPath(toPosix(pkg.dir)),
  }));

  const dirs = new Set<string>();
  for (const file of normalized) {
    const absolute = NodePath.join(workspaceRoot, ...file.split("/"));
    const directoryTarget = isDirectory(absolute);
    if (!directoryTarget && !TYPECHECK_RELEVANT_FILE.test(file)) {
      continue;
    }
    const owner = packages
      .filter((pkg) => pkg.dir !== "" && (file === pkg.dir || file.startsWith(`${pkg.dir}/`)))
      .sort((left, right) => right.dir.length - left.dir.length)[0];
    if (owner !== undefined) {
      dirs.add(owner.dir);
    } else if (!DIRECT_TYPECHECK_INERT_DIR.test(file)) {
      dirs.add(".");
    }
  }

  return [...dirs].sort();
};

/**
 * Resolves the verification gates for a scoped set of changed files: the
 * affected workspace packages (and the directories to typecheck), the files to
 * format and lint, and the focused test files — matching the package
 * discovery and test selection `vp run check:changed` and CI use.
 */
export const resolveAffectedVerificationPlan = (
  workspaceRoot: string,
  files: ReadonlyArray<string>,
): VerificationPlan => {
  const normalized = [
    ...new Set(
      files.flatMap((file) => {
        const relative = toWorkspaceRelativePosixPath(workspaceRoot, file);
        return relative === undefined || relative === "" ? [] : [relative];
      }),
    ),
  ].sort();

  const ci = loadCiChanges(workspaceRoot);
  let packages: Array<WorkspacePackageEntry>;
  let affected: Array<string>;
  let engine: VerificationPlan["engine"];
  if (ci !== undefined) {
    packages = ci.readWorkspace();
    affected = ci.decide(normalized, packages, false).affected;
    engine = "ci-changes";
  } else {
    packages = readWorkspaceFallback(workspaceRoot);
    affected = decideFallback(normalized, packages);
    engine = "fallback";
  }

  const affectedSet = new Set(affected);
  const affectedPackages = packages
    .filter((pkg) => affectedSet.has(pkg.name))
    .map(({ name, dir, hasTest }) => ({ name, dir, hasTest }))
    .sort((left, right) => left.name.localeCompare(right.name));

  const present = normalized.filter((file) =>
    isFile(NodePath.join(workspaceRoot, ...file.split("/"))),
  );
  const code = present.filter((file) => CODE.test(file));

  // Changed test files, and the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx, foo.logic.test.ts), mirroring
  // check-changed.ts exactly.
  const tests = new Set(code.filter((file) => TEST.test(file)));
  for (const file of code) {
    const separator = file.lastIndexOf("/");
    const dir = separator === -1 ? "" : file.slice(0, separator);
    const basename = separator === -1 ? file : file.slice(separator + 1);
    const prefix = `${basename.replace(CODE, "")}.`;
    const absolute = dir === "" ? workspaceRoot : NodePath.join(workspaceRoot, ...dir.split("/"));
    let entries: Array<string>;
    try {
      entries = NodeFS.readdirSync(absolute);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith(prefix) && TEST.test(entry)) {
        tests.add(dir === "" ? entry : `${dir}/${entry}`);
      }
    }
  }
  if (engine === "ci-changes") {
    for (const test of docReaderTests(normalized)) {
      if (isFile(NodePath.join(workspaceRoot, ...test.split("/")))) tests.add(test);
    }
    // It reads files other than the ones beside it, so no changed file selects it.
    const contextBudget = "apps/server/src/provider/AgentContextBudget.test.ts";
    if (
      affected.includes("ec") &&
      isFile(NodePath.join(workspaceRoot, ...contextBudget.split("/")))
    ) {
      tests.add(contextBudget);
    }
  }

  const allTests = [...tests].sort();
  return {
    engine,
    files: normalized,
    affectedPackages,
    typecheckDirs: affectedPackages.map((pkg) => pkg.dir),
    formatFiles: present,
    lintFiles: code,
    vitestFiles: allTests.filter((file) => !NODE_TEST.test(file)),
    nodeTestFiles: allTests.filter((file) => NODE_TEST.test(file)),
  };
};
