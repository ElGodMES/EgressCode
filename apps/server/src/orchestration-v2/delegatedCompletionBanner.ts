import {
  canRetrieveFullTaskReportViaTaskStatus,
  CODEX_MESSAGE_REFERENCE_MIN_BYTES,
  formatCodexTaskReportReference,
  isCodexDriver,
} from "./codexMessageReferences.ts";

const MARKER = "[truncated; call task_status for the full result]";
const OMITTED = "[summary omitted; call task_status for the full result]";
const FOOTER = "Some summaries were shortened; call task_status with a taskId for the full result.";

const MAX_EXCERPT_CHARS = 2500;
const MAX_CONTENT_CHARS = MAX_EXCERPT_CHARS - 1 - MARKER.length;
const MAX_CHECKS_DISPLAYED = 6;
const VERDICT_PREFIX = /^(?:PASS|FAIL)\b/;

export interface DelegatedCompletionBannerReceiptCheck {
  readonly source: string;
  readonly passed: boolean;
  readonly exitCode?: number | undefined;
  readonly errorCount?: number | undefined;
  readonly summary?: string | undefined;
}

export interface DelegatedCompletionBannerEvidence {
  readonly receiptStatus: "passed" | "failed" | "partial" | "none" | "invalid";
  readonly checks?: ReadonlyArray<DelegatedCompletionBannerReceiptCheck> | undefined;
}

export interface DelegatedCompletionBannerTask {
  title: string;
  taskId: string;
  role?: string | undefined;
  checklistItemId?: string | undefined;
  status: string;
  receipt?: string | undefined;
  evidence?: DelegatedCompletionBannerEvidence | undefined;
  threadLink: string;
  summary: string;
  taskStatusRetrievable?: boolean | undefined;
  taskStatusReceipt?: unknown;
  taskStatusLatestTerminalSummary?: string | null | undefined;
  taskStatusResult?: { readonly summary?: string | null } | undefined;
}

export interface DelegatedCompletionBannerOptions {
  inlineCapBytes?: number | undefined;
  driver?: string | undefined;
  codexReferenceMinBytes?: number | undefined;
  codexTaskStatusSafeBytes?: number | undefined;
  codexTaskStatusInlineCapBytes?: number | undefined;
}

const textEncoder = new TextEncoder();
const utf8Bytes = (text: string): number => textEncoder.encode(text).length;
const OMITTED_BYTES = utf8Bytes(OMITTED);

const normalizeSummary = (summary: string): string =>
  summary.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");

const isReviewRole = (role?: string): boolean => (role ?? "").toLowerCase().includes("review");

const getFirstLine = (summary: string): string => {
  const idx = summary.indexOf("\n");
  return idx === -1 ? summary : summary.slice(0, idx);
};

const sliceSafe = (text: string, maxUnits: number): string => {
  if (maxUnits <= 0 || text.length === 0) return "";
  if (maxUnits >= text.length) return text;
  let slice = text.slice(0, maxUnits);
  const last = slice.charCodeAt(slice.length - 1);
  if (last >= 0xd800 && last <= 0xdbff && maxUnits < text.length) {
    slice = slice.slice(0, -1);
  }
  return slice;
};

const capFirstLine = (summary: string, max: number): string => {
  const idx = summary.indexOf("\n");
  if (idx === -1) return sliceSafe(summary, max);
  return sliceSafe(summary, Math.min(max, idx)) + summary.slice(idx);
};

const trimToUtf8Bytes = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0 || text.length === 0) return "";
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    end += cp > 0xffff ? 2 : 1;
  }
  return text.slice(0, end);
};

type PrefixDetailLevel = "full" | "verification_only" | "identity_only";

const formatPassedCheckGroup = (
  checks: ReadonlyArray<DelegatedCompletionBannerReceiptCheck>,
): string => {
  const counts = new Map<string, number>();
  for (const check of checks) {
    counts.set(check.source, (counts.get(check.source) ?? 0) + 1);
  }
  const entries = [...counts.entries()];
  const shown = entries
    .slice(0, MAX_CHECKS_DISPLAYED)
    .map(([source, count]) => (count > 1 ? `${source} (${count} passed)` : source));
  if (entries.length > MAX_CHECKS_DISPLAYED) {
    shown.push(`+${entries.length - MAX_CHECKS_DISPLAYED} more`);
  }
  return shown.join(", ");
};

