import type {
  EnvironmentId,
  ProviderConsumeResetCreditInput,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
  UsageLimitsReport,
  UsageProviderKind,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";
import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  collectLimitAccounts,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  DEVIN_RATE_LIMIT_WINDOW_ID,
  type LimitAccount,
  type LimitPool,
  type LimitPresentations,
  parseUsageLimitResetAtMs,
  providersWithLimits,
  type ResetCreditChoice,
  resetCountdown,
  resolveDevinUsageLimitVisibility,
  usageLimitProviderKind,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg("Overall", { $context: "usage limit covering the whole plan" }),
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(
  id: string,
  pool: LimitPool,
  resolve: MFunctionType = mFallback,
) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

const DEVIN_DAILY_WINDOW_ID = "devin-daily";
const DEVIN_WEEKLY_WINDOW_ID = "devin-weekly";

const DEVIN_PLAN_WINDOW_COPY = {
  daily: msg("Daily", { $context: "daily usage limit window" }),
  weekly: msg("Weekly", { $context: "weekly usage limit window" }),
} as const;

const DEVIN_PLAN_QUOTA_UNAVAILABLE = msg("Plan quota unavailable.");

const DEVIN_USAGE_WINDOW_COPY = {
  limited: {
    label: msg("Rate limit"),
    description: msg("Requests are blocked until the limit resets."),
  },
  active: {
    label: msg("Rate limit"),
    description: msg("Requests are not currently rate limited."),
  },
};

function isDevinPlanWindow(window: Pick<ServerProviderUsageWindow, "id">): boolean {
  return window.id === DEVIN_DAILY_WINDOW_ID || window.id === DEVIN_WEEKLY_WINDOW_ID;
}

const EMAIL_TOKEN_PATTERN = /[^\s@<>()[\],;:"']+@[^\s@<>()[\],;:"']+/g;

function extractEmailToken(value: string): string | null {
  const match = value.match(/[^\s@<>()[\],;:"']+@[^\s@<>()[\],;:"']+/);
  if (match) return match[0];
  return value.includes("@") ? value.trim() : null;
}

/** @public */
export function emailInitials(value: string): string {
  const token = extractEmailToken(value) ?? value.trim();
  const [local = "", domain = ""] = token.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

/** @public */
export function sanitizeDevinLabelPart(raw: string | null | undefined, fallback = ""): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return fallback;
  if (trimmed.includes("@")) return emailInitials(trimmed) || fallback;
  return trimmed;
}

/** @public */
export function sanitizeDevinContextLabel(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  const sanitized = trimmed
    .split(" · ")
    .map((part) => sanitizeDevinLabelPart(part))
    .filter((part) => part.length > 0);
  return sanitized.length > 0 ? sanitized.join(" · ") : null;
}

/** @public */
export function sanitizeUsageLimitNotice(text: string): string {
  return text.replace(EMAIL_TOKEN_PATTERN, (token) => {
    const match = token.match(/^(.*?)([.!?]+)$/);
    const raw = match ? match[1]! : token;
    const trailing = match ? match[2]! : "";
    return `${emailInitials(raw)}${trailing}`;
  });
}

const REDACTED_FILENAME_PLACEHOLDER = "••••••";

function encodeIdentityComponent(value: string): string {
  return value.replaceAll("%", "%25").replaceAll(":", "%3A");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAmbiguousBareStem(stem: string): boolean {
  return (
    stem.length < 4 ||
    /^\d+$/.test(stem) ||
    /^[A-Za-z]+$/.test(stem) ||
    /^[A-Za-z0-9]{1,5}$/.test(stem)
  );
}

/** @public */
export function createDevinNoticeSanitizer(
  accountIds: readonly string[],
): (text: string) => string {
  const directPatterns = new Set<string>();
  const contextualPatterns = new Set<string>();
  for (const rawId of accountIds) {
    const trimmed = rawId.trim();
    if (!trimmed) continue;
    const decoded = decodeIdentityComponent(trimmed);
    const variants = new Set([
      trimmed,
      decoded,
      encodeIdentityComponent(decoded),
      encodeIdentityComponent(trimmed),
    ]);
    for (const variant of variants) {
      if (!variant) continue;
      if (/\.json$/i.test(variant)) {
        directPatterns.add(variant);
        const stem = variant.replace(/\.json$/i, "");
        if (stem && !(stem.includes("@") && !stem.includes(" · "))) {
          if (isAmbiguousBareStem(stem)) contextualPatterns.add(stem);
          else directPatterns.add(stem);
        }
        continue;
      }
      if (variant.includes("@") && !variant.includes(" · ")) continue;
      if (isAmbiguousBareStem(variant)) contextualPatterns.add(variant);
      else directPatterns.add(variant);
    }
  }
  if (directPatterns.size === 0 && contextualPatterns.size === 0) {
    return sanitizeUsageLimitNotice;
  }

  const directRe =
    directPatterns.size > 0
      ? new RegExp(
          `(?<![A-Za-z0-9_-])(?:${[...directPatterns]
            .sort((left, right) => right.length - left.length)
            .map(escapeRegExp)
            .join("|")})(?![A-Za-z0-9_-])`,
          "gi",
        )
      : null;

  const ctxAlts =
    contextualPatterns.size > 0
      ? [...contextualPatterns]
          .sort((left, right) => right.length - left.length)
          .map(escapeRegExp)
          .join("|")
      : null;
  const quotedCtxRe = ctxAlts ? new RegExp(`(['"\`])(?:${ctxAlts})\\1`, "gi") : null;
  const pathCtxRe = ctxAlts
    ? new RegExp(`([/\\\\])(?:${ctxAlts})(?=[/\\\\]|(?![A-Za-z0-9_-]))`, "gi")
    : null;
  const keywordCtxRe = ctxAlts
    ? new RegExp(
        `(\\b(?:file|path|credential|credentials|profile|account)\\s*[:=]\\s*)(?:${ctxAlts})(?![A-Za-z0-9_-])`,
        "gi",
      )
    : null;
  const verbCtxRe = ctxAlts
    ? new RegExp(
        `(\\b(?:reading|opening|loading|parsing)\\s+)(?:${ctxAlts})(?=[.!?,;:\\)]|\\s+\\(|$)`,
        "gi",
      )
    : null;

  return (text: string) => {
    let sanitized = text;
    if (directRe) sanitized = sanitized.replace(directRe, REDACTED_FILENAME_PLACEHOLDER);
    if (quotedCtxRe)
      sanitized = sanitized.replace(quotedCtxRe, `$1${REDACTED_FILENAME_PLACEHOLDER}$1`);
    if (pathCtxRe) sanitized = sanitized.replace(pathCtxRe, `$1${REDACTED_FILENAME_PLACEHOLDER}`);
    if (keywordCtxRe) {
      sanitized = sanitized.replace(keywordCtxRe, `$1${REDACTED_FILENAME_PLACEHOLDER}`);
    }
    if (verbCtxRe) sanitized = sanitized.replace(verbCtxRe, `$1${REDACTED_FILENAME_PLACEHOLDER}`);
    return sanitizeUsageLimitNotice(sanitized);
  };
}

function extractReportLinkedAccountIds(
  account: Pick<UsageLimitsReport["accounts"][number], "id" | "label" | "instanceId">,
): readonly string[] {
  if (account.instanceId) return [];
  const rawId = account.id.trim();
  if (!rawId) return [];
  const hasDevinPrefix = /^devin:/i.test(rawId);
  const rawParts = rawId.split(":");
  const normalized = hasDevinPrefix ? rawId.replace(/^devin:/i, "") : rawId;
  const parts = normalized.split(":");
  const extracted = new Set<string>();
  const addExtracted = (value: string) => {
    if (!value) return;
    extracted.add(value);
    const decoded = decodeIdentityComponent(value);
    if (decoded) extracted.add(decoded);
  };

  const labelTokens = account.label.trim().split(" · ");
  if (rawParts.length >= 2 && labelTokens.length > 0) {
    const colonSpans: Array<{ readonly raw: string; readonly decoded: string }> = [];
    const seenSpanKeys = new Set<string>();
    const addSpan = (raw: string) => {
      if (!raw || seenSpanKeys.has(raw)) return;
      seenSpanKeys.add(raw);
      colonSpans.push({ raw, decoded: decodeIdentityComponent(raw) });
    };
    const spanSources = hasDevinPrefix && parts.length >= 2 ? [parts, rawParts] : [rawParts];
    for (const sourceParts of spanSources) {
      for (let start = 1; start < sourceParts.length; start += 1) {
        let joined = "";
        for (let end = start; end < sourceParts.length; end += 1) {
          joined = end === start ? sourceParts[end]! : `${joined}:${sourceParts[end]!}`;
          addSpan(joined);
        }
      }
    }
    for (let start = 0; start < labelTokens.length; start += 1) {
      const candidate = labelTokens.slice(start).join(" · ").trim().toLowerCase();
      if (!candidate) continue;
      const matchesCandidate = (span: { readonly raw: string; readonly decoded: string }) => {
        const rawLower = span.raw.toLowerCase();
        const decodedLower = span.decoded.toLowerCase();
        return (
          rawLower === candidate ||
          decodedLower === candidate ||
          rawLower.replace(/\.json$/i, "") === candidate ||
          decodedLower.replace(/\.json$/i, "") === candidate
        );
      };
      const matched =
        colonSpans.find((span) => /\.json$/i.test(span.raw) && matchesCandidate(span)) ??
        colonSpans.find(matchesCandidate);
      if (matched) {
        addExtracted(matched.raw);
        break;
      }
    }
  }

  if (extracted.size === 0) {
    if (hasDevinPrefix && parts[0] && /\.json$/i.test(parts[0])) {
      addExtracted(parts[0]);
    } else {
      const jsonIndex = parts.findIndex((part, index) => index >= 1 && /\.json$/i.test(part));
      if (jsonIndex >= 1) {
        const candidate =
          hasDevinPrefix && jsonIndex >= 2
            ? parts[jsonIndex]!
            : jsonIndex === 1
              ? parts[1]!
              : parts.slice(1, jsonIndex + 1).join(":");
        if (candidate) addExtracted(candidate);
      } else if (parts.length >= 2 && parts[1]) {
        addExtracted(parts[1]);
      } else if (hasDevinPrefix && parts.length === 1 && parts[0]) {
        addExtracted(parts[0]);
      } else if (/\.json$/i.test(normalized)) {
        addExtracted(normalized);
      }
    }
  }
  return [...extracted];
}

function collectSourcesLinkedDevinAccountIds(
  sources: UsageLimitSourceSnapshots | undefined,
): readonly string[] {
  if (!sources || sources.length === 0) return [];
  const ids = new Set<string>();
  for (const source of sources) {
    for (const account of source.accounts) {
      const kind = usageLimitProviderKind(
        account.driver,
        account.usageLimits.windows,
        undefined,
        account.usageProviderKind,
      );
      if (kind === "devin" && account.id.trim().length > 0) ids.add(account.id);
    }
  }
  return [...ids];
}

/** @public */
export function devinReportNoticeSanitizer(
  report: UsageLimitsReport,
  sources?: UsageLimitSourceSnapshots,
): (text: string) => string {
  return devinSourcesNoticeSanitizer(sources, report);
}

/** @public */
export function devinSourcesNoticeSanitizer(
  sources: UsageLimitSourceSnapshots | undefined,
  report?: UsageLimitsReport | null,
): (text: string) => string {
  const ids = [...collectSourcesLinkedDevinAccountIds(sources)];
  if (report) {
    for (const account of report.accounts) {
      const kind = usageLimitProviderKind(
        account.driver,
        account.limits.windows,
        account.instanceId,
        account.usageProviderKind,
      );
      if (kind === "devin") ids.push(...extractReportLinkedAccountIds(account));
    }
  }
  return createDevinNoticeSanitizer(ids);
}

/** @public */
export function devinPresentationNoticeSanitizer(
  presentations: LimitPresentations,
): (text: string) => string {
  const ids: string[] = [];
  for (const presentation of presentations.values()) {
    ids.push(...collectSourcesLinkedDevinAccountIds(presentation.serverConfig?.usageLimitSources));
  }
  return createDevinNoticeSanitizer(ids);
}

/** @public */
export function keyedUsageLimitNotices(
  notices: readonly string[],
  sanitize: boolean | ((text: string) => string) = false,
): ReadonlyArray<{ readonly key: string; readonly text: string }> {
  const seen = new Map<string, number>();
  const sanitizer =
    typeof sanitize === "function" ? sanitize : sanitize ? sanitizeUsageLimitNotice : null;
  return notices.map((raw) => {
    const count = (seen.get(raw) ?? 0) + 1;
    seen.set(raw, count);
    return {
      key: count === 1 ? raw : `${raw}\0${count}`,
      text: sanitizer ? sanitizer(raw) : raw,
    };
  });
}

function devinAccountEmail(account: LimitAccount): string | undefined {
  if (account.email) return account.email;
  const displayName = account.displayName?.trim();
  return displayName && displayName.includes("@") ? displayName : undefined;
}

function devinAccountSafeDisplayName(account: LimitAccount): string | null {
  const displayName = account.displayName?.trim();
  if (!displayName || displayName.includes("@")) return null;
  if (account.environments.length === 0) return null;
  if (
    account.redeem &&
    "instanceId" in account.redeem.input &&
    displayName === String(account.redeem.input.instanceId)
  ) {
    return null;
  }
  return displayName;
}

function devinPoolAccountBaseLabel(account: LimitAccount): string {
  const displayName = devinAccountSafeDisplayName(account);
  if (displayName) return displayName;
  const email = devinAccountEmail(account);
  if (email) return emailInitials(email) || "Devin";
  return "Devin";
}

interface AllocationEntry {
  readonly identityKey: string;
  readonly baseLabel: string;
  readonly conflictForms?: ((alias: string) => readonly string[]) | undefined;
  readonly reserveForms?: ((alias: string) => readonly string[]) | undefined;
  readonly strippedSuffix?: string | undefined;
}

function entryConflictForms(entry: AllocationEntry, alias: string): readonly string[] {
  return entry.conflictForms ? entry.conflictForms(alias) : [alias];
}

function entryReserveForms(entry: AllocationEntry, alias: string): readonly string[] {
  return entry.reserveForms ? entry.reserveForms(alias) : entryConflictForms(entry, alias);
}

function allocateDeterministicLabels(entries: readonly AllocationEntry[]): {
  readonly labels: ReadonlyMap<string, string>;
  readonly skippedReserved: ReadonlySet<string>;
} {
  const ownersByForm = new Map<string, Set<string>>();
  const reserved = new Set<string>();
  for (const entry of entries) {
    for (const form of entryReserveForms(entry, entry.baseLabel)) {
      reserved.add(form);
    }
    if (entry.strippedSuffix) reserved.add(entry.strippedSuffix);
    for (const form of entryConflictForms(entry, entry.baseLabel)) {
      const owners = ownersByForm.get(form);
      if (owners) owners.add(entry.identityKey);
      else ownersByForm.set(form, new Set([entry.identityKey]));
    }
  }
  const conflictingKeys = new Set<string>();
  for (const owners of ownersByForm.values()) {
    if (owners.size > 1) {
      for (const key of owners) conflictingKeys.add(key);
    }
  }

  const labels = new Map<string, string>();
  const skippedReserved = new Set<string>();
  const conflictingEntries: AllocationEntry[] = [];
  for (const entry of entries) {
    if (conflictingKeys.has(entry.identityKey)) {
      conflictingEntries.push(entry);
    } else {
      labels.set(entry.identityKey, entry.baseLabel);
    }
  }

  conflictingEntries.sort((left, right) =>
    left.identityKey < right.identityKey ? -1 : left.identityKey > right.identityKey ? 1 : 0,
  );
  for (const entry of conflictingEntries) {
    let suffix = 1;
    let candidate = `${entry.baseLabel} (${suffix})`;
    let candidateForms = entryReserveForms(entry, candidate);
    while (candidateForms.some((form) => reserved.has(form))) {
      for (const form of candidateForms) {
        if (reserved.has(form)) skippedReserved.add(form);
      }
      suffix += 1;
      candidate = `${entry.baseLabel} (${suffix})`;
      candidateForms = entryReserveForms(entry, candidate);
    }
    for (const form of candidateForms) {
      reserved.add(form);
    }
    labels.set(entry.identityKey, candidate);
  }
  return { labels, skippedReserved };
}

/** @public */
export function devinPoolAccountLabels(
  accounts: readonly LimitAccount[],
  presentations?: LimitPresentations,
  now?: number,
): ReadonlyMap<string, string> {
  if (presentations !== undefined) {
    return collectDevinDisplayIdentities(presentations, mFallback, now, accounts).accountLabels;
  }
  const uniqueByKey = new Map<string, LimitAccount>();
  for (const account of accounts) {
    if (!uniqueByKey.has(account.key)) uniqueByKey.set(account.key, account);
  }
  return allocateDeterministicLabels(
    [...uniqueByKey.entries()].map(([identityKey, account]) => ({
      identityKey,
      baseLabel: devinPoolAccountBaseLabel(account),
    })),
  ).labels;
}

function decodeIdentityComponent(value: string): string {
  return value.replace(/%(?:25|3A)/g, (token) => (token === "%25" ? "%" : ":"));
}

function linkedAccountIdStems(accountId: string): ReadonlySet<string> {
  const rawId = accountId.trim();
  const stems = new Set<string>();
  const addSingle = (value: string) => {
    if (!value) return;
    // Preserve standalone email labels so they stay behind the redacted toggle.
    if (value.includes("@") && !value.includes(" · ")) return;
    stems.add(value.toLowerCase());
    const withoutJson = value.replace(/\.json$/i, "");
    if (withoutJson && (!withoutJson.includes("@") || withoutJson.includes(" · "))) {
      stems.add(withoutJson.toLowerCase());
    }
  };
  const addValue = (part: string) => {
    addSingle(part);
    const trimmed = part.trim();
    if (trimmed !== part) addSingle(trimmed);
  };
  const addComponent = (part: string) => {
    addValue(part);
    const decoded = decodeIdentityComponent(part);
    if (decoded !== part) addValue(decoded);
  };
  const addSuffixSpans = (candidateId: string) => {
    addComponent(candidateId);
    const firstColon = candidateId.indexOf(":");
    if (firstColon < 0) return;
    const suffix = candidateId.slice(firstColon + 1);
    addComponent(suffix);
    const parts = suffix.split(":");
    for (let start = 0; start < parts.length; start += 1) {
      let joined = "";
      for (let end = start; end < parts.length; end += 1) {
        joined = end === start ? parts[end]! : `${joined}:${parts[end]!}`;
        addComponent(joined);
      }
    }
  };
  addSuffixSpans(rawId);
  const stripped = rawId.replace(/^devin:/i, "");
  if (stripped !== rawId) addSuffixSpans(stripped);
  return stems;
}

/** @public */
export interface DevinComposerSummarySegment {
  readonly key: string;
  readonly text: string;
  readonly redacted: boolean;
}

/** @public */
export interface DevinComposerSummary {
  readonly segments: ReadonlyArray<DevinComposerSummarySegment>;
  readonly suffix: string | null;
}

const REDACTED_COMPOSER_SEGMENT_KEY = "••••••@••••••";

function devinComposerBaseLabel(segments: ReadonlyArray<DevinComposerSummarySegment>): string {
  if (segments.length === 0) return "Devin";
  return [
    "Devin",
    ...segments.map((segment) => (segment.redacted ? REDACTED_COMPOSER_SEGMENT_KEY : segment.text)),
  ].join(" · ");
}

/** @public */
export function devinComposerSummarySegments(
  account: UsageLimitsReport["accounts"][number],
): ReadonlyArray<DevinComposerSummarySegment> {
  if (account.instanceId) {
    const raw = account.displayName?.trim() ?? "";
    if (!raw || raw.toLowerCase() === "devin" || raw === String(account.instanceId)) {
      return [];
    }
    return [{ key: raw, text: raw, redacted: raw.includes("@") }];
  }
  const idStems = linkedAccountIdStems(account.id);
  const label = account.label.trim();
  if (!label) return [];
  const rawTokens = label.split(" · ");
  let remainingTokens = rawTokens;
  // Strip the longest trailing composite filename/stem match before splitting remaining context.
  for (let start = 0; start < rawTokens.length; start += 1) {
    const candidate = rawTokens.slice(start).join(" · ");
    if (idStems.has(candidate.toLowerCase()) || idStems.has(candidate.trim().toLowerCase())) {
      remainingTokens = rawTokens.slice(0, start);
      break;
    }
  }
  const segments: Array<{
    readonly key: string;
    readonly text: string;
    readonly redacted: boolean;
  }> = [];
  const seen = new Map<string, number>();
  const push = (text: string, redacted: boolean) => {
    const count = (seen.get(text) ?? 0) + 1;
    seen.set(text, count);
    segments.push({ key: count === 1 ? text : `${text}\0${count}`, text, redacted });
  };
  for (const rawPart of remainingTokens) {
    const part = rawPart.trim();
    if (!part) continue;
    if (part.includes("@")) {
      push(part, true);
      continue;
    }
    const lower = part.toLowerCase();
    if (lower === "devin" || lower.endsWith(".json")) {
      continue;
    }
    push(part, false);
  }
  return segments;
}

/** @public */
export function devinComposerSummaries(
  report: UsageLimitsReport,
): ReadonlyMap<string, DevinComposerSummary> {
  const entries: Array<{
    readonly accountId: string;
    readonly segments: ReadonlyArray<DevinComposerSummarySegment>;
    readonly baseLabel: string;
  }> = [];
  const seenAccountIds = new Set<string>();
  for (const account of report.accounts) {
    const kind = usageLimitProviderKind(
      account.driver,
      account.limits.windows,
      account.instanceId,
      account.usageProviderKind,
    );
    if (kind !== "devin" || seenAccountIds.has(account.id)) continue;
    seenAccountIds.add(account.id);
    const segments = devinComposerSummarySegments(account);
    entries.push({
      accountId: account.id,
      segments,
      baseLabel: devinComposerBaseLabel(segments),
    });
  }
  const { labels } = allocateDeterministicLabels(
    entries.map((entry) => ({
      identityKey: entry.accountId,
      baseLabel: entry.baseLabel,
    })),
  );
  const summaries = new Map<string, DevinComposerSummary>();
  for (const entry of entries) {
    const allocated = labels.get(entry.accountId) ?? entry.baseLabel;
    const suffix =
      allocated.length > entry.baseLabel.length && allocated.startsWith(entry.baseLabel)
        ? allocated.slice(entry.baseLabel.length).trim()
        : null;
    summaries.set(entry.accountId, {
      segments: entry.segments,
      suffix: suffix && suffix.length > 0 ? suffix : null,
    });
  }
  return summaries;
}

/** @public */
export function devinPlanWindowForDisplay(
  window: ServerProviderUsageWindow,
  now: number,
): ServerProviderUsageWindow {
  if (!isDevinPlanWindow(window) || window.resetsAt === undefined) return window;
  const resetsAtMs = parseUsageLimitResetAtMs(window.resetsAt);
  if (resetsAtMs !== null && resetsAtMs > now) return window;
  const { resetsAt: _dropped, ...withoutReset } = window;
  return withoutReset;
}

/** @public */
export function devinAccountsForDisplay(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitAccount[] {
  return accounts.map((account) => {
    const kind = usageLimitProviderKind(
      account.driver,
      account.limits.windows,
      undefined,
      account.usageProviderKind,
    );
    if (kind !== "devin") return account;
    const windows = account.limits.windows.map((window) => devinPlanWindowForDisplay(window, now));
    if (windows.every((window, index) => window === account.limits.windows[index])) {
      return account;
    }
    return {
      ...account,
      limits: {
        ...account.limits,
        windows,
      },
    };
  });
}

interface DevinRateLimitDeadlineGroup {
  readonly resetsAtMs: number | null;
  readonly resetsAt: string | undefined;
  readonly label: string;
  readonly maxUsedPercent: number;
  readonly appliesToWholeInstance: boolean;
  readonly modelIds: ReadonlyArray<string>;
  readonly hasPremergedMultiModel: boolean;
}

function groupActiveDevinRateLimits(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
): ReadonlyArray<DevinRateLimitDeadlineGroup> {
  const active = windows.filter((window) => {
    if (window.id !== DEVIN_RATE_LIMIT_WINDOW_ID || !(window.usedPercent >= 100)) return false;
    const resetsAtMs = parseUsageLimitResetAtMs(window.resetsAt);
    return resetsAtMs === null || resetsAtMs > now;
  });
  if (active.length === 0) return [];

  const groups = new Map<
    number | null,
    {
      resetsAt: string | undefined;
      label: string;
      maxUsedPercent: number;
      appliesToWholeInstance: boolean;
      modelIds: Set<string>;
      hasPremergedMultiModel: boolean;
    }
  >();

  for (const entry of active) {
    const resetsAtMs = parseUsageLimitResetAtMs(entry.resetsAt);
    let group = groups.get(resetsAtMs);
    if (!group) {
      group = {
        resetsAt: resetsAtMs === null ? undefined : entry.resetsAt,
        label: entry.label,
        maxUsedPercent: entry.usedPercent,
        appliesToWholeInstance: false,
        modelIds: new Set<string>(),
        hasPremergedMultiModel: false,
      };
      groups.set(resetsAtMs, group);
    } else if (entry.usedPercent > group.maxUsedPercent) {
      group.maxUsedPercent = entry.usedPercent;
    }

    if (entry.modelIds === undefined || entry.modelIds.length === 0) {
      group.appliesToWholeInstance = true;
      continue;
    }
    const entryModels = new Set<string>();
    let entryWhole = false;
    for (const rawModelId of entry.modelIds) {
      const modelId = rawModelId.trim();
      if (modelId.length === 0) entryWhole = true;
      else entryModels.add(modelId);
    }
    if (entryWhole || entryModels.size === 0) {
      group.appliesToWholeInstance = true;
    } else {
      if (entryModels.size > 1) group.hasPremergedMultiModel = true;
      for (const modelId of entryModels) group.modelIds.add(modelId);
    }
  }

  return [...groups.entries()]
    .sort(([left], [right]) => {
      if (left === right) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      return left - right;
    })
    .map(([resetsAtMs, group]) => ({
      resetsAtMs,
      resetsAt: group.resetsAt,
      label: group.label,
      maxUsedPercent: group.maxUsedPercent,
      appliesToWholeInstance: group.appliesToWholeInstance,
      modelIds: [...group.modelIds].sort(),
      hasPremergedMultiModel: group.hasPremergedMultiModel,
    }));
}

function buildDevinLimitStatus(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
  resolve: MFunctionType,
): DevinLimitStatus | null {
  const groups = groupActiveDevinRateLimits(windows, now);
  if (groups.length === 0) return null;

  if (groups.length === 1) {
    const group = groups[0]!;
    const scopedModelIds =
      !group.appliesToWholeInstance && group.modelIds.length > 0 ? group.modelIds : undefined;
    const suppressCountdown =
      (!group.appliesToWholeInstance && group.hasPremergedMultiModel) ||
      group.resetsAtMs === null ||
      group.resetsAt === undefined;
    const statusWindow: ServerProviderUsageWindow = {
      id: DEVIN_RATE_LIMIT_WINDOW_ID,
      kind: "session",
      label: group.label,
      usedPercent: group.maxUsedPercent,
      ...(suppressCountdown ? {} : { resetsAt: group.resetsAt }),
      ...(scopedModelIds === undefined ? {} : { modelIds: scopedModelIds }),
    };
    const details = devinUsageWindowDetails(statusWindow, resolve);
    if (!details?.description) return null;
    return {
      window: statusWindow,
      label: details.label,
      description: details.description,
      resetsIn: suppressCountdown ? null : formatResetsIn(statusWindow, now, resolve),
      resetsAt: suppressCountdown ? undefined : group.resetsAt,
    };
  }

  const parts: string[] = [];
  let appliesToWholeInstance = false;
  const allModels = new Set<string>();
  let maxUsedPercent = 100;
  for (const group of groups) {
    if (group.maxUsedPercent > maxUsedPercent) maxUsedPercent = group.maxUsedPercent;
    if (group.appliesToWholeInstance || group.modelIds.length === 0) {
      appliesToWholeInstance = true;
    } else {
      for (const modelId of group.modelIds) allModels.add(modelId);
    }
    const groupScopedModels =
      !group.appliesToWholeInstance && group.modelIds.length > 0 ? group.modelIds : undefined;
    const suppressGroupCountdown =
      (!group.appliesToWholeInstance && group.hasPremergedMultiModel) ||
      group.resetsAtMs === null ||
      group.resetsAt === undefined;
    const groupWindow: ServerProviderUsageWindow = {
      id: DEVIN_RATE_LIMIT_WINDOW_ID,
      kind: "session",
      label: group.label,
      usedPercent: group.maxUsedPercent,
      ...(suppressGroupCountdown ? {} : { resetsAt: group.resetsAt }),
      ...(groupScopedModels === undefined ? {} : { modelIds: groupScopedModels }),
    };
    const details = devinUsageWindowDetails(groupWindow, resolve);
    if (!details?.description) continue;
    const groupResetsIn = suppressGroupCountdown ? null : formatResetsIn(groupWindow, now, resolve);
    parts.push(groupResetsIn ? `${details.description} (${groupResetsIn})` : details.description);
  }
  if (parts.length === 0) return null;
  const combinedModels =
    !appliesToWholeInstance && allModels.size > 0 ? [...allModels].sort() : undefined;
  const statusWindow: ServerProviderUsageWindow = {
    id: DEVIN_RATE_LIMIT_WINDOW_ID,
    kind: "session",
    label: groups[0]!.label,
    usedPercent: maxUsedPercent,
    ...(combinedModels === undefined ? {} : { modelIds: combinedModels }),
  };
  return {
    window: statusWindow,
    label: resolve(DEVIN_USAGE_WINDOW_COPY.limited.label),
    description: parts.join(" "),
    resetsIn: null,
    resetsAt: undefined,
  };
}

/** @public */
export function nextDevinRateLimitExpiryMs(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
): number | null {
  let earliest: number | null = null;
  for (const window of windows) {
    if (window.id !== DEVIN_RATE_LIMIT_WINDOW_ID || !(window.usedPercent >= 100)) continue;
    const resetsAtMs = parseUsageLimitResetAtMs(window.resetsAt);
    if (resetsAtMs === null || resetsAtMs <= now) continue;
    if (earliest === null || resetsAtMs < earliest) earliest = resetsAtMs;
  }
  return earliest;
}

/** @public */
export function nextDevinLimitDeadlineMs(
  windows: Iterable<ServerProviderUsageWindow>,
  now: number,
): number | null {
  let earliest: number | null = null;
  for (const window of windows) {
    const tracked =
      isDevinPlanWindow(window) ||
      (window.id === DEVIN_RATE_LIMIT_WINDOW_ID && window.usedPercent >= 100);
    if (!tracked) continue;
    const resetsAtMs = parseUsageLimitResetAtMs(window.resetsAt);
    if (resetsAtMs === null || resetsAtMs <= now) continue;
    if (earliest === null || resetsAtMs < earliest) earliest = resetsAtMs;
  }
  return earliest;
}

/** @public */
export function nextDevinPresentationsDeadlineMs(
  presentations: LimitPresentations,
  now: number,
): number | null {
  let earliest: number | null = null;
  const consider = (windows: ReadonlyArray<ServerProviderUsageWindow>) => {
    const candidate = nextDevinLimitDeadlineMs(windows, now);
    if (candidate !== null && (earliest === null || candidate < earliest)) {
      earliest = candidate;
    }
  };
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits) continue;
      if (
        usageLimitProviderKind(
          provider.driver,
          provider.usageLimits.windows,
          provider.instanceId,
          provider.usageProviderKind,
        ) === "devin"
      ) {
        consider(provider.usageLimits.windows);
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (
          usageLimitProviderKind(
            account.driver,
            account.usageLimits.windows,
            undefined,
            account.usageProviderKind,
          ) === "devin"
        ) {
          consider(account.usageLimits.windows);
        }
      }
    }
  }
  return earliest;
}

/** @public */
export function devinUsageWindowDetails(
  window: {
    readonly id: string;
    readonly usedPercent: number;
    readonly modelIds?: ReadonlyArray<string> | undefined;
  },
  resolve: MFunctionType = mFallback,
): { readonly label: string; readonly description?: string } | undefined {
  if (window.id === DEVIN_DAILY_WINDOW_ID) {
    return { label: resolve(DEVIN_PLAN_WINDOW_COPY.daily) };
  }
  if (window.id === DEVIN_WEEKLY_WINDOW_ID) {
    return { label: resolve(DEVIN_PLAN_WINDOW_COPY.weekly) };
  }
  if (window.id !== DEVIN_RATE_LIMIT_WINDOW_ID) return undefined;
  if (window.usedPercent >= 100) {
    const models =
      window.modelIds?.map((modelId) => modelId.trim()).filter((modelId) => modelId.length > 0) ??
      [];
    if (models.length > 0) {
      return {
        label: resolve(DEVIN_USAGE_WINDOW_COPY.limited.label),
        description: resolve(
          msg("Requests for {models} are blocked until the limit resets.", {
            models: models.join(", "),
          }),
        ),
      };
    }
    return {
      label: resolve(DEVIN_USAGE_WINDOW_COPY.limited.label),
      description: resolve(DEVIN_USAGE_WINDOW_COPY.limited.description),
    };
  }
  return {
    label: resolve(DEVIN_USAGE_WINDOW_COPY.active.label),
    description: resolve(DEVIN_USAGE_WINDOW_COPY.active.description),
  };
}

/** @public */
export interface DevinLimitStatus {
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly description: string;
  readonly resetsIn: string | null;
  readonly resetsAt: string | undefined;
}

/** @public */
export interface DevinLimitsPresentation {
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly status: DevinLimitStatus | null;
  readonly notice: string | null;
}

/** @public */
export function devinLimitsPresentation(
  limits: ServerProviderUsageLimits,
  now: number,
  resolve: MFunctionType = mFallback,
  sanitizeNotice: (text: string) => string = sanitizeUsageLimitNotice,
): DevinLimitsPresentation {
  const windows = limits.windows
    .filter(isDevinPlanWindow)
    .map((window) => devinPlanWindowForDisplay(window, now));
  const status = buildDevinLimitStatus(limits.windows, now, resolve);
  const rawNotice =
    limits.unavailable?.reason === "probeFailed"
      ? (limits.unavailable.message ?? resolve(msg("Could not read limits.")))
      : windows.length === 0
        ? (limits.unavailable?.message ?? resolve(DEVIN_PLAN_QUOTA_UNAVAILABLE))
        : null;
  const notice = rawNotice !== null ? sanitizeNotice(rawNotice) : null;
  return { windows, status, notice };
}

/** @public */
export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg("{provider} on {environment}", { provider, environment })),
  );
}

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: MFunctionType = mFallback,
): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? resolve(msg("This account has no subscription limits."));
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? resolve(msg("Could not read limits."));
  }
  return limits.windows.length === 0 ? resolve(msg("No limits reported.")) : null;
}

