import type {
  ProviderConsumeResetCreditInput,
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

import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  collectLimitAccounts,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  DEVIN_RATE_LIMIT_WINDOW_ID,
  type DevinUsageLimitReadingIdentity,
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

function collectAccountIdVariants(rawId: string): readonly string[] {
  const trimmed = rawId.trim();
  if (!trimmed) return [];
  const encoded = encodeIdentityComponent(trimmed);
  return encoded === trimmed ? [trimmed] : [trimmed, encoded];
}

function stripJsonExtension(value: string): string {
  return value.replace(/\.json$/i, "").trim();
}

interface JsonStemPairGroup {
  readonly files: readonly string[];
  readonly stems: readonly string[];
}

function addJsonStemPairs(
  rawId: string,
  groups: Map<string, JsonStemPairGroup>,
  stemsByFileLower: Map<string, Set<string>>,
): void {
  const files: string[] = [];
  const stems = new Set<string>();
  for (const variant of collectAccountIdVariants(rawId)) {
    if (!variant || !/\.json$/i.test(variant)) continue;
    files.push(variant);
    const stem = stripJsonExtension(variant);
    if (stem && !(stem.includes("@") && !stem.includes(" · "))) {
      stems.add(stem);
    }
  }
  if (files.length === 0 || stems.size === 0) return;
  const sortedFiles = [...new Set(files)].sort((left, right) => right.length - left.length);
  const sortedStems = [...stems].sort((left, right) => right.length - left.length);
  for (const file of sortedFiles) {
    const key = file.toLowerCase();
    let set = stemsByFileLower.get(key);
    if (!set) {
      set = new Set<string>();
      stemsByFileLower.set(key, set);
    }
    for (const stem of sortedStems) set.add(stem.toLowerCase());
  }
  const groupKey = `${sortedFiles.join("\0")}\u0001${sortedStems.join("\0")}`;
  if (!groups.has(groupKey)) {
    groups.set(groupKey, { files: sortedFiles, stems: sortedStems });
  }
}

const OPERAND_KEYWORD_PREFIX =
  "\\b(?:file|path|credential|credentials|profile|account)\\s*[:=]\\s*";
const OPERAND_VERB_PREFIX = "\\b(?:reading|opening|loading|parsing)\\s+";
const OPERAND_VERB_BOUNDARY_LOOKAHEAD =
  "(?=[.!?,;:\\)](?=\\s|$|\\)|['\"`])|\\s*\\(|\\s+in\\s+\\S+(?:(?<=[.!?,;:\\)])(?=\\s|$)|(?=\\s*\\()|$)|$)";
const OPERAND_PATH_LOOKAHEAD = "(?=[/\\\\]|(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9_-]))";

interface MatchedJsonPair {
  readonly file: string;
  readonly openParen: string;
  readonly stem: string;
  readonly closeParen: string;
}

function buildJsonPairBranches(
  groups: ReadonlyMap<string, JsonStemPairGroup>,
  closingQuoteRef: string,
): string | null {
  if (groups.size === 0) return null;
  const ordered = [...groups.values()].sort(
    (left, right) => (right.files[0]?.length ?? 0) - (left.files[0]?.length ?? 0),
  );
  return ordered
    .map(
      (group) =>
        `(?:${group.files.map(escapeRegExp).join("|")})${closingQuoteRef}\\s*\\(\\s*(?:${group.stems
          .map(escapeRegExp)
          .join("|")})\\s*\\)`,
    )
    .join("|");
}

function buildQuotedPathPairRegexes(
  groups: ReadonlyMap<string, JsonStemPairGroup>,
): ReadonlyArray<{ readonly quote: string; readonly regex: RegExp }> {
  if (groups.size === 0) return [];
  const quoteChars = ['"', "'", "`"] as const;
  return quoteChars.map((quote) => {
    const escapedQuote = escapeRegExp(quote);
    const branches = buildJsonPairBranches(groups, escapedQuote)!;
    return {
      quote,
      regex: new RegExp(
        `${escapedQuote}((?:[^${escapedQuote}\\r\\n]*[/\\\\])?)(${branches})`,
        "gi",
      ),
    };
  });
}

function parseMatchedJsonPair(
  body: string,
  stemsByFileLower: ReadonlyMap<string, ReadonlySet<string>>,
  closingQuote: string,
): MatchedJsonPair | null {
  const jsonRe = /\.json/gi;
  for (const hit of body.matchAll(jsonRe)) {
    const endIdx = (hit.index ?? 0) + hit[0].length;
    if (closingQuote && body.slice(endIdx, endIdx + closingQuote.length) !== closingQuote) {
      continue;
    }
    const file = body.slice(0, endIdx);
    const stems = stemsByFileLower.get(file.toLowerCase());
    if (!stems) continue;
    const restStart = endIdx + closingQuote.length;
    const rest = body.slice(restStart).match(/^(\s*\(\s*)([\s\S]*?)(\s*\))$/);
    if (!rest || !stems.has(rest[2]!.toLowerCase())) continue;
    return {
      file,
      openParen: rest[1]!,
      stem: rest[2]!,
      closeParen: rest[3]!,
    };
  }
  return null;
}

function formatMatchedJsonPair(
  body: string,
  stemsByFileLower: ReadonlyMap<string, ReadonlySet<string>>,
  openingPrefix: string,
  closingQuote: string,
): string {
  const parsed = parseMatchedJsonPair(body, stemsByFileLower, closingQuote);
  if (!parsed) return `${openingPrefix}${body}`;
  return `${openingPrefix}${REDACTED_FILENAME_PLACEHOLDER}${closingQuote}${parsed.openParen}${REDACTED_FILENAME_PLACEHOLDER}${parsed.closeParen}`;
}

function createDevinNoticeSanitizerWithContextual(
  accountIds: readonly string[],
  contextualAccountIds: readonly string[] = [],
): (text: string) => string {
  const directPatterns = new Set<string>();
  const contextualPatterns = new Set<string>();
  const directPairGroups = new Map<string, JsonStemPairGroup>();
  const directPairStems = new Map<string, Set<string>>();
  const ctxPairGroups = new Map<string, JsonStemPairGroup>();
  const ctxPairStems = new Map<string, Set<string>>();
  for (const rawId of accountIds) {
    addJsonStemPairs(rawId, directPairGroups, directPairStems);
    for (const variant of collectAccountIdVariants(rawId)) {
      if (!variant) continue;
      if (/\.json$/i.test(variant)) {
        directPatterns.add(variant);
        const stem = stripJsonExtension(variant);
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
  for (const rawId of contextualAccountIds) {
    addJsonStemPairs(rawId, ctxPairGroups, ctxPairStems);
    for (const variant of collectAccountIdVariants(rawId)) {
      if (!variant) continue;
      if (/\.json$/i.test(variant)) {
        contextualPatterns.add(variant);
        const stem = stripJsonExtension(variant);
        if (stem && !(stem.includes("@") && !stem.includes(" · "))) {
          contextualPatterns.add(stem);
        }
        continue;
      }
      if (variant.includes("@") && !variant.includes(" · ")) continue;
      contextualPatterns.add(variant);
    }
  }
  if (directPatterns.size === 0 && contextualPatterns.size === 0) {
    return sanitizeUsageLimitNotice;
  }

  const directQuotedPairRegexes = buildQuotedPathPairRegexes(directPairGroups);
  const directPairBranches = buildJsonPairBranches(directPairGroups, "");
  const directPairRe = directPairBranches
    ? new RegExp(`(?<![A-Za-z0-9_-])(?:${directPairBranches})`, "gi")
    : null;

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

  const ctxQuotedPairRegexes = buildQuotedPathPairRegexes(ctxPairGroups);
  const ctxPairBranches = buildJsonPairBranches(ctxPairGroups, "");
  const pathCtxPairRe = ctxPairBranches
    ? new RegExp(`([/\\\\])(?:${ctxPairBranches})`, "gi")
    : null;
  const keywordCtxPairRe = ctxPairBranches
    ? new RegExp(`(${OPERAND_KEYWORD_PREFIX})(?:${ctxPairBranches})`, "gi")
    : null;
  const verbCtxPairRe = ctxPairBranches
    ? new RegExp(`(${OPERAND_VERB_PREFIX})(?:${ctxPairBranches})`, "gi")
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
    ? new RegExp(`(${OPERAND_KEYWORD_PREFIX})(?:${ctxAlts})(?![A-Za-z0-9_-])`, "gi")
    : null;
  const verbCtxRe = ctxAlts
    ? new RegExp(`(${OPERAND_VERB_PREFIX})(?:${ctxAlts})${OPERAND_VERB_BOUNDARY_LOOKAHEAD}`, "gi")
    : null;

  return (text: string) => {
    let sanitized = text;
    for (const { quote, regex } of directQuotedPairRegexes) {
      sanitized = sanitized.replace(regex, (_match, dirPrefix: string, pairBody: string) =>
        formatMatchedJsonPair(pairBody, directPairStems, `${quote}${dirPrefix}`, quote),
      );
    }
    if (directPairRe) {
      sanitized = sanitized.replace(directPairRe, (match) =>
        formatMatchedJsonPair(match, directPairStems, "", ""),
      );
    }
    if (directRe) sanitized = sanitized.replace(directRe, REDACTED_FILENAME_PLACEHOLDER);
    for (const { quote, regex } of ctxQuotedPairRegexes) {
      sanitized = sanitized.replace(regex, (_match, dirPrefix: string, pairBody: string) =>
        formatMatchedJsonPair(pairBody, ctxPairStems, `${quote}${dirPrefix}`, quote),
      );
    }
    if (pathCtxPairRe) {
      sanitized = sanitized.replace(pathCtxPairRe, (match, prefix: string) =>
        formatMatchedJsonPair(match.slice(prefix.length), ctxPairStems, prefix, ""),
      );
    }
    if (keywordCtxPairRe) {
      sanitized = sanitized.replace(keywordCtxPairRe, (match, prefix: string) =>
        formatMatchedJsonPair(match.slice(prefix.length), ctxPairStems, prefix, ""),
      );
    }
    if (verbCtxPairRe) {
      sanitized = sanitized.replace(verbCtxPairRe, (match, prefix: string) =>
        formatMatchedJsonPair(match.slice(prefix.length), ctxPairStems, prefix, ""),
      );
    }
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

/** @public */
export function createDevinNoticeSanitizer(
  accountIds: readonly string[],
): (text: string) => string {
  return createDevinNoticeSanitizerWithContextual(accountIds);
}

const REMOTE_REPORT_PREFIX_RE =
  /^(https?:\/\/(?:\[[\da-f:.]+\]|[^:/?#@]+))(?::(\d+)(?=[/:]))?(\/[^:]*)?(?=:)/i;

function isStandaloneEmail(value: string): boolean {
  return value.includes("@") && !value.includes(" · ");
}

function hasJsonExtension(value: string): boolean {
  return /\.json$/i.test(value);
}

function isBareIdentityStem(value: string): boolean {
  const stem = stripJsonExtension(decodeIdentityComponent(value));
  return !stem || isAmbiguousBareStem(stem);
}

interface AmbiguousReportAlternative {
  readonly alternative: string;
  readonly current: string;
  readonly requireFullAlternative?: boolean | undefined;
}

interface ResolvedReportAccountComponents {
  readonly primary: readonly string[];
  readonly contextual: readonly string[];
  readonly ambiguousAlternative?: AmbiguousReportAlternative | undefined;
}

function resolveReportLinkedAccountComponents(
  account: Pick<UsageLimitsReport["accounts"][number], "id" | "label" | "instanceId">,
): ResolvedReportAccountComponents {
  if (account.instanceId) return { primary: [], contextual: [] };
  const rawId = account.id.trim();
  if (!rawId) return { primary: [], contextual: [] };

  const labelTokens = account.label.trim().split(" · ");
  const exactLabelSuffixes = new Set<string>();
  const lowerLabelSuffixes = new Set<string>();
  for (let start = 0; start < labelTokens.length; start += 1) {
    const candidate = labelTokens.slice(start).join(" · ").trim();
    if (!candidate) continue;
    exactLabelSuffixes.add(candidate);
    lowerLabelSuffixes.add(candidate.toLowerCase());
  }

  const exactStemMatch = (value: string): boolean => {
    const rawStem = stripJsonExtension(value);
    const decodedStem = stripJsonExtension(decodeIdentityComponent(value));
    return (
      (decodedStem.length > 0 && exactLabelSuffixes.has(decodedStem)) ||
      (rawStem.length > 0 && exactLabelSuffixes.has(rawStem))
    );
  };
  const exactRawJsonMatch = (value: string): boolean => {
    if (!hasJsonExtension(value)) return false;
    const raw = value.trim();
    const decoded = decodeIdentityComponent(value).trim();
    return (
      (decoded.length > 0 && exactLabelSuffixes.has(decoded)) ||
      (raw.length > 0 && exactLabelSuffixes.has(raw))
    );
  };
  const ciMatchesLabel = (value: string): boolean => {
    const rawLower = value.trim().toLowerCase();
    const decodedLower = decodeIdentityComponent(value).trim().toLowerCase();
    const rawStemLower = stripJsonExtension(value).toLowerCase();
    const decodedStemLower = stripJsonExtension(decodeIdentityComponent(value)).toLowerCase();
    return (
      (rawLower.length > 0 && lowerLabelSuffixes.has(rawLower)) ||
      (decodedLower.length > 0 && lowerLabelSuffixes.has(decodedLower)) ||
      (rawStemLower.length > 0 && lowerLabelSuffixes.has(rawStemLower)) ||
      (decodedStemLower.length > 0 && lowerLabelSuffixes.has(decodedStemLower))
    );
  };
  const findLongestLabelMatch = (candidates: readonly string[]): string | null => {
    const unique = [...new Set(candidates.filter((value) => value.length > 0))].sort(
      (left, right) => right.length - left.length,
    );
    return (
      unique.find(exactStemMatch) ??
      unique.find(exactRawJsonMatch) ??
      unique.find(ciMatchesLabel) ??
      null
    );
  };

  // Resolve an account with optional trailing workspace (`rest` after any endpoint prefix).
  const resolveRestAfterEndpoint = (restParts: readonly string[]): readonly string[] => {
    if (restParts.length === 1) return restParts[0] ? [restParts[0]] : [];
    const first = restParts[0] ?? "";
    const full = restParts.join(":");
    if (restParts.length === 2) {
      const second = restParts[1] ?? "";
      if (
        exactStemMatch(full) ||
        exactRawJsonMatch(full) ||
        (ciMatchesLabel(full) && !ciMatchesLabel(first))
      ) {
        return [full];
      }
      if (!first) return [];
      if (isStandaloneEmail(first) || hasJsonExtension(first)) return [first];
      // Preserve legacy raw-colon `.json` accounts without touching a `.json` workspace alone.
      if (hasJsonExtension(second)) return [first, full];
      return [first];
    }
    const withoutLast = restParts.slice(0, -1).join(":");
    const matched = findLongestLabelMatch([full, withoutLast, first]);
    if (matched) return [matched];
    if (first && (isStandaloneEmail(first) || hasJsonExtension(first))) return [first];
    if (hasJsonExtension(restParts[restParts.length - 2]!)) return withoutLast ? [withoutLast] : [];
    if (hasJsonExtension(restParts[restParts.length - 1]!)) {
      return [first, full].filter((value) => value.length > 0);
    }
    return withoutLast ? [withoutLast] : first ? [first] : [];
  };

  // Report components are encoded once by the producer; normalize to raw IDs at the boundary.
  const finish = (
    primary: readonly string[],
    contextual: readonly string[] = [],
    ambiguous?: AmbiguousReportAlternative,
  ): ResolvedReportAccountComponents => {
    const decodedAlternative = ambiguous ? decodeIdentityComponent(ambiguous.alternative) : "";
    const decodedCurrent = ambiguous ? decodeIdentityComponent(ambiguous.current) : "";
    const ambiguousAlternative =
      decodedAlternative.length > 0 &&
      decodedCurrent.length > 0 &&
      !isStandaloneEmail(decodedAlternative) &&
      decodedAlternative.toLowerCase() !== decodedCurrent.toLowerCase()
        ? {
            alternative: decodedAlternative,
            current: decodedCurrent,
            ...(ambiguous?.requireFullAlternative ? { requireFullAlternative: true } : {}),
          }
        : undefined;
    return {
      primary: primary.filter((value) => value.length > 0).map(decodeIdentityComponent),
      contextual: contextual.filter((value) => value.length > 0).map(decodeIdentityComponent),
      ...(ambiguousAlternative ? { ambiguousAlternative } : {}),
    };
  };

  const remoteStripped = rawId.replace(/^devin:/i, "");
  const remoteMatch = remoteStripped.match(REMOTE_REPORT_PREFIX_RE);
  if (remoteMatch) {
    const hasPort = remoteMatch[2] !== undefined;
    const hasPath = remoteMatch[3] !== undefined && remoteMatch[3].length > 0;
    const afterPrefix = remoteStripped.slice(remoteMatch[0].length);
    // Bare origins without port/path escape numeric-leading accounts with `::` when a workspace follows.
    const rest =
      !hasPort && !hasPath && /^::\d+(?:\/|$|:)/.test(afterPrefix)
        ? afterPrefix.slice(2)
        : afterPrefix.slice(1);
    if (!rest) return { primary: [], contextual: [] };
    return finish(resolveRestAfterEndpoint(rest.split(":")));
  }

  const rawParts = rawId.split(":");
  if (rawParts.length === 1) return finish([rawParts[0]!]);
  if (rawParts.length === 2) return finish(rawParts[1] ? [rawParts[1]] : []);

  const hasDevinPrefix = rawParts[0]!.toLowerCase() === "devin";
  if (!hasDevinPrefix) {
    return finish(resolveRestAfterEndpoint(rawParts.slice(1)));
  }

  type PickOutcome =
    | {
        readonly selected: "withWs" | "noWs";
        readonly matchedLabel: boolean;
        readonly secondary?: string | undefined;
        readonly exactJsonSecondary?: boolean | undefined;
      }
    | {
        readonly selected: "unresolved";
        readonly candidates: readonly string[];
      };

  // Disambiguate `<prefix>:<withWs>:<noWs>` where `withWs` has a trailing workspace and `noWs` does not.
  const pickBetweenWithWsAndNoWs = (withWs: string, noWs: string): PickOutcome => {
    const decodedWithWs = decodeIdentityComponent(withWs).trim();
    const decodedNoWs = decodeIdentityComponent(noWs).trim();
    if (
      decodedWithWs.length > 0 &&
      decodedNoWs.length > 0 &&
      decodedWithWs.toLowerCase() === decodedNoWs.toLowerCase() &&
      decodedWithWs.toLowerCase() !== "devin"
    ) {
      return {
        selected: "withWs",
        matchedLabel: exactStemMatch(withWs) || exactRawJsonMatch(withWs),
      };
    }

    const altWithWs = withWs && withWs.toLowerCase() !== "devin" ? withWs : undefined;
    const withWsExactStem = exactStemMatch(withWs);
    const noWsExactStem = exactStemMatch(noWs);
    if (withWsExactStem && !noWsExactStem) {
      return { selected: "withWs", matchedLabel: true, secondary: noWs || undefined };
    }
    if (noWsExactStem && !withWsExactStem) {
      return { selected: "noWs", matchedLabel: true, secondary: altWithWs };
    }

    if (isStandaloneEmail(withWs)) {
      return { selected: "withWs", matchedLabel: false, secondary: noWs || undefined };
    }
    if (isStandaloneEmail(noWs)) {
      return { selected: "noWs", matchedLabel: false, secondary: withWs || undefined };
    }
    if (withWs.toLowerCase() === "devin" && noWs) return { selected: "noWs", matchedLabel: false };

    const withWsBare = isBareIdentityStem(withWs);
    const noWsBare = isBareIdentityStem(noWs);
    const withWsJson = hasJsonExtension(withWs);
    const noWsJson = hasJsonExtension(noWs);

    const withWsExactJson = exactRawJsonMatch(withWs);
    const noWsExactJson = exactRawJsonMatch(noWs);
    if (withWsExactJson && !noWsExactJson) {
      return { selected: "withWs", matchedLabel: true, secondary: noWs || undefined };
    }
    if (noWsExactJson && !withWsExactJson) {
      // Legacy `.json`-in-label fixtures only occur after a bare extensionless source prefix (e.g. `hub`).
      if (withWsBare && !withWsJson) {
        return { selected: "noWs", matchedLabel: true, secondary: altWithWs };
      }
      return {
        selected: "withWs",
        matchedLabel: false,
        secondary: noWs || undefined,
        exactJsonSecondary: !withWsJson,
      };
    }

    if (withWsJson) {
      return { selected: "withWs", matchedLabel: false, secondary: noWs || undefined };
    }

    if (noWsJson) {
      if (withWsBare) {
        return { selected: "noWs", matchedLabel: false, secondary: withWs || undefined };
      }
      return { selected: "withWs", matchedLabel: false, secondary: noWs || undefined };
    }

    if (!withWsBare && noWsBare) {
      return { selected: "withWs", matchedLabel: false, secondary: noWs || undefined };
    }
    return {
      selected: "unresolved",
      candidates: [withWs, noWs].filter((value) => value.length > 0),
    };
  };

  if (rawParts.length === 3) {
    const [, first = "", second = ""] = rawParts;
    const combined = `${first}:${second}`;
    if (
      exactStemMatch(combined) ||
      exactRawJsonMatch(combined) ||
      (ciMatchesLabel(combined) && !ciMatchesLabel(first) && !ciMatchesLabel(second))
    ) {
      return finish([combined]);
    }
    const picked = pickBetweenWithWsAndNoWs(first, second);
    if (picked.selected === "unresolved") {
      return finish([], picked.candidates);
    }
    const { selected, matchedLabel, secondary, exactJsonSecondary } = picked;
    const contextual = secondary ? [secondary] : [];
    if (selected === "noWs") {
      if (
        !matchedLabel &&
        hasJsonExtension(second) &&
        !hasJsonExtension(first) &&
        first.toLowerCase() !== "devin"
      ) {
        return finish([second, combined], contextual);
      }
      return finish(
        second ? [second] : [],
        contextual,
        matchedLabel && secondary && second
          ? { alternative: secondary, current: second }
          : undefined,
      );
    }
    return finish(
      first ? [first] : [],
      contextual,
      exactJsonSecondary && secondary && first
        ? { alternative: secondary, current: first, requireFullAlternative: true }
        : undefined,
    );
  }

  const collectPlausibleAlternatives = (
    current: string,
    candidates: readonly string[],
  ): {
    readonly contextual: readonly string[];
    readonly ambiguous?: AmbiguousReportAlternative | undefined;
  } => {
    const currentLower = current.toLowerCase();
    const contextual = candidates.filter(
      (value) =>
        value.length > 0 &&
        value.toLowerCase() !== currentLower &&
        !isStandaloneEmail(value) &&
        (hasJsonExtension(value) || !isBareIdentityStem(value)),
    );
    const fileAlt =
      !isStandaloneEmail(current) && !hasJsonExtension(current)
        ? contextual.find(hasJsonExtension)
        : undefined;
    return {
      contextual,
      ...(fileAlt
        ? { ambiguous: { alternative: fileAlt, current, requireFullAlternative: true } }
        : {}),
    };
  };

  if (rawParts.length === 4) {
    const [, p1 = "", p2 = "", p3 = ""] = rawParts;
    const rawNoWs = `${p1}:${p2}:${p3}`;
    const canonRawWithWs = `${p1}:${p2}`;
    const prefixedRawNoWs = `${p2}:${p3}`;
    const p1StrongJson = hasJsonExtension(p1) && !isBareIdentityStem(p1);
    const multiMatch = findLongestLabelMatch(
      p1StrongJson ? [rawNoWs, canonRawWithWs] : [rawNoWs, canonRawWithWs, prefixedRawNoWs],
    );
    if (multiMatch) return finish([multiMatch]);

    // Canonical `devin:<account>:<raw:workspace>` when `p1` is an unambiguous account token.
    if (p1 && (exactStemMatch(p1) || isStandaloneEmail(p1))) {
      const { contextual, ambiguous } = collectPlausibleAlternatives(p1, [p2, p3]);
      return finish([p1], contextual, ambiguous);
    }
    if (
      p1 &&
      p1StrongJson &&
      !exactStemMatch(p2) &&
      !exactRawJsonMatch(p2) &&
      !exactStemMatch(p3)
    ) {
      return finish([p1], p2 ? [p2] : []);
    }

    const picked = pickBetweenWithWsAndNoWs(p2, p3);
    if (picked.selected === "unresolved") {
      return finish([], picked.candidates);
    }
    const { selected, matchedLabel, secondary, exactJsonSecondary } = picked;
    const contextual = secondary ? [secondary] : [];
    if (selected === "noWs") {
      if (
        !matchedLabel &&
        hasJsonExtension(p3) &&
        !hasJsonExtension(p2) &&
        p2.toLowerCase() !== "devin"
      ) {
        return finish([p3, prefixedRawNoWs], contextual);
      }
      return finish(
        p3 ? [p3] : [],
        contextual,
        matchedLabel && secondary && p3 ? { alternative: secondary, current: p3 } : undefined,
      );
    }
    if (
      !matchedLabel &&
      hasJsonExtension(p2) &&
      !hasJsonExtension(p1) &&
      p1.toLowerCase() !== "devin"
    ) {
      return finish([p2, canonRawWithWs], contextual);
    }
    return finish(
      p2 ? [p2] : [],
      contextual,
      exactJsonSecondary && secondary && p2
        ? { alternative: secondary, current: p2, requireFullAlternative: true }
        : undefined,
    );
  }

  if (rawParts.length === 5) {
    const [, p1 = "", p2 = "", p3 = "", p4 = ""] = rawParts;
    const canonRawWithWs = `${p1}:${p2}:${p3}`;
    const prefixedRawWithWs = `${p2}:${p3}`;
    const envRawNoWs = `${p3}:${p4}`;
    const p2StrongJson = hasJsonExtension(p2) && !isBareIdentityStem(p2);
    const matched = findLongestLabelMatch(
      p2StrongJson
        ? [canonRawWithWs, prefixedRawWithWs, p2, p3]
        : [canonRawWithWs, prefixedRawWithWs, envRawNoWs, p2, p3],
    );
    if (matched) {
      if (matched === p2 || matched === p3) {
        const others = matched === p2 ? [p3, p4] : [p2, p4];
        const { contextual, ambiguous } = collectPlausibleAlternatives(matched, others);
        return finish([matched], contextual, ambiguous);
      }
      return finish([matched]);
    }
    if (isStandaloneEmail(p3)) return finish([p3]);
    if (isStandaloneEmail(p2)) return finish([p2]);
    if (p2StrongJson) return finish([p2], p3 ? [p3] : []);
    if (hasJsonExtension(p3) && !hasJsonExtension(p2) && p2.toLowerCase() !== "devin") {
      return finish([p3, prefixedRawWithWs]);
    }
    if (!hasJsonExtension(p3) && hasJsonExtension(p4)) {
      return finish(p3 ? [p3, envRawNoWs] : [envRawNoWs]);
    }
    return finish(p3 ? [p3] : []);
  }

  const p3 = rawParts[3] ?? "";
  const canonRawWithWs = rawParts.slice(1, -1).join(":");
  const prefixedRawWithWs = rawParts.slice(2, -1).join(":");
  const envRawWithWs = rawParts.slice(3, -1).join(":");
  const envRawNoWs = rawParts.slice(3).join(":");
  const p3StrongJson = hasJsonExtension(p3) && !isBareIdentityStem(p3);
  const matched = findLongestLabelMatch(
    p3StrongJson
      ? [canonRawWithWs, prefixedRawWithWs, envRawWithWs, p3]
      : [canonRawWithWs, prefixedRawWithWs, envRawWithWs, envRawNoWs, p3],
  );
  if (matched) return finish([matched]);
  if (p3 && (isStandaloneEmail(p3) || p3StrongJson)) {
    return finish([p3]);
  }
  return finish([envRawWithWs, prefixedRawWithWs]);
}

interface DevinSourceAccountLookup {
  readonly accountIds: readonly string[];
  readonly match: (reportAccountId: string) => string | null;
}

const EMPTY_DEVIN_SOURCE_LOOKUP: DevinSourceAccountLookup = {
  accountIds: [],
  match: () => null,
};

function createDevinSourceAccountLookup(
  sources: UsageLimitSourceSnapshots | undefined,
): DevinSourceAccountLookup {
  if (!sources || sources.length === 0) return EMPTY_DEVIN_SOURCE_LOOKUP;
  const accountIds = new Set<string>();
  const byCanonical = new Map<string, string>();
  const byRemote = new Map<string, string>();
  for (const source of sources) {
    const encodedSource = encodeIdentityComponent(String(source.id));
    for (const account of source.accounts) {
      const kind = usageLimitProviderKind(
        account.driver,
        account.usageLimits.windows,
        undefined,
        account.usageProviderKind,
      );
      if (kind !== "devin" || account.id.trim().length === 0) continue;
      accountIds.add(account.id);
      const canonical = sourceAccountPublicId(encodedSource, account);
      if (!byCanonical.has(canonical)) byCanonical.set(canonical, account.id);
      if (source.endpoint) {
        const remote = formatRemoteHubAccountPublicId(source.endpoint, account);
        if (!byRemote.has(remote)) byRemote.set(remote, account.id);
      }
    }
  }
  if (accountIds.size === 0) return EMPTY_DEVIN_SOURCE_LOOKUP;
  return {
    accountIds: [...accountIds],
    match: (reportAccountId: string): string | null => {
      const trimmed = reportAccountId.trim();
      if (!trimmed) return null;
      const exactCanonical = byCanonical.get(trimmed);
      if (exactCanonical !== undefined) return exactCanonical;
      const withoutDevinPrefix = trimmed.replace(/^devin:/i, "");
      const hasDevinPrefix = withoutDevinPrefix.length !== trimmed.length;
      if (hasDevinPrefix) {
        const prefixedCanonical = byCanonical.get(withoutDevinPrefix);
        if (prefixedCanonical !== undefined) return prefixedCanonical;
        const firstColon = withoutDevinPrefix.indexOf(":");
        if (firstColon > 0) {
          const envPrefixedCanonical = byCanonical.get(withoutDevinPrefix.slice(firstColon + 1));
          if (envPrefixedCanonical !== undefined) return envPrefixedCanonical;
        }
      }
      const exactRemote = byRemote.get(trimmed);
      if (exactRemote !== undefined) return exactRemote;
      if (hasDevinPrefix) {
        const prefixedRemote = byRemote.get(withoutDevinPrefix);
        if (prefixedRemote !== undefined) return prefixedRemote;
      }
      return null;
    },
  };
}

function collectOperandTokens(rawId: string): readonly string[] {
  const tokens = new Set<string>();
  for (const variant of collectAccountIdVariants(rawId)) {
    if (!variant || isStandaloneEmail(variant)) continue;
    tokens.add(variant.toLowerCase());
    if (hasJsonExtension(variant)) {
      const stem = stripJsonExtension(variant);
      if (stem && !isStandaloneEmail(stem)) tokens.add(stem.toLowerCase());
    }
  }
  return [...tokens];
}

function collectAlternativeEvidenceTokens(amb: AmbiguousReportAlternative): ReadonlySet<string> {
  if (amb.requireFullAlternative && hasJsonExtension(amb.alternative)) {
    return new Set(
      collectAccountIdVariants(amb.alternative)
        .filter((variant) => variant.length > 0 && !isStandaloneEmail(variant))
        .map((variant) => variant.toLowerCase()),
    );
  }
  return new Set(collectOperandTokens(amb.alternative));
}

function flipAmbiguousReportAccount(
  resolved: ResolvedReportAccountComponents,
  amb: AmbiguousReportAlternative,
): ResolvedReportAccountComponents {
  const altLower = amb.alternative.toLowerCase();
  const curLower = amb.current.toLowerCase();
  return {
    primary: [amb.alternative],
    contextual: [
      amb.current,
      ...resolved.contextual.filter((id) => {
        const lower = id.toLowerCase();
        return lower !== altLower && lower !== curLower;
      }),
    ],
  };
}

interface ExplicitOperandMatcher {
  readonly extract: (text: string) => ReadonlySet<string>;
}

function createExplicitOperandMatcher(rawIds: readonly string[]): ExplicitOperandMatcher | null {
  const pairGroups = new Map<string, JsonStemPairGroup>();
  const pairStems = new Map<string, Set<string>>();
  const tokens = new Set<string>();
  for (const rawId of rawIds) {
    addJsonStemPairs(rawId, pairGroups, pairStems);
    for (const token of collectOperandTokens(rawId)) {
      tokens.add(token);
    }
  }
  const unique = [...tokens].sort((left, right) => right.length - left.length);
  if (unique.length === 0) return null;
  const alts = unique.map(escapeRegExp).join("|");
  const quotedPairRegexes = buildQuotedPathPairRegexes(pairGroups);
  const pairBranches = buildJsonPairBranches(pairGroups, "");
  const pairRe = pairBranches ? new RegExp(`(?<![A-Za-z0-9_-])(?:${pairBranches})`, "gi") : null;
  const pathRe = new RegExp(`[/\\\\](${alts})${OPERAND_PATH_LOOKAHEAD}`, "gi");
  const keywordRe = new RegExp(
    `${OPERAND_KEYWORD_PREFIX}(${alts})(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9_-])`,
    "gi",
  );
  const keywordQuotedRe = new RegExp(`${OPERAND_KEYWORD_PREFIX}(['"\`])(${alts})\\1`, "gi");
  const verbRe = new RegExp(
    `${OPERAND_VERB_PREFIX}(${alts})${OPERAND_VERB_BOUNDARY_LOOKAHEAD}`,
    "gi",
  );
  const verbQuotedRe = new RegExp(`${OPERAND_VERB_PREFIX}(['"\`])(${alts})\\1`, "gi");
  return {
    extract: (text: string): ReadonlySet<string> => {
      const found = new Set<string>();
      for (const { quote, regex } of quotedPairRegexes) {
        for (const match of text.matchAll(regex)) {
          const parsed = parseMatchedJsonPair(match[2]!, pairStems, quote);
          if (parsed) found.add(parsed.file.toLowerCase());
        }
      }
      if (pairRe) {
        for (const match of text.matchAll(pairRe)) {
          const parsed = parseMatchedJsonPair(match[0], pairStems, "");
          if (parsed) found.add(parsed.file.toLowerCase());
        }
      }
      for (const match of text.matchAll(pathRe)) {
        if (match[1]) found.add(match[1].toLowerCase());
      }
      for (const match of text.matchAll(keywordRe)) {
        if (match[1]) found.add(match[1].toLowerCase());
      }
      for (const match of text.matchAll(keywordQuotedRe)) {
        if (match[2]) found.add(match[2].toLowerCase());
      }
      for (const match of text.matchAll(verbRe)) {
        if (match[1]) found.add(match[1].toLowerCase());
      }
      for (const match of text.matchAll(verbQuotedRe)) {
        if (match[2]) found.add(match[2].toLowerCase());
      }
      return found;
    },
  };
}

function resolveSingleDevinReportAccount(
  account: Pick<UsageLimitsReport["accounts"][number], "id" | "label" | "instanceId" | "limits">,
  lookup?: DevinSourceAccountLookup,
): ResolvedReportAccountComponents {
  if (account.instanceId) return { primary: [], contextual: [] };
  const matchedSourceAccountId = lookup?.match(account.id) ?? null;
  if (matchedSourceAccountId !== null) {
    return { primary: [matchedSourceAccountId], contextual: [] };
  }
  const resolved = resolveReportLinkedAccountComponents(account);
  const amb = resolved.ambiguousAlternative;
  const message = account.limits.unavailable?.message;
  if (amb && message) {
    const altTokens = collectAlternativeEvidenceTokens(amb);
    const curTokens = new Set(collectOperandTokens(amb.current));
    const found = createExplicitOperandMatcher([amb.alternative, amb.current])?.extract(message);
    if (found) {
      let hasAlt = false;
      let hasCur = false;
      for (const token of found) {
        if (altTokens.has(token)) hasAlt = true;
        if (curTokens.has(token)) hasCur = true;
      }
      if (hasAlt && !hasCur) {
        return flipAmbiguousReportAccount(resolved, amb);
      }
    }
  }
  return resolved;
}

function resolveReportDevinAccounts(
  report: UsageLimitsReport,
  lookup: DevinSourceAccountLookup,
): ReadonlyArray<ResolvedReportAccountComponents> {
  const results: ResolvedReportAccountComponents[] = new Array(report.accounts.length);
  const ambiguousIndices: number[] = [];
  const rowEvidence = new Map<number, { alt: boolean; cur: boolean }>();
  const matchedSourceAccountIds = new Set<string>();

  for (let index = 0; index < report.accounts.length; index += 1) {
    const account = report.accounts[index]!;
    const kind = usageLimitProviderKind(
      account.driver,
      account.limits.windows,
      account.instanceId,
      account.usageProviderKind,
    );
    if (kind !== "devin" || account.instanceId) {
      results[index] = { primary: [], contextual: [] };
      continue;
    }
    const matchedSourceAccountId = lookup.match(account.id);
    if (matchedSourceAccountId !== null) {
      matchedSourceAccountIds.add(matchedSourceAccountId);
      results[index] = { primary: [matchedSourceAccountId], contextual: [] };
      continue;
    }
    const resolved = resolveReportLinkedAccountComponents(account);
    results[index] = resolved;
    const amb = resolved.ambiguousAlternative;
    if (!amb) continue;
    ambiguousIndices.push(index);
    const evidence = { alt: false, cur: false };
    const message = account.limits.unavailable?.message;
    if (message) {
      const altTokens = collectAlternativeEvidenceTokens(amb);
      const curTokens = new Set(collectOperandTokens(amb.current));
      const found = createExplicitOperandMatcher([amb.alternative, amb.current])?.extract(message);
      if (found) {
        for (const token of found) {
          if (altTokens.has(token)) evidence.alt = true;
          if (curTokens.has(token)) evidence.cur = true;
        }
      }
    }
    rowEvidence.set(index, evidence);
  }

  if (ambiguousIndices.length > 0 && report.notices.length > 0) {
    // Index known operand variants by owning row (and unmatched source) once per batch.
    const ownersByToken = new Map<string, Set<number>>();
    const allRawIds = new Set<string>();
    const registerOwner = (rawId: string, ownerId: number) => {
      if (rawId) allRawIds.add(rawId);
      for (const token of collectOperandTokens(rawId)) {
        const owners = ownersByToken.get(token);
        if (owners) owners.add(ownerId);
        else ownersByToken.set(token, new Set([ownerId]));
      }
    };
    for (let index = 0; index < report.accounts.length; index += 1) {
      const resolved = results[index]!;
      for (const id of resolved.primary) registerOwner(id, index);
      for (const id of resolved.contextual) registerOwner(id, index);
    }
    let unmatchedSourceOwner = -1;
    for (const sourceAccountId of lookup.accountIds) {
      if (matchedSourceAccountIds.has(sourceAccountId)) continue;
      registerOwner(sourceAccountId, unmatchedSourceOwner);
      unmatchedSourceOwner -= 1;
    }

    const ambiguousTokensByRow = new Map<
      number,
      { readonly alt: ReadonlySet<string>; readonly cur: ReadonlySet<string> }
    >();
    for (const index of ambiguousIndices) {
      const amb = results[index]!.ambiguousAlternative!;
      ambiguousTokensByRow.set(index, {
        alt: collectAlternativeEvidenceTokens(amb),
        cur: new Set(collectOperandTokens(amb.current)),
      });
    }

    const matcher = createExplicitOperandMatcher([...allRawIds]);
    if (matcher) {
      for (const notice of report.notices) {
        const found = matcher.extract(notice);
        if (found.size === 0) continue;
        let uniqueRow: number | null = null;
        let ambiguousOwner = false;
        for (const token of found) {
          const owners = ownersByToken.get(token);
          if (!owners || owners.size !== 1) {
            ambiguousOwner = true;
            break;
          }
          const [owner] = owners;
          if (owner === undefined || owner < 0) {
            ambiguousOwner = true;
            break;
          }
          if (uniqueRow === null) uniqueRow = owner;
          else if (uniqueRow !== owner) {
            ambiguousOwner = true;
            break;
          }
        }
        if (ambiguousOwner || uniqueRow === null) continue;
        const rowTokens = ambiguousTokensByRow.get(uniqueRow);
        const evidence = rowEvidence.get(uniqueRow);
        if (!rowTokens || !evidence) continue;
        let noticeAlt = false;
        let noticeCur = false;
        for (const token of found) {
          if (rowTokens.alt.has(token)) noticeAlt = true;
          if (rowTokens.cur.has(token)) noticeCur = true;
        }
        if (noticeAlt) evidence.alt = true;
        if (noticeCur) evidence.cur = true;
      }
    }
  }

  for (const index of ambiguousIndices) {
    const resolved = results[index]!;
    const amb = resolved.ambiguousAlternative!;
    const evidence = rowEvidence.get(index);
    if (evidence?.alt && !evidence.cur) {
      results[index] = flipAmbiguousReportAccount(resolved, amb);
    }
  }

  return results;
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
  const lookup = createDevinSourceAccountLookup(sources);
  const ids = [...lookup.accountIds];
  const contextualIds: string[] = [];
  if (report) {
    for (const resolved of resolveReportDevinAccounts(report, lookup)) {
      ids.push(...resolved.primary);
      contextualIds.push(...resolved.contextual);
    }
  }
  return createDevinNoticeSanitizerWithContextual(ids, contextualIds);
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

function linkedAccountIdStems(primaryIds: readonly string[]): ReadonlySet<string> {
  const stems = new Set<string>();
  const addSingle = (value: string) => {
    if (!value) return;
    // Preserve standalone email labels so they stay behind the redacted toggle.
    if (isStandaloneEmail(value)) return;
    stems.add(value.toLowerCase());
    const withoutJson = stripJsonExtension(value);
    if (withoutJson && !isStandaloneEmail(withoutJson)) {
      stems.add(withoutJson.toLowerCase());
    }
  };
  for (const rawId of primaryIds) {
    for (const variant of collectAccountIdVariants(rawId)) {
      addSingle(variant);
    }
  }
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

function devinComposerSummarySegmentsWithPrimaryIds(
  account: UsageLimitsReport["accounts"][number],
  primaryIds: readonly string[],
): ReadonlyArray<DevinComposerSummarySegment> {
  if (account.instanceId) {
    const raw = account.displayName?.trim() ?? "";
    if (!raw || raw.toLowerCase() === "devin" || raw === String(account.instanceId)) {
      return [];
    }
    return [{ key: raw, text: raw, redacted: raw.includes("@") }];
  }
  const idStems = linkedAccountIdStems(primaryIds);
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
    if (lower === "devin") {
      continue;
    }
    push(part, false);
  }
  return segments;
}

/** @public */
export function devinComposerSummarySegments(
  account: UsageLimitsReport["accounts"][number],
  sources?: UsageLimitSourceSnapshots,
): ReadonlyArray<DevinComposerSummarySegment> {
  if (account.instanceId) {
    return devinComposerSummarySegmentsWithPrimaryIds(account, []);
  }
  const resolved = resolveSingleDevinReportAccount(
    account,
    createDevinSourceAccountLookup(sources),
  );
  return devinComposerSummarySegmentsWithPrimaryIds(account, resolved.primary);
}

/** @public */
export function devinComposerSummaries(
  report: UsageLimitsReport,
  sources?: UsageLimitSourceSnapshots,
): ReadonlyMap<string, DevinComposerSummary> {
  const entries: Array<{
    readonly accountId: string;
    readonly segments: ReadonlyArray<DevinComposerSummarySegment>;
    readonly baseLabel: string;
  }> = [];
  const seenAccountIds = new Set<string>();
  const needsLookup = report.accounts.some(
    (account) =>
      !account.instanceId &&
      usageLimitProviderKind(
        account.driver,
        account.limits.windows,
        account.instanceId,
        account.usageProviderKind,
      ) === "devin",
  );
  const resolvedByRow = needsLookup
    ? resolveReportDevinAccounts(report, createDevinSourceAccountLookup(sources))
    : null;
  for (let index = 0; index < report.accounts.length; index += 1) {
    const account = report.accounts[index]!;
    const kind = usageLimitProviderKind(
      account.driver,
      account.limits.windows,
      account.instanceId,
      account.usageProviderKind,
    );
    if (kind !== "devin" || seenAccountIds.has(account.id)) continue;
    seenAccountIds.add(account.id);
    const segments = devinComposerSummarySegmentsWithPrimaryIds(
      account,
      account.instanceId ? [] : (resolvedByRow?.[index]?.primary ?? []),
    );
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

const REMOTE_ENDPOINT_PARTS_RE = /^(https?:\/\/(?:\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?)(\/.*)?$/i;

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

  const groupToVisibleKey = new Map<symbol, string>();
  const sourceDriversByPublicKey = new Map<string, Set<string>>();
  const qualifiedVisibleKeyBySource = new Map<string, string>();
  for (const account of visibleDevinAccounts) {
    if (account.environments.length > 0 || !account.key.startsWith('["public-source",')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(account.key);
      if (
        Array.isArray(parsed) &&
        parsed.length >= 4 &&
        parsed[0] === "public-source" &&
        typeof parsed[1] === "string" &&
        typeof parsed[2] === "string" &&
        typeof parsed[3] === "string"
      ) {
        const baseQualified = encodeTupleKey("public-source", parsed[1], parsed[2], parsed[3]);
        if (!qualifiedVisibleKeyBySource.has(baseQualified)) {
          qualifiedVisibleKeyBySource.set(baseQualified, account.key);
        }
      }
    } catch {
      // Ignore keys that are not JSON-encoded source tuples.
    }
  }
  const resolveVisibleSourceKey = (
    account: UsageLimitSourceSnapshot["accounts"][number],
    kind: UsageProviderKind,
    identity: DevinUsageLimitReadingIdentity,
  ): string | null => {
    const direct = visibleByKey.get(identity.publicKey);
    if (direct !== undefined && direct.driver === account.driver) {
      return identity.publicKey;
    }
    const qualified = qualifiedVisibleKeyBySource.get(
      encodeTupleKey("public-source", account.driver, kind, identity.publicKey),
    );
    if (qualified !== undefined && visibleByKey.get(qualified)?.driver === account.driver) {
      return qualified;
    }
    return groupToVisibleKey.get(identity.group) ?? null;
  };
  const visibleLinkedSources = new Map<
    string,
    Array<{ readonly environmentLabel: string; readonly sourceLabel: string }>
  >();

  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits) continue;
      const identity = devinVisibility.nativeIdentity(environmentId, provider);
      if (!identity) continue;
      const direct = visibleByKey.get(identity.publicKey);
      if (direct !== undefined && direct.driver === provider.driver) {
        groupToVisibleKey.set(identity.group, identity.publicKey);
      }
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
        const identity = devinVisibility.sourceIdentity(environmentId, source, account);
        if (!identity) continue;
        let drivers = sourceDriversByPublicKey.get(identity.publicKey);
        if (!drivers) {
          drivers = new Set();
          sourceDriversByPublicKey.set(identity.publicKey, drivers);
        }
        drivers.add(account.driver);
        const visibleKey = resolveVisibleSourceKey(account, kind, identity);
        if (visibleKey !== null) groupToVisibleKey.set(identity.group, visibleKey);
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
        const identity = devinVisibility.sourceIdentity(environmentId, source, account);
        if (!identity) continue;
        const matchedVisibleKey = resolveVisibleSourceKey(account, kind, identity);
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
          const identity = devinVisibility.nativeIdentity(environmentId, provider);
          if (!identity) continue;
          const direct = visibleByKey.get(identity.publicKey);
          const matchedVisibleKey =
            direct !== undefined && direct.driver === provider.driver
              ? identity.publicKey
              : (groupToVisibleKey.get(identity.group) ?? null);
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
              identity.publicKey,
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
            const identity = devinVisibility.sourceIdentity(environmentId, source, account);
            if (!identity) continue;
            const matchedVisibleKey = resolveVisibleSourceKey(account, kind, identity);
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
              const unmatchedKey =
                (sourceDriversByPublicKey.get(identity.publicKey)?.size ?? 0) > 1
                  ? encodeTupleKey("public-source", account.driver, kind, identity.publicKey)
                  : identity.publicKey;
              addUnmatchedNotice(
                unmatchedKey,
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
