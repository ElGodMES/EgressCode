import type { ReviewVerifyDiffResult } from "@egresscode/contracts";
import type { ForbiddenDiffViolation } from "./forbiddenDiffPatterns.ts";

export const MAX_LOG_TAIL_CHARS = 4_000;

export type VerificationDiffFinding =
  | ForbiddenDiffViolation
  | {
      readonly file: string;
      readonly line?: never;
      readonly rule: "diff_evidence_incomplete";
      readonly message: string;
    };

export const jsonUtf8Bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

export function prefixByCodeUnits(text: string, limit: number): string {
  const splitPair = (text.codePointAt(limit - 1) ?? 0) > 0xffff;
  return text.slice(0, splitPair ? limit - 1 : limit);
}

export function suffixByCodeUnits(text: string, limit: number): string {
  const start = Math.max(0, text.length - limit);
  const splitPair = (text.codePointAt(start - 1) ?? 0) > 0xffff;
  return text.slice(splitPair ? start + 1 : start);
}

export function diffFindingLogTail(
  findings: ReadonlyArray<VerificationDiffFinding>,
  previous = "",
): string {
  let tail = "";
  for (let index = findings.length - 1; index >= 0; index--) {
    const { file, line, rule, message } = findings[index]!;
    const location = line === undefined ? "" : `:${line}`;
    const separator = index > 0 || previous.length > 0 ? "\n" : "";
    for (const part of [message, ` [${rule}] `, location, file, separator]) {
      const remaining = MAX_LOG_TAIL_CHARS - tail.length;
      if (part.length >= remaining) return suffixByCodeUnits(part, remaining) + tail;
      tail = part + tail;
    }
  }
  return suffixByCodeUnits(previous, MAX_LOG_TAIL_CHARS - tail.length) + tail;
}

/** Budget for the escaped string contents, excluding the two JSON quotes. */
export function fitJsonPrefix(text: string, budget: number, marker: string): string {
  if (text.length <= budget && jsonUtf8Bytes(text) - 2 <= budget) return text;
  const suffix = jsonUtf8Bytes(marker) - 2 <= budget ? marker : "";
  let low = 0;
  let high = Math.min(text.length, budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonUtf8Bytes(prefixByCodeUnits(text, mid) + suffix) - 2 <= budget) low = mid;
    else high = mid - 1;
  }
  return prefixByCodeUnits(text, low) + suffix;
}

export function fitVerifyDiffResult(
  result: ReviewVerifyDiffResult,
  capBytes: number,
): ReviewVerifyDiffResult | undefined {
  if (
    result.checks.every((check) => (check.logTail?.length ?? 0) <= capBytes) &&
    jsonUtf8Bytes(result) <= capBytes
  )
    return result;

  const summaries = result.checks.map(({ logTail: _, ...summary }) => summary);
  const diagnostics: Array<ReviewVerifyDiffResult["diagnostics"][number]> = [];
  const minimum = { ...result, checks: summaries, diagnostics, truncated: true };
  let remaining = capBytes - jsonUtf8Bytes(minimum);
  if (remaining < 0) return undefined;

  const withTails = (length: number) =>
    result.checks.map((check) =>
      check.logTail === undefined
        ? check
        : { ...check, logTail: suffixByCodeUnits(check.logTail, length) },
    );
  const summaryBytes = jsonUtf8Bytes(summaries);
  // Leave room for both structured diagnostics and the last lines of the checks that produced them.
  const boundedChecks = withTails(capBytes);
  const logBytes = jsonUtf8Bytes(boundedChecks) - summaryBytes;
  const logReserve = Math.min(logBytes, Math.floor(remaining / 2));
  for (const diagnostic of result.diagnostics) {
    const bytes = jsonUtf8Bytes(diagnostic) + Number(diagnostics.length > 0);
    if (bytes <= remaining - logReserve) {
      diagnostics.push(diagnostic);
      remaining -= bytes;
    }
  }

  if (logBytes <= remaining) return { ...minimum, checks: boundedChecks };

  let low = 1;
  let high = remaining;
  let checks: ReviewVerifyDiffResult["checks"] = summaries;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = withTails(mid);
    if (jsonUtf8Bytes(candidate) - summaryBytes <= remaining) {
      checks = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { ...minimum, checks };
}