function encodeTupleKey(tag: string, ...parts: readonly string[]): string {
  return JSON.stringify([tag, ...parts]);
}

type HubIdentity =
  | { readonly kind: "remote"; readonly endpoint: string }
  | {
      readonly kind: "local";
      readonly environmentId: EnvironmentId | undefined;
      readonly sourceId: string;
    };

const REMOTE_ENDPOINT_PARTS_RE = /^(https?:\/\/(?:\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?)(\/.*)?$/i;

function resolveHubIdentity(
  environmentId: EnvironmentId | undefined,
  source: UsageLimitSourceSnapshot,
): HubIdentity {
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/i)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  if (endpoint && !local) return { kind: "remote", endpoint };
  return { kind: "local", environmentId, sourceId: String(source.id) };
}

function formatRemoteHubAccountPublicId(
  endpoint: string,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
): string {
  const match = endpoint.match(REMOTE_ENDPOINT_PARTS_RE);
  const origin = match?.[1];
  const path = match?.[2] ?? "";
  const prefix =
    origin !== undefined
      ? path.length > 0
        ? `${origin}${encodeIdentityComponent(path)}`
        : origin
      : encodeIdentityComponent(endpoint);
  const accountPart = encodeIdentityComponent(account.id);
  const workspacePart = account.workspaceId
    ? `:${encodeIdentityComponent(account.workspaceId)}`
    : "";
  const disambiguatePort =
    origin !== undefined &&
    path.length === 0 &&
    !/:\d+$/.test(origin) &&
    Boolean(account.workspaceId) &&
    /^\d+(?:\/|$)/.test(accountPart);
  return `${prefix}:${disambiguatePort ? ":" : ""}${accountPart}${workspacePart}`;
}

