import {
  CandidateReceipt,
  ReviewDiagnosticItem,
  ReviewVerifyCheckResult,
  ReviewVerifyDiffResult,
} from "@egresscode/contracts";
import { unwrapMcpWrapperToolCall } from "@egresscode/shared/ecMcpToolPresentation";
import * as Schema from "effect/Schema";

import { parseJson } from "./jsonText.ts";
import { isEcVerifyDiffToolCall, type ToolIdentity } from "./toolDiff.ts";
import { toolWorkspaceResultSettled, type ToolWorkspaceResultState } from "./toolWorkspace.ts";

export type VerifyDiffStatus = "passed" | "failed" | "cancelled" | "incomplete";

export interface ParsedToolVerifyDiff {
  readonly status: VerifyDiffStatus;
  /** False when the overall status was cut off and is inferred from the surviving checks. */
  readonly statusKnown: boolean;
  readonly durationMs: number | null;
  readonly checks: ReadonlyArray<ReviewVerifyCheckResult>;
  readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
  /** The server trimmed logs or diagnostics to fit the inline limit. */
  readonly truncated: boolean;
  /** A provider dropped the start of the output, so earlier checks may be missing. */
  readonly earlierOutputTruncated: boolean;
  /** The surviving end of a check log whose check record was cut off. */
  readonly partialLog: string | null;
  readonly receiptId: string | null;
  readonly baseRef: string | null;
  readonly scopedOnly: boolean;
}

const MAX_PARSE_CHARS = 128 * 1024;
const MAX_UNWRAP_DEPTH = 8;
const MAX_DECODE_LEVELS = 3;
const EARLIER_TRUNCATED = /^\s*\[Earlier output truncated\]\s*/;