const formatFailedCheckGroup = (
  checks: ReadonlyArray<DelegatedCompletionBannerReceiptCheck>,
): string => {
  const shown = checks
    .slice(0, MAX_CHECKS_DISPLAYED)
    .map(
      (check) => `${check.source} (exit=${check.exitCode ?? "?"}, err=${check.errorCount ?? "?"})`,
    );
  if (checks.length > MAX_CHECKS_DISPLAYED) {
    shown.push(`+${checks.length - MAX_CHECKS_DISPLAYED} more`);
  }
  return shown.join(", ");
};

const buildEvidenceLines = (
  task: DelegatedCompletionBannerTask,
  level: PrefixDetailLevel,
): ReadonlyArray<string> => {
  if (level === "identity_only" || task.evidence === undefined) return [];
  const { receiptStatus, checks = [] } = task.evidence;
  const passedChecks: Array<DelegatedCompletionBannerReceiptCheck> = [];
  const failedChecks: Array<DelegatedCompletionBannerReceiptCheck> = [];
  for (const check of checks) {
    const source = check.source.replace(/[\r\n]+/g, " ").trim();
    if (source.length === 0) continue;
    const normalized = { ...check, source };
    const isPassed =
      normalized.passed &&
      (normalized.exitCode === undefined || normalized.exitCode === 0) &&
      (normalized.errorCount === undefined || normalized.errorCount === 0);
    if (isPassed) {
      passedChecks.push(normalized);
    } else {
      failedChecks.push(normalized);
    }
  }

  const reviewRole = isReviewRole(task.role);
  const taskFailedOrCancelled = task.status === "failed" || task.status === "cancelled";
  const childStatusPhrase = task.status === "failed" ? "failure" : `${task.status} status`;
  let verificationLine: string;
  let nextActionLine: string;

  if (receiptStatus === "invalid") {
    verificationLine = "Verification: unknown (receipt invalid or mismatched).";
    nextActionLine = taskFailedOrCancelled
      ? `Next action: Inspect child ${childStatusPhrase} and verify missing evidence before retrying or accepting.`
      : reviewRole
        ? "Next action: Read the reviewer verdict and verify missing evidence before accepting."
        : "Next action: Verify missing evidence before accepting or continuing.";
  } else if (receiptStatus === "none") {
    verificationLine = "Verification: unknown (no completion receipt recorded).";
    nextActionLine = taskFailedOrCancelled
      ? `Next action: Inspect child ${childStatusPhrase} and verify missing evidence before retrying or accepting.`
      : reviewRole
        ? "Next action: Read the reviewer verdict (no completion receipt recorded)."
        : "Next action: Verify missing evidence before accepting or continuing.";
  } else if (failedChecks.length > 0 || receiptStatus === "failed") {
    if (failedChecks.length > 0) {
      const passedTail =
        passedChecks.length > 0 ? `; passed: ${formatPassedCheckGroup(passedChecks)}` : "";
      verificationLine = `Verification: failed: ${formatFailedCheckGroup(failedChecks)}${passedTail}.`;
      const uniqueFailedSources = [...new Set(failedChecks.map((c) => c.source))];
      const failedNames = uniqueFailedSources.slice(0, MAX_CHECKS_DISPLAYED);
      if (uniqueFailedSources.length > MAX_CHECKS_DISPLAYED) {
        failedNames.push(`+${uniqueFailedSources.length - MAX_CHECKS_DISPLAYED} more`);
      }
      nextActionLine = reviewRole
        ? `Next action: Read the reviewer verdict and inspect failed check (${failedNames.join(", ")}) before proceeding.`
        : taskFailedOrCancelled
          ? `Next action: Inspect child ${childStatusPhrase}, fix failed check (${failedNames.join(", ")}), and re-verify.`
          : `Next action: Fix failed check (${failedNames.join(", ")}) and re-verify.`;
    } else if (passedChecks.length > 0) {
      verificationLine = `Verification: failed (receipt status failed; passed: ${formatPassedCheckGroup(passedChecks)}).`;
      nextActionLine = reviewRole
        ? `Next action: Read the reviewer verdict and inspect ${taskFailedOrCancelled ? `child ${childStatusPhrase}` : "failed receipt"} before proceeding.`
        : taskFailedOrCancelled
          ? `Next action: Inspect child ${childStatusPhrase} and re-verify before accepting.`
          : "Next action: Inspect failure and run verification before accepting.";
    } else {
      verificationLine = "Verification: failed (receipt status failed; no checks recorded).";
      nextActionLine = reviewRole
        ? `Next action: Read the reviewer verdict and inspect ${taskFailedOrCancelled ? `child ${childStatusPhrase}` : "failed receipt"} before proceeding.`
        : taskFailedOrCancelled
          ? `Next action: Inspect child ${childStatusPhrase} and run verification before accepting.`
          : "Next action: Inspect failure and run verification before accepting.";
    }
  } else if (receiptStatus === "partial") {
    verificationLine =
      passedChecks.length > 0
        ? `Verification: partial: passed: ${formatPassedCheckGroup(passedChecks)} (other edits unverified).`
        : "Verification: partial (no verification checks recorded on receipt).";
    nextActionLine = taskFailedOrCancelled
      ? `Next action: Inspect child ${childStatusPhrase} and verify missing evidence before retrying or accepting.`
      : reviewRole
        ? "Next action: Read the reviewer verdict (receipt partial; checks separate from verdict)."
        : "Next action: Verify missing evidence before accepting or continuing.";
  } else if (task.status !== "completed") {
    verificationLine =
      passedChecks.length > 0
        ? `Verification: passed checks: ${formatPassedCheckGroup(passedChecks)} (task status=${task.status}).`
        : `Verification: unknown (no verification checks recorded on receipt; task status=${task.status}).`;
    nextActionLine = `Next action: Inspect non-completed task status (${task.status}) before accepting.`;
  } else if (reviewRole) {
    verificationLine =
      passedChecks.length > 0
        ? `Verification: checks passed: ${formatPassedCheckGroup(passedChecks)} (verdict separate from checks).`
        : "Verification: no checks recorded on receipt (verdict separate from checks).";
    nextActionLine = "Next action: Read the reviewer verdict.";
  } else if (passedChecks.length === 0) {
    verificationLine = "Verification: unknown (no verification checks recorded on receipt).";
    nextActionLine = "Next action: Verify missing evidence before accepting or continuing.";
  } else {
    verificationLine = `Verification: passed: ${formatPassedCheckGroup(passedChecks)}.`;
    nextActionLine = "Next action: Review passed candidate.";
  }

  return level === "verification_only" ? [verificationLine] : [verificationLine, nextActionLine];
};