function hubPublicPrefix(hub: Extract<HubIdentity, { readonly kind: "local" }>): string {
  return hub.environmentId !== undefined
    ? `${encodeIdentityComponent(String(hub.environmentId))}:${encodeIdentityComponent(hub.sourceId)}`
    : encodeIdentityComponent(hub.sourceId);
}

function nativePoolPublicKey(environmentId: EnvironmentId, instanceId: ProviderInstanceId): string {
  return `${encodeIdentityComponent(String(environmentId))}:${encodeIdentityComponent(String(instanceId))}`;
}

function nativeFallbackGroupKey(
  environmentId: EnvironmentId | undefined,
  instanceId: ProviderInstanceId,
): string {
  return encodeTupleKey(
    "native",
    environmentId === undefined ? "" : String(environmentId),
    String(instanceId),
  );
}

function sourceFallbackGroupKey(
  scope: string,
  environmentId: EnvironmentId | undefined,
  source: UsageLimitSourceSnapshot,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
): string {
  const hub = resolveHubIdentity(environmentId, source);
  if (hub.kind === "remote") {
    return encodeTupleKey(
      "source-remote",
      scope,
      hub.endpoint,
      account.id,
      account.workspaceId ?? "",
    );
  }
  return encodeTupleKey(
    "source-local",
    scope,
    environmentId === undefined ? "" : String(environmentId),
    String(source.id),
    account.id,
    account.workspaceId ?? "",
  );
}