const isResult = Schema.is(ReviewVerifyDiffResult);
const isCheck = Schema.is(ReviewVerifyCheckResult);
const isDiagnostic = Schema.is(ReviewDiagnosticItem);
const isCandidateReceipt = Schema.is(CandidateReceipt);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapResult(value: unknown, depth: number): ReviewVerifyDiffResult | null {
  if (depth > MAX_UNWRAP_DEPTH) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^[[{]/.test(trimmed) ? unwrapResult(parseJson(trimmed), depth + 1) : null;
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const result = unwrapResult(block, depth + 1);
      if (result) return result;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  if (isResult(value)) return value;
  for (const key of ["structuredContent", "result", "content", "text"]) {
    if (key in value) {
      const result = unwrapResult(value[key], depth + 1);
      if (result) return result;
    }
  }
  return null;
}

interface ScanEntry {
  readonly closer: "}" | "]";
  readonly end: number;
  readonly depth: number;
  readonly parent: ScanEntry | null;
  start: number | null;
  readonly children: ScanEntry[];
}

interface BackwardScan {
  readonly root: ScanEntry;
  /** Depth-1 text with nested containers replaced by `0`. */
  readonly skeleton: string;
  /** End of a string that started before the cut, and the container holding it. */
  readonly leadingString: { readonly end: number; readonly owner: ScanEntry | null } | null;
}

function escapedByBackslashes(text: string, index: number): boolean {
  let count = 0;
  for (let at = index - 1; at >= 0 && text[at] === "\\"; at--) count++;
  return count % 2 === 1;
}

/**
 * Scans JSON whose start was cut off from the end, where string boundaries are certain.
 * Containers closed before the cut are complete; ones still open at the cut stay partial.
 */
function scanBackward(text: string): BackwardScan | null {
  const stack: ScanEntry[] = [];
  const skeleton: string[] = [];
  let root: ScanEntry | null = null;
  let stringEnd: number | null = null;
  for (let index = text.length - 1; index >= 0; index--) {
    const char = text[index];
    if (stringEnd !== null) {
      if (stack.length === 1) skeleton.push(char ?? "");
      if (char === '"' && !escapedByBackslashes(text, index)) stringEnd = null;
      continue;
    }
    if (char === "}" || char === "]") {
      const parent = stack.at(-1) ?? null;
      if (parent === null && root !== null) return null;
      const entry: ScanEntry = {
        closer: char,
        end: index,
        depth: stack.length + 1,
        parent,
        start: null,
        children: [],
      };
      parent?.children.push(entry);
      root ??= entry;
      if (stack.length === 1) skeleton.push("0");
      stack.push(entry);
      if (stack.length === 1) skeleton.push(char);
      continue;
    }
    if (char === "{" || char === "[") {
      const entry = stack.pop();
      if (!entry || entry.closer !== (char === "{" ? "}" : "]")) return null;
      entry.start = index;
      if (stack.length === 0) skeleton.push(char);
      continue;
    }
    if (root === null || stack.length === 0) {
      if (/\s/.test(char ?? "")) continue;
      return null;
    }
    if (char === '"') stringEnd = index;
    if (stack.length === 1) skeleton.push(char ?? "");
  }
  if (root === null) return null;
  return {
    root,
    skeleton: skeleton.reverse().join(""),
    leadingString: stringEnd === null ? null : { end: stringEnd, owner: stack.at(-1) ?? null },
  };
}

/** Decodes JSON string content that may start inside an escape sequence. */
function decodeStringFragment(content: string): string | null {
  for (let skip = 0; skip <= 6 && skip < content.length; skip++) {
    const decoded = parseJson('"' + content.slice(skip) + '"');
    if (typeof decoded === "string") return decoded;
  }
  return null;
}

function keyBefore(text: string, start: number): string | null {
  return /"([A-Za-z]+)"\s*:\s*$/.exec(text.slice(Math.max(0, start - 40), start))?.[1] ?? null;
}

/**
 * Reads a top-level field from the scan skeleton, where nested containers are `0`. A key may
 * open the skeleton when the cut landed right before it, since its quotes are unescaped.
 */
function topLevelValue(skeleton: string, key: string, value: string): string | null {
  const pattern = new RegExp(`(?:^|[{,])\\s*"${key}"\\s*:\\s*(${value})\\s*(?=[,}])`);
  return pattern.exec(skeleton)?.[1] ?? null;
}

function parseEntry(text: string, entry: ScanEntry): unknown {
  return entry.start === null ? undefined : parseJson(text.slice(entry.start, entry.end + 1));
}

interface RecoveredFragment {
  readonly status: ReviewVerifyDiffResult["status"] | null;
  readonly checks: ReadonlyArray<ReviewVerifyCheckResult>;
  readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
  readonly truncated: boolean;
  readonly partialLog: string | null;
  readonly receiptId: string | null;
}

function recoverFragment(text: string, scan: BackwardScan): RecoveredFragment | null {
  if (scan.root.closer !== "}") return null;
  const checks: ReviewVerifyCheckResult[] = [];
  const diagnostics: ReviewDiagnosticItem[] = [];
  let receiptId: string | null = null;
  let partialChecks: ScanEntry | null = null;
  // Children were collected from the end, so reverse them back into document order.
  const fields = [...scan.root.children].reverse();
  for (const [index, field] of fields.entries()) {
    const key = field.start === null ? null : keyBefore(text, field.start);
    if (key === "candidateReceipt") {
      const receipt = parseEntry(text, field);
      if (isCandidateReceipt(receipt)) receiptId = receipt.id;
      continue;
    }
    if (field.closer !== "]" || (key !== null && key !== "checks" && key !== "diagnostics")) {
      continue;
    }
    let sawCheck = false;
    for (const record of [...field.children].reverse()) {
      const value = parseEntry(text, record);
      if (key !== "diagnostics" && isCheck(value)) {
        checks.push(value);
        sawCheck = true;
      } else if (key !== "checks" && isDiagnostic(value)) {
        diagnostics.push(value);
      }
    }
    const nextStart = fields[index + 1]?.start ?? null;
    const diagnosticsNext = nextStart !== null && keyBefore(text, nextStart) === "diagnostics";
    if (key === null && (sawCheck || diagnosticsNext)) partialChecks = field;
  }
  // The run's own fields follow `status`, so a status without them belongs to some other object.
  const resultShaped =
    topLevelValue(scan.skeleton, "checks", "0") !== null &&
    topLevelValue(scan.skeleton, "diagnostics", "0") !== null &&
    topLevelValue(scan.skeleton, "truncated", "true|false") !== null;
  const status = resultShaped
    ? topLevelValue(scan.skeleton, "status", '"(?:passed|failed|cancelled)"')?.slice(1, -1)
    : undefined;
  const truncated = topLevelValue(scan.skeleton, "truncated", "true|false") === "true";
  // A check's log is its last field, so a string cut off right before that check closes is a log.
  const owner = scan.leadingString?.owner;
  const partialLog =
    scan.leadingString &&
    owner?.parent === partialChecks &&
    partialChecks !== null &&
    owner.closer === "}" &&
    /^"\s*}/.test(text.slice(scan.leadingString.end))
      ? decodeStringFragment(text.slice(0, scan.leadingString.end))
      : null;
  if (checks.length === 0 && diagnostics.length === 0 && status === undefined) return null;
  return {
    status: (status as ReviewVerifyDiffResult["status"] | undefined) ?? null,
    checks,
    diagnostics,
    truncated,
    partialLog: partialLog?.trim() ? partialLog : null,
    receiptId,
  };
}

/** Recovers records from output whose start a provider cut off, possibly inside text envelopes. */
function recoverTail(text: string): RecoveredFragment | null {
  let fragment = text;
  for (let level = 0; level <= MAX_DECODE_LEVELS; level++) {
    const scan = scanBackward(fragment);
    if (scan === null) return null;
    const recovered = recoverFragment(fragment, scan);
    if (recovered) return recovered;
    // Only a string that ends the whole fragment is a text envelope; never decode a log.
    if (
      scan.leadingString === null ||
      !/^"\s*[}\]\s]*$/.test(fragment.slice(scan.leadingString.end))
    ) {
      return null;
    }
    const decoded = decodeStringFragment(fragment.slice(0, scan.leadingString.end));
    if (decoded === null) return null;
    fragment = decoded;
  }
  return null;
}

function inferStatus(fragment: RecoveredFragment): VerifyDiffStatus {
  if (
    fragment.checks.some((check) => check.status === "failed") ||
    fragment.diagnostics.some((diagnostic) => diagnostic.severity === "error")
  ) {
    return "failed";
  }
  return fragment.checks.some((check) => check.status === "cancelled") ? "cancelled" : "incomplete";
}

function runDurationMs(result: ReviewVerifyDiffResult): number | null {
  const duration = Date.parse(result.completedAt) - Date.parse(result.startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

function callArgs(identity: ToolIdentity) {
  const args = unwrapMcpWrapperToolCall(identity)?.argumentsRecord ?? identity.args;
  const record = isRecord(args) ? args : {};
  return {
    baseRef:
      typeof record.baseRef === "string" && record.baseRef.trim() ? record.baseRef.trim() : null,
    scopedOnly: record.scopedOnly === true,
  };
}

/**
 * Card model for `ec_verify_diff` output. Output cut off by a provider keeps only the records
 * that fully survive, and never reports a pass it cannot see.
 */
export function parseToolVerifyDiffOutput(
  output: string,
  identity: ToolIdentity,
): ParsedToolVerifyDiff | null {
  if (!isEcVerifyDiffToolCall(identity) || output.length > MAX_PARSE_CHARS) return null;
  const earlierOutputTruncated = EARLIER_TRUNCATED.test(output);
  const text = output.replace(EARLIER_TRUNCATED, "").trim();
  if (!text) return null;
  const args = callArgs(identity);
  const result = unwrapResult(text, 0);
  if (result) {
    return {
      status: result.status,
      statusKnown: true,
      durationMs: runDurationMs(result),
      checks: result.checks,
      diagnostics: result.diagnostics,
      truncated: result.truncated,
      earlierOutputTruncated,
      partialLog: null,
      receiptId: result.candidateReceipt?.id ?? null,
      ...args,
    };
  }
  if (!earlierOutputTruncated) return null;
  const fragment = recoverTail(text);
  if (fragment === null) return null;
  return {
    status: fragment.status ?? inferStatus(fragment),
    statusKnown: fragment.status !== null,
    durationMs: null,
    checks: fragment.checks,
    diagnostics: fragment.diagnostics,
    truncated: fragment.truncated,
    earlierOutputTruncated,
    partialLog: fragment.partialLog,
    receiptId: fragment.receiptId,
    ...args,
  };
}

export function parseToolVerifyDiffResult(
  input: ToolIdentity & ToolWorkspaceResultState & { readonly output: string | null | undefined },
): ParsedToolVerifyDiff | null {
  return input.output && toolWorkspaceResultSettled(input)
    ? parseToolVerifyDiffOutput(input.output, input)
    : null;
}

/** Arguments the card shows itself, so the argument table can drop them. */
export function verifyDiffCardArgKeys(
  parsed: ParsedToolVerifyDiff,
  args: Readonly<Record<string, unknown>>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  if (parsed.baseRef !== null && typeof args.baseRef === "string") keys.add("baseRef");
  if (parsed.scopedOnly && args.scopedOnly === true) keys.add("scopedOnly");
  return keys;
}

const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * Pairs records with React keys. Untrusted output can repeat a check source or diagnostic id,
 * so a repeat gets its occurrence number instead of colliding.
 */
export function withUniqueKeys<T>(
  items: ReadonlyArray<T>,
  keyOf: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = keyOf(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, item };
  });
}

/** Shortens a full commit SHA like `git log --oneline`; branch and tag names stay whole. */
export function verifyDiffBaseRefLabel(baseRef: string): string {
  return FULL_COMMIT_SHA.test(baseRef) ? baseRef.slice(0, 12) : baseRef;
}