const buildPrefix = (task: DelegatedCompletionBannerTask, level: PrefixDetailLevel): string => {
  const role = task.role?.trim() || "unknown";
  const checklistItemId = task.checklistItemId?.trim();
  const checklistPart = checklistItemId ? `checklistItemId: ${checklistItemId}; ` : "";
  const receipt = task.receipt?.trim() || "none";
  return [
    `Delegated task "${task.title}" finished. taskId: ${task.taskId}; role: ${role}; ${checklistPart}status: ${task.status}; receipt: ${receipt}.`,
    `Thread: ${task.threadLink}`,
    ...buildEvidenceLines(task, level),
    "Summary:",
  ].join("\n");
};

export function formatDelegatedCompletionBanner(
  tasks: ReadonlyArray<DelegatedCompletionBannerTask>,
  options?: DelegatedCompletionBannerOptions,
): string {
  const cap = Math.max(0, Math.min(options?.inlineCapBytes ?? 16000, 16000));

  let verdictCapped = false;
  const normalized = tasks.map((task) => {
    let s = normalizeSummary(task.summary);
    if (isReviewRole(task.role)) {
      const firstLine = getFirstLine(s);
      if (VERDICT_PREFIX.test(firstLine) && firstLine.length > 200) {
        const capped = capFirstLine(s, 200);
        if (capped !== s) {
          verdictCapped = true;
          s = capped;
        }
      }
    }
    return s;
  });

  const buildBanner = (
    activePrefixes: ReadonlyArray<string>,
    excerpts: ReadonlyArray<string>,
    shortened: boolean,
  ): string => {
    const blocks = tasks.map((_, i) => `${activePrefixes[i]!}\n${excerpts[i]!}`);
    const joined = blocks.join("\n\n");
    return shortened ? `${joined}\n\n${FOOTER}` : joined;
  };

  const isShortened = (excerpts: ReadonlyArray<string>): boolean => {
    if (verdictCapped) return true;
    return excerpts.some((ex, i) => ex !== normalized[i]!);
  };

  let prefixes = tasks.map((task) => buildPrefix(task, "full"));
  const normalizedBytes = normalized.map(utf8Bytes);
  const codexMode = isCodexDriver(options?.driver);
  const codexMinBytes = options?.codexReferenceMinBytes ?? CODEX_MESSAGE_REFERENCE_MIN_BYTES;
  const codexReferences: Array<string | undefined> = tasks.map((task, i) => {
    if (!codexMode || task.taskStatusRetrievable !== true) return undefined;
    const summaryBytes = utf8Bytes(task.summary);
    if (summaryBytes <= codexMinBytes) return undefined;
    if (
      !canRetrieveFullTaskReportViaTaskStatus({
        driver: options?.driver,
        taskId: task.taskId,
        summary: task.summary,
        inlineCapBytes: options?.codexTaskStatusInlineCapBytes,
        safeBytes: options?.codexTaskStatusSafeBytes,
        receipt: task.taskStatusReceipt,
        latestTerminalSummary: task.taskStatusLatestTerminalSummary,
        taskStatusResult: task.taskStatusResult,
      })
    ) {
      return undefined;
    }
    const ref = formatCodexTaskReportReference({ taskId: task.taskId, summaryBytes });
    const summary = normalized[i]!;
    const firstLine = isReviewRole(task.role) ? getFirstLine(summary) : "";
    const candidate =
      firstLine.length > 0 && VERDICT_PREFIX.test(firstLine) ? `${firstLine}\n${ref}` : ref;
    return utf8Bytes(candidate) < summaryBytes ? candidate : undefined;
  });

  const cappedSummaries = normalized.map((summary, i) => {
    const codexRef = codexReferences[i];
    if (codexRef !== undefined) return codexRef;
    if (summary.length <= MAX_EXCERPT_CHARS) return summary;
    const content = sliceSafe(summary, MAX_CONTENT_CHARS);
    return `${content}\n${MARKER}`;
  });
  const initialBanner = buildBanner(prefixes, cappedSummaries, isShortened(cappedSummaries));
  if (utf8Bytes(initialBanner) <= cap) {
    return initialBanner;
  }

  const minExcerpts = tasks.map((task, i) => {
    const codexRef = codexReferences[i];
    if (codexRef !== undefined) return codexRef;
    const s = normalized[i]!;
    if (isReviewRole(task.role)) {
      const firstLine = getFirstLine(s);
      if (VERDICT_PREFIX.test(firstLine)) return firstLine;
    }
    if (s.length <= MAX_EXCERPT_CHARS && normalizedBytes[i]! <= OMITTED_BYTES) {
      return s;
    }
    return OMITTED;
  });

  const minChars = tasks.map((task, i) => {
    if (isReviewRole(task.role)) {
      const firstLine = getFirstLine(normalized[i]!);
      if (VERDICT_PREFIX.test(firstLine)) return firstLine.length;
    }
    return 0;
  });

  const minShortened = isShortened(minExcerpts);
  if (
    tasks.some((task) => task.evidence !== undefined) &&
    utf8Bytes(buildBanner(prefixes, minExcerpts, minShortened)) > cap
  ) {
    const verificationOnly = tasks.map((task) => buildPrefix(task, "verification_only"));
    if (utf8Bytes(buildBanner(verificationOnly, minExcerpts, minShortened)) <= cap) {
      prefixes = verificationOnly;
    } else {
      prefixes = tasks.map((task) => buildPrefix(task, "identity_only"));
    }
  }

  let bestExcerpts: string[] = minExcerpts.slice();
  const minBanner = buildBanner(prefixes, minExcerpts, minShortened);
  const minBannerBytes = utf8Bytes(minBanner);
  const canUpgrade = minBannerBytes < cap;

  if (canUpgrade) {
    let low = 1;
    let high = MAX_EXCERPT_CHARS;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const ex = tasks.map((_, i) => {
        const codexRef = codexReferences[i];
        if (codexRef !== undefined) return codexRef;
        const summary = normalized[i]!;
        if (minExcerpts[i] === summary) return summary;
        const L = summary.length;
        if (mid >= L) return summary;
        if (mid < minChars[i]!) return minExcerpts[i]!;
        const content = sliceSafe(summary, Math.min(mid, MAX_CONTENT_CHARS));
        if (content.length === 0) return minExcerpts[i]!;
        return `${content}\n${MARKER}`;
      });
      const banner = buildBanner(prefixes, ex, isShortened(ex));
      if (utf8Bytes(banner) <= cap) {
        bestExcerpts = ex;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
  }

  let banner = buildBanner(prefixes, bestExcerpts, isShortened(bestExcerpts));

  if (utf8Bytes(banner) > cap) {
    banner = trimToUtf8Bytes(banner, cap);
  }

  return banner;
}