function sourceAccountPublicId(
  scopePrefix: string,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
): string {
  const accountPart = encodeIdentityComponent(account.id);
  const workspacePart = account.workspaceId
    ? `:${encodeIdentityComponent(account.workspaceId)}`
    : "";
  return `${scopePrefix}:${accountPart}${workspacePart}`;
}

function sourcePoolPublicKey(
  resolvedKind: UsageProviderKind | null,
  resolvedIdentity: string | null,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceSnapshot["accounts"][number],
): string {
  let base: string;
  if (resolvedIdentity !== null) {
    base = sourceAccountPublicId(
      `${encodeIdentityComponent(String(environmentId))}:${encodeIdentityComponent(String(source.id))}`,
      account,
    );
  } else {
    const hub = resolveHubIdentity(environmentId, source);
    base =
      hub.kind === "remote"
        ? formatRemoteHubAccountPublicId(hub.endpoint, account)
        : sourceAccountPublicId(hubPublicPrefix(hub), account);
  }
  return resolvedKind === "devin" ? `devin:${base}` : base;
}

interface DevinReportIdentityInput {
  readonly driver: ServerProvider["driver"];
  readonly usageProviderKind?: UsageProviderKind | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

interface DevinIdentityEntry {
  readonly email: string | undefined;
  readonly fingerprint: string | undefined;
  readonly workspaceId: string | undefined;
}

function devinIdentityEntry(report: DevinReportIdentityInput): DevinIdentityEntry {
  return {
    email: report.email?.trim().toLowerCase() || undefined,
    fingerprint: report.usageLimits?.credentialFingerprint || undefined,
    workspaceId: report.workspaceId || undefined,
  };
}

function nativeIdentityReport(provider: ServerProvider): DevinReportIdentityInput {
  return {
    driver: provider.driver,
    usageProviderKind: provider.usageProviderKind,
    instanceId: provider.instanceId,
    email: provider.auth.email,
    workspaceId: provider.auth.workspaceId,
    usageLimits: provider.usageLimits,
  };
}

function createDevinIdentityKeyResolver(presentations: LimitPresentations) {
  const devinByEmail = new Map<string, DevinIdentityEntry[]>();
  const devinByFingerprint = new Map<string, DevinIdentityEntry[]>();
  const reports: DevinReportIdentityInput[] = [];
  for (const presentation of presentations.values()) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (provider.enabled) reports.push(nativeIdentityReport(provider));
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) reports.push(account);
    }
  }
  for (const report of reports) {
    const scope =
      usageLimitProviderKind(
        report.driver,
        report.usageLimits?.windows,
        report.instanceId,
        report.usageProviderKind,
      ) ?? report.driver;
    if (scope !== "devin") continue;
    const entry = devinIdentityEntry(report);
    if (entry.email) {
      const list = devinByEmail.get(entry.email);
      if (list) list.push(entry);
      else devinByEmail.set(entry.email, [entry]);
    }
    if (entry.fingerprint) {
      const list = devinByFingerprint.get(entry.fingerprint);
      if (list) list.push(entry);
      else devinByFingerprint.set(entry.fingerprint, [entry]);
    }
  }
  return (report: DevinReportIdentityInput): string | null => {
    const scope =
      usageLimitProviderKind(
        report.driver,
        report.usageLimits?.windows,
        report.instanceId,
        report.usageProviderKind,
      ) ?? report.driver;
    if (scope !== "devin") return null;
    const entry = devinIdentityEntry(report);
    if (!entry.email && !entry.fingerprint) return null;
    let email = entry.email;
    let fingerprint = entry.fingerprint;
    let workspaceId = entry.workspaceId;

    if (email === undefined && fingerprint !== undefined) {
      const emails = new Set<string>();
      for (const candidate of devinByFingerprint.get(fingerprint) ?? []) {
        if (
          workspaceId !== undefined &&
          candidate.workspaceId !== undefined &&
          candidate.workspaceId !== workspaceId
        ) {
          continue;
        }
        if (candidate.email !== undefined) emails.add(candidate.email);
      }
      if (emails.size > 1) return null;
      if (emails.size === 1) email = [...emails][0];
    } else if (fingerprint === undefined && email !== undefined) {
      const fingerprints = new Set<string>();
      for (const candidate of devinByEmail.get(email) ?? []) {
        if (
          workspaceId !== undefined &&
          candidate.workspaceId !== undefined &&
          candidate.workspaceId !== workspaceId
        ) {
          continue;
        }
        if (candidate.fingerprint !== undefined) fingerprints.add(candidate.fingerprint);
      }
      if (fingerprints.size > 1) return null;
      if (fingerprints.size === 1) fingerprint = [...fingerprints][0];
    }

    if (workspaceId === undefined) {
      const knownWorkspaces = new Set<string>();
      const candidates = [
        ...(email !== undefined ? (devinByEmail.get(email) ?? []) : []),
        ...(fingerprint !== undefined ? (devinByFingerprint.get(fingerprint) ?? []) : []),
      ];
      for (const candidate of candidates) {
        if (email !== undefined && candidate.email !== undefined && candidate.email !== email) {
          continue;
        }
        if (
          fingerprint !== undefined &&
          candidate.fingerprint !== undefined &&
          candidate.fingerprint !== fingerprint
        ) {
          continue;
        }
        if (candidate.workspaceId !== undefined) knownWorkspaces.add(candidate.workspaceId);
      }
      if (knownWorkspaces.size > 1) return null;
      if (knownWorkspaces.size === 1) workspaceId = [...knownWorkspaces][0];
    }

    return encodeTupleKey("devin", email ?? "", fingerprint ?? "", workspaceId ?? "");
  };
}

function stripNumericSuffix(label: string): string {
  return label.replace(/ \(\d+\)$/, "");
}

/** @public */
export interface DevinDisplayIdentities {
  readonly accountLabels: ReadonlyMap<string, string>;
  readonly competingAccountKeys: ReadonlySet<string>;
  readonly notices: readonly string[];
}

/** @public */
export function collectDevinDisplayIdentities(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
  now?: number,
  visibleAccounts?: readonly LimitAccount[],
  sanitizeNotice?: (text: string) => string,
): DevinDisplayIdentities {
  const evaluationMs =
    now !== undefined && Number.isFinite(now) ? now : DateTime.toEpochMillis(DateTime.nowUnsafe());
  const devinVisibility = resolveDevinUsageLimitVisibility(presentations, evaluationMs);
  const allAccounts = visibleAccounts ?? collectLimitAccounts(presentations, evaluationMs);
  const visibleDevinAccounts: LimitAccount[] = [];
  const visibleByKey = new Map<string, LimitAccount>();
  for (const account of allAccounts) {
    const kind = usageLimitProviderKind(
      account.driver,
      account.limits.windows,
      undefined,
      account.usageProviderKind,
    );
    if (kind !== "devin" || visibleByKey.has(account.key)) continue;
    visibleByKey.set(account.key, account);
    visibleDevinAccounts.push(account);
  }

  const resolveDevinKey = createDevinIdentityKeyResolver(presentations);
  const groupToVisibleKey = new Map<string, string>();
  const visibleLinkedSources = new Map<
    string,
    Array<{ readonly environmentLabel: string; readonly sourceLabel: string }>
  >();

  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits) continue;
      const kind = usageLimitProviderKind(
        provider.driver,
        provider.usageLimits.windows,
        provider.instanceId,
        provider.usageProviderKind,
      );
      if (kind !== "devin") continue;
      const publicKey = nativePoolPublicKey(environmentId, provider.instanceId);
      const groupKey =
        resolveDevinKey(nativeIdentityReport(provider)) ??
        nativeFallbackGroupKey(environmentId, provider.instanceId);
      if (visibleByKey.has(publicKey)) groupToVisibleKey.set(groupKey, publicKey);
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        const kind = usageLimitProviderKind(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        );
        if (kind !== "devin") continue;
        const resolved = resolveDevinKey(account);
        const publicKey = sourcePoolPublicKey(kind, resolved, environmentId, source, account);
        const groupKey =
          resolved ?? sourceFallbackGroupKey("devin", environmentId, source, account);
        if (visibleByKey.has(publicKey)) groupToVisibleKey.set(groupKey, publicKey);
      }
    }
  }

  for (const [environmentId, presentation] of presentations) {
    const environmentLabel = presentation.entry.target.label;
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        const kind = usageLimitProviderKind(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        );
        if (kind !== "devin") continue;
        const resolved = resolveDevinKey(account);
        const publicKey = sourcePoolPublicKey(kind, resolved, environmentId, source, account);
        const groupKey =
          resolved ?? sourceFallbackGroupKey("devin", environmentId, source, account);
        const matchedVisibleKey = visibleByKey.has(publicKey)
          ? publicKey
          : (groupToVisibleKey.get(groupKey) ?? null);
        if (matchedVisibleKey === null) continue;
        const list = visibleLinkedSources.get(matchedVisibleKey);
        const entry = { environmentLabel, sourceLabel: source.label };
        if (list) list.push(entry);
        else visibleLinkedSources.set(matchedVisibleKey, [entry]);
      }
    }
  }

  const presentationSanitizer = sanitizeNotice ?? devinPresentationNoticeSanitizer(presentations);
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const devinLabel = (environmentLabel: string, subject: string) => {
    if (presentations.size <= 1) return subject;
    const safeEnvironment = sanitizeDevinLabelPart(environmentLabel);
    return safeEnvironment ? `${safeEnvironment} · ${subject}` : subject;
  };
  const formatLinkedSubjectNoEnv = (sourceLabel: string, alias: string) => {
    const safeSource = sanitizeDevinLabelPart(sourceLabel);
    return safeSource &&
      safeSource.toLowerCase() !== "devin" &&
      safeSource.toLowerCase() !== stripNumericSuffix(alias).toLowerCase()
      ? `${safeSource} · ${alias}`
      : alias;
  };
  const formatLinkedDevinSubject = (environmentLabel: string, sourceLabel: string, alias: string) =>
    devinLabel(environmentLabel, formatLinkedSubjectNoEnv(sourceLabel, alias));

  const allocationEntries = new Map<string, AllocationEntry>();
  const visibleBaseLabels = new Map<string, string>();
  const visibleNoticeFormatters = new Map<string, Array<(alias: string) => string>>();
  const addVisibleNoticeFormatter = (
    visibleAccountKey: string,
    formatter: (alias: string) => string,
  ) => {
    const list = visibleNoticeFormatters.get(visibleAccountKey);
    if (list) list.push(formatter);
    else visibleNoticeFormatters.set(visibleAccountKey, [formatter]);
  };
  for (const account of visibleDevinAccounts) {
    const baseLabel = devinPoolAccountBaseLabel(account);
    visibleBaseLabels.set(account.key, baseLabel);
    const envPrefixes: string[] = [];
    if (presentations.size > 1) {
      for (const env of account.environments) {
        const safeEnv = sanitizeDevinLabelPart(env.label);
        if (safeEnv) envPrefixes.push(safeEnv);
      }
    }
    const linkedSources = visibleLinkedSources.get(account.key) ?? [];
    allocationEntries.set(account.key, {
      identityKey: account.key,
      baseLabel,
      conflictForms: (alias) => {
        const forms = new Set<string>([alias]);
        for (const formatter of visibleNoticeFormatters.get(account.key) ?? []) {
          forms.add(formatter(alias));
        }
        return [...forms];
      },
      reserveForms: (alias) => {
        const forms = new Set<string>([alias]);
        for (const formatter of visibleNoticeFormatters.get(account.key) ?? []) {
          forms.add(formatter(alias));
        }
        for (const prefix of envPrefixes) {
          forms.add(`${prefix} · ${alias}`);
        }
        for (const source of linkedSources) {
          forms.add(formatLinkedDevinSubject(source.environmentLabel, source.sourceLabel, alias));
        }
        return [...forms];
      },
    });
  }

  type PlannedNotice =
    | {
        readonly kind: "matched-managed";
        readonly visibleAccountKey: string;
        readonly environmentLabel: string;
        readonly noticeText: string;
      }
    | {
        readonly kind: "matched-linked";
        readonly visibleAccountKey: string;
        readonly environmentLabel: string;
        readonly sourceLabel: string;
        readonly noticeText: string;
      }
    | {
        readonly kind: "unmatched";
        readonly identityKey: string;
        readonly baseSubject: string;
        readonly format: (subject: string) => string;
      };

  const seenNonDevinNotices = new Set<string>();
  const nonDevinNotices: string[] = [];
  const plannedNotices: PlannedNotice[] = [];
  const seenUnmatchedKeys = new Set<string>();
  const unmatchedSubjects: Array<{
    readonly baseSubject: string;
    readonly strippedSuffix: string;
  }> = [];

  const addUnmatchedNotice = (
    baseIdentityKey: string,
    subject: string,
    format: (subject: string) => string,
    allowDuplicateBaseKey = false,
    strippedSuffix?: string,
  ) => {
    let identityKey = baseIdentityKey;
    if (seenUnmatchedKeys.has(identityKey) || allocationEntries.has(identityKey)) {
      if (!allowDuplicateBaseKey) return;
      let ordinal = 2;
      while (
        seenUnmatchedKeys.has(`${baseIdentityKey}\0${ordinal}`) ||
        allocationEntries.has(`${baseIdentityKey}\0${ordinal}`)
      ) {
        ordinal += 1;
      }
      identityKey = `${baseIdentityKey}\0${ordinal}`;
    }
    seenUnmatchedKeys.add(identityKey);
    allocationEntries.set(identityKey, {
      identityKey,
      baseLabel: subject,
      strippedSuffix,
    });
    unmatchedSubjects.push({
      baseSubject: subject,
      strippedSuffix: strippedSuffix ?? subject,
    });
    plannedNotices.push({ kind: "unmatched", identityKey, baseSubject: subject, format });
  };

  for (const [environmentId, presentation] of presentations) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits) continue;
      const kind = usageLimitProviderKind(
        provider.driver,
        provider.usageLimits.windows,
        provider.instanceId,
        provider.usageProviderKind,
      );
      if (kind === "devin") {
        if (provider.usageLimits.externalUsage) continue;
        if (devinVisibility.nativeState(environmentId, provider)?.suppressed) continue;
        const devin = devinLimitsPresentation(
          provider.usageLimits,
          evaluationMs,
          resolve,
          presentationSanitizer,
        );
        if (
          devin.notice &&
          (devin.status === null || provider.usageLimits.unavailable !== undefined)
        ) {
          const publicKey = nativePoolPublicKey(environmentId, provider.instanceId);
          const groupKey =
            resolveDevinKey(nativeIdentityReport(provider)) ??
            nativeFallbackGroupKey(environmentId, provider.instanceId);
          const matchedVisibleKey = visibleByKey.has(publicKey)
            ? publicKey
            : (groupToVisibleKey.get(groupKey) ?? null);
          if (matchedVisibleKey !== null) {
            addVisibleNoticeFormatter(matchedVisibleKey, (alias) =>
              devinLabel(environmentLabel, alias),
            );
            plannedNotices.push({
              kind: "matched-managed",
              visibleAccountKey: matchedVisibleKey,
              environmentLabel,
              noticeText: devin.notice,
            });
          } else {
            const rawName = provider.displayName?.trim() ?? "";
            const safeName =
              !rawName || rawName === String(provider.instanceId)
                ? provider.auth.email
                  ? emailInitials(provider.auth.email) || "Devin"
                  : "Devin"
                : sanitizeDevinLabelPart(rawName, "Devin");
            const subject = devinLabel(environmentLabel, safeName);
            addUnmatchedNotice(
              publicKey,
              subject,
              (allocatedSubject) => `${allocatedSubject}: ${devin.notice}`,
              false,
              presentations.size > 1 ? safeName : undefined,
            );
          }
        }
        continue;
      }
      if (provider.usageLimits.unavailable?.reason === "unsupported") continue;
      const notice = limitsNotice(provider.usageLimits, resolve);
      const name = provider.displayName?.trim() || String(provider.driver);
      if (notice) {
        const subject = label(environmentLabel, name);
        const rawFormatted = `${subject}: ${notice}`;
        if (!seenNonDevinNotices.has(rawFormatted)) {
          seenNonDevinNotices.add(rawFormatted);
          nonDevinNotices.push(`${subject}: ${presentationSanitizer(notice)}`);
        }
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        const safeSource = sanitizeDevinLabelPart(source.label, "Source");
        const errorText = presentationSanitizer(source.error);
        const subject = devinLabel(environmentLabel, safeSource);
        addUnmatchedNotice(
          `source\0${environmentId}\0${source.id}`,
          subject,
          (allocatedSubject) => `${allocatedSubject}: ${errorText}`,
          true,
          presentations.size > 1 ? safeSource : undefined,
        );
      } else if (source.accounts.length === 0) {
        const safeSource = sanitizeDevinLabelPart(source.label, "Source");
        const subject = devinLabel(environmentLabel, safeSource);
        addUnmatchedNotice(
          `source\0${environmentId}\0${source.id}`,
          subject,
          (allocatedSubject) =>
            resolve(msg("{source}: No accounts reported.", { source: allocatedSubject })),
          true,
          presentations.size > 1 ? safeSource : undefined,
        );
      } else {
        for (const account of source.accounts) {
          const kind = usageLimitProviderKind(
            account.driver,
            account.usageLimits.windows,
            undefined,
            account.usageProviderKind,
          );
          if (kind !== "devin" || account.usageLimits.externalUsage) continue;
          if (devinVisibility.sourceState(environmentId, source, account)?.suppressed) continue;
          const devin = devinLimitsPresentation(
            account.usageLimits,
            evaluationMs,
            resolve,
            presentationSanitizer,
          );
          if (
            devin.notice &&
            (devin.status === null || account.usageLimits.unavailable !== undefined)
          ) {
            const resolved = resolveDevinKey(account);
            const publicKey = sourcePoolPublicKey(kind, resolved, environmentId, source, account);
            const groupKey =
              resolved ?? sourceFallbackGroupKey("devin", environmentId, source, account);
            const matchedVisibleKey = visibleByKey.has(publicKey)
              ? publicKey
              : (groupToVisibleKey.get(groupKey) ?? null);
            if (matchedVisibleKey !== null) {
              addVisibleNoticeFormatter(matchedVisibleKey, (alias) =>
                formatLinkedDevinSubject(environmentLabel, source.label, alias),
              );
              plannedNotices.push({
                kind: "matched-linked",
                visibleAccountKey: matchedVisibleKey,
                environmentLabel,
                sourceLabel: source.label,
                noticeText: devin.notice,
              });
            } else {
              const baseSubject = formatLinkedSubjectNoEnv(source.label, "Devin");
              const subject = formatLinkedDevinSubject(environmentLabel, source.label, "Devin");
              addUnmatchedNotice(
                publicKey,
                subject,
                (allocatedSubject) => `${allocatedSubject}: ${devin.notice}`,
                false,
                presentations.size > 1 ? baseSubject : undefined,
              );
            }
          }
        }
      }
    }
  }

  const { labels: allocatedLabels, skippedReserved } = allocateDeterministicLabels([
    ...allocationEntries.values(),
  ]);

  const accountLabels = new Map<string, string>();
  const competingAccountKeys = new Set<string>();
  const unmatchedFamilies = new Set(
    unmatchedSubjects.flatMap((entry) => [
      stripNumericSuffix(entry.baseSubject),
      stripNumericSuffix(entry.strippedSuffix),
    ]),
  );

  for (const account of visibleDevinAccounts) {
    const baseLabel = visibleBaseLabels.get(account.key) ?? devinPoolAccountBaseLabel(account);
    const allocated = allocatedLabels.get(account.key) ?? baseLabel;
    accountLabels.set(account.key, allocated);
    const baseFamily = stripNumericSuffix(baseLabel);
    if (
      allocated !== baseLabel ||
      skippedReserved.has(baseLabel) ||
      unmatchedFamilies.has(baseFamily)
    ) {
      competingAccountKeys.add(account.key);
    }
  }

  const formattedDevinNotices = plannedNotices.map((entry) => {
    if (entry.kind === "unmatched") {
      return entry.format(allocatedLabels.get(entry.identityKey) ?? entry.baseSubject);
    }
    const meterAlias = accountLabels.get(entry.visibleAccountKey) ?? "Devin";
    if (entry.kind === "matched-managed") {
      return `${devinLabel(entry.environmentLabel, meterAlias)}: ${entry.noticeText}`;
    }
    return `${formatLinkedDevinSubject(entry.environmentLabel, entry.sourceLabel, meterAlias)}: ${entry.noticeText}`;
  });

  return {
    accountLabels,
    competingAccountKeys,
    notices: [...nonDevinNotices, ...formattedDevinNotices],
  };
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
  now?: number,
): readonly string[] {
  return collectDevinDisplayIdentities(presentations, resolve, now).notices;
}

/** @public */
export function formatDuration(ms: number, resolve: MFunctionType = mFallback): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg("{days}d {hours}h", { days, hours }));
  if (hours > 0) return resolve(msg("{hours}h {minutes}m", { hours, minutes }));
  return resolve(msg("{minutes}m", { minutes }));
}

/** @public */
export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<ResetCreditChoice> {
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        summary: expires
          ? resolve(msg("{label} · {count} left · expires in {expires}", { ...values, expires }))
          : resolve(msg("{label} · {count} left", values)),
        actionLabel: resolve(msg("Use", { $context: "button that redeems a reset credit" })),
        confirmDescription: resolve(
          msg("{label}: {description} This cannot be undone.", {
            label: option.label,
            description: option.description,
          }),
        ),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg("{count} banked · expires in {expires}", { count, expires }))
              : resolve(msg("{count} banked", { count }))
            : expires
              ? resolve(
                  msg(
                    "{count, plural, one {{count} reset credit banked · next expires in {expires}} other {{count} reset credits banked · next expires in {expires}}}",
                    { count, expires },
                  ),
                )
              : resolve(
                  msg(
                    "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
                    { count },
                  ),
                ),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
    },
  ];
}

/**
 * `full` reads "resets in 2h 5m", `in` reads "in 2h 5m", `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MFunctionType = mFallback,
  style: "full" | "in" | "refill" = "full",
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(
      msg("in {duration}", { duration, $context: "time until a usage window resets" }),
    );
  }
  if (style === "refill") return resolve(msg("↻ {duration}", { duration }));
  return resolve(msg("resets in {duration}", { duration }));
}
