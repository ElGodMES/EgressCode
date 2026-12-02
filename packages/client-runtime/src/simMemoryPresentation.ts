import {
  normalizeSimMemoryText,
  SIM_DEFAULT_DOMAIN,
  SIM_DEFAULT_STATUS,
  SIM_LESSON_ROLES,
  SIM_MEMORY_DOMAINS,
  SIM_MEMORY_STATUSES,
  type EnvironmentId,
  type LessonRole,
  type SimMemoryRecord,
  type SimMemoryScope,
  type SimMemoryStatus,
  type SimModelStat,
  type SimTransferStatus,
} from "@egresscode/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type SimMemoryCanonicalDomain = (typeof SIM_MEMORY_DOMAINS)[number];

export interface SimMemoryRecordKey {
  readonly environmentId: EnvironmentId;
  readonly id: string;
}

export interface SimMemoryEnvironmentRecord {
  readonly environmentId: EnvironmentId;
  readonly record: SimMemoryRecord;
}

export interface SimMemoryRecordLineage {
  readonly supersedes: SimMemoryEnvironmentRecord | null;
  readonly supersededBy: ReadonlyArray<SimMemoryEnvironmentRecord>;
  readonly isSuperseded: boolean;
}

export interface SimModelStatSummary {
  readonly stat: SimModelStat;
  readonly verdictCount: number;
  readonly passRate: number | null;
  readonly hasEvidence: boolean;
  readonly isUntested: boolean;
}

export interface SimMemoryRecordStatsSummary {
  readonly totalInjections: number;
  readonly totalPasses: number;
  readonly totalFails: number;
  readonly totalRetries: number;
  readonly verdictCount: number;
  readonly passRate: number | null;
  readonly modelCount: number;
  readonly testedModelCount: number;
  readonly untestedModelCount: number;
  readonly confirmedModelCount: number;
  readonly adaptedModelCount: number;
  readonly regressedModelCount: number;
  readonly confirmedOrAdaptedModelCount: number;
  readonly transferSuccessRate: number | null;
  readonly overallTransferStatus: SimTransferStatus;
  readonly hasEvidence: boolean;
  readonly isLegacy: boolean;
}

export interface SimMemoryLedgerKpiSummary {
  readonly totalRecords: number;
  readonly latestRevisionCount: number;
  readonly activeRules: number;
  readonly globalRules: number;
  readonly projectRules: number;
  readonly retiredRules: number;
  readonly supersededRules: number;
  readonly legacyRules: number;
  readonly confirmedTransferRules: number;
  readonly regressedRules: number;
  readonly testedRules: number;
  readonly untestedRules: number;
  readonly transferCoverageRate: number | null;
  readonly totalInjections: number;
  readonly totalPasses: number;
  readonly totalFails: number;
  readonly totalRetries: number;
  readonly verdictCount: number;
  readonly passRate: number | null;
  readonly testedModelCount: number;
  readonly untestedModelCount: number;
  readonly confirmedModelCount: number;
  readonly adaptedModelCount: number;
  readonly regressedModelCount: number;
  readonly modelTransferRate: number | null;
}

export interface SimMemoryLedgerFilter {
  readonly query?: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly scope?: SimMemoryScope | undefined;
  readonly status?: SimMemoryStatus | undefined;
  readonly domain?: string | undefined;
  readonly model?: string | undefined;
  readonly role?: LessonRole | undefined;
  readonly problemGroup?: string | null | undefined;
  readonly transferStatus?: SimTransferStatus | undefined;
  readonly latestRevisionOnly?: boolean | undefined;
}

export interface SimMemoryFilterFacets {
  readonly domains: ReadonlyArray<string>;
  readonly models: ReadonlyArray<string>;
  readonly problemGroups: ReadonlyArray<string>;
  readonly hasUncategorized: boolean;
  readonly roles: ReadonlyArray<LessonRole>;
  readonly statuses: ReadonlyArray<SimMemoryStatus>;
}

export interface SimMemoryProblemGroup {
  readonly key: string;
  readonly problemGroup: string | null;
  readonly isUncategorized: boolean;
  readonly entries: ReadonlyArray<SimMemoryEnvironmentRecord>;
  readonly summary: SimMemoryLedgerKpiSummary;
}

const CANONICAL_DOMAIN_SET = new Set<string>(SIM_MEMORY_DOMAINS);

const STATUS_SORT_RANK: Record<SimMemoryStatus, number> = {
  active: 0,
  revised: 1,
  retired: 2,
  superseded: 3,
};

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareDisplayStrings(left: string, right: string): number {
  const foldedLeft = normalizeSimMemorySearchText(left);
  const foldedRight = normalizeSimMemorySearchText(right);
  return compareCodeUnits(foldedLeft, foldedRight) || compareCodeUnits(left, right);
}

interface ParsedTimestamp {
  readonly wholeSeconds: number;
  readonly fraction: string;
}

const ISO_TIMESTAMP_RE =
  /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?)?)?$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInGregorianMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function epochSecondsFromUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const daysSinceEpoch = era * 146_097 + doe - 719_468;
  return daysSinceEpoch * 86_400 + hour * 3_600 + minute * 60 + second;
}

function trimTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  return end === digits.length ? digits : digits.slice(0, end);
}

function parseTimestamp(value: string): ParsedTimestamp | null {
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (match === null) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const isEndOfDayMidnight = hour === 24 && minute === 0 && second === 0 && match[7] === undefined;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInGregorianMonth(year, month) ||
    (hour > 23 && !isEndOfDayMidnight) ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  // Interpret timezone-free ISO timestamps explicitly as UTC so ordering never depends on host TZ or global Date.
  let offsetMinutes = 0;
  if (match[9] !== undefined) {
    const offsetHours = Number(match[10]);
    const offsetMins = match[11] !== undefined ? Number(match[11]) : 0;
    if (offsetHours > 23 || offsetMins > 59) {
      return null;
    }
    offsetMinutes = (match[9] === "+" ? 1 : -1) * (offsetHours * 60 + offsetMins);
  }
  const utcSeconds =
    epochSecondsFromUtc(year, month, day, isEndOfDayMidnight ? 0 : hour, minute, second) +
    (isEndOfDayMidnight ? 86_400 : 0);
  return {
    wholeSeconds: utcSeconds - offsetMinutes * 60,
    fraction: match[7] !== undefined ? trimTrailingZeros(match[7]) : "",
  };
}

function compareIsoTimestampsDesc(left: string, right: string): number {
  const parsedLeft = parseTimestamp(left);
  const parsedRight = parseTimestamp(right);
  if (parsedLeft !== null && parsedRight !== null) {
    if (parsedLeft.wholeSeconds !== parsedRight.wholeSeconds) {
      return parsedLeft.wholeSeconds > parsedRight.wholeSeconds ? -1 : 1;
    }
    return compareCodeUnits(parsedRight.fraction, parsedLeft.fraction);
  }
  if (parsedLeft !== null) {
    return -1;
  }
  if (parsedRight !== null) {
    return 1;
  }
  return compareCodeUnits(right, left);
}

/** Collision-free composite key across environments even when IDs contain delimiters. */
export function simMemoryRecordSelectionKey(key: SimMemoryRecordKey): string {
  return JSON.stringify([key.environmentId, key.id]);
}

export function simMemoryRecordKeysEqual(
  left: SimMemoryRecordKey | null | undefined,
  right: SimMemoryRecordKey | null | undefined,
): boolean {
  if (left == null || right == null) {
    return left == null && right == null;
  }
  return left.environmentId === right.environmentId && left.id === right.id;
}

export function findSimMemoryRecord(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
  key: SimMemoryRecordKey,
): SimMemoryEnvironmentRecord | undefined {
  let match: SimMemoryEnvironmentRecord | undefined;
  for (const entry of entries) {
    if (entry.environmentId !== key.environmentId || entry.record.id !== key.id) {
      continue;
    }
    if (match === undefined || isNewerRevisionSnapshot(entry, match)) {
      match = entry;
    }
  }
  return match;
}

export function isCanonicalSimMemoryDomain(domain: string): domain is SimMemoryCanonicalDomain {
  return CANONICAL_DOMAIN_SET.has(domain);
}

export function effectiveSimMemoryDomain(record: Pick<SimMemoryRecord, "domain">): string {
  if (record.domain === undefined) {
    return SIM_DEFAULT_DOMAIN;
  }
  const normalized = normalizeSimMemoryText(record.domain).normalize("NFC");
  return normalized.length > 0 ? normalized : SIM_DEFAULT_DOMAIN;
}

/** Accent-preserving NFC identity key shared by facet creation and exact facet filtering. */
function normalizeSimMemoryFacetKey(value: string): string {
  return normalizeSimMemoryText(value).normalize("NFC").toLowerCase();
}

function choosePreferredFacetLabel(existing: string | undefined, candidate: string): string {
  if (existing === undefined) {
    return candidate;
  }
  return compareCodeUnits(candidate, existing) > 0 ? candidate : existing;
}

export function effectiveSimMemoryStatus(record: Pick<SimMemoryRecord, "status">): SimMemoryStatus {
  return record.status ?? SIM_DEFAULT_STATUS;
}

export function effectiveSimMemoryProblemGroup(
  record: Pick<SimMemoryRecord, "problemGroup">,
): string | null {
  if (record.problemGroup === undefined) {
    return null;
  }
  const normalized = normalizeSimMemoryText(record.problemGroup).normalize("NFC");
  return normalized.length > 0 ? normalized : null;
}

export function hasSimCausalFields(
  record: Pick<SimMemoryRecord, "rootCause" | "rationale" | "predicted" | "observed">,
): boolean {
  return (
    (record.rootCause !== undefined && normalizeSimMemoryText(record.rootCause).length > 0) ||
    (record.rationale !== undefined && normalizeSimMemoryText(record.rationale).length > 0) ||
    (record.predicted !== undefined && normalizeSimMemoryText(record.predicted).length > 0) ||
    (record.observed !== undefined && normalizeSimMemoryText(record.observed).length > 0)
  );
}

export function isLegacySimMemoryRecord(
  record: Pick<
    SimMemoryRecord,
    "rootCause" | "rationale" | "predicted" | "observed" | "modelStats"
  >,
): boolean {
  return !hasSimCausalFields(record) && record.modelStats.length === 0;
}

/**
 * Strips combining diacritical marks (`U+0300..U+036F`) after NFKD while re-composing NFC so
 * Latin accents fold without collapsing Japanese dakuten (`が` vs `か`) or Hangul syllables.
 */
export function normalizeSimMemorySearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function buildSearchHaystack(record: SimMemoryRecord): string {
  const parts: string[] = [
    record.id,
    record.lessonId,
    record.text,
    record.scope,
    effectiveSimMemoryStatus(record),
    effectiveSimMemoryDomain(record),
  ];
  if (record.rootCause !== undefined) parts.push(record.rootCause);
  if (record.rationale !== undefined) parts.push(record.rationale);
  if (record.predicted !== undefined) parts.push(record.predicted);
  if (record.observed !== undefined) parts.push(record.observed);
  if (record.model !== undefined) parts.push(record.model);
  if (record.providerInstanceId !== undefined) parts.push(record.providerInstanceId);
  if (record.problemGroup !== undefined) parts.push(record.problemGroup);
  if (record.severity !== undefined) parts.push(record.severity);
  if (record.roles !== undefined) parts.push(...record.roles);
  if (record.paths !== undefined) parts.push(...record.paths);
  for (const stat of record.modelStats) {
    parts.push(stat.model, stat.transferStatus);
    if (stat.providerInstanceId !== undefined) parts.push(stat.providerInstanceId);
    if (stat.lastObservedSummary !== undefined) parts.push(stat.lastObservedSummary);
  }
  return normalizeSimMemorySearchText(parts.join(" "));
}

export function matchesSimMemorySearch(record: SimMemoryRecord, query: string): boolean {
  const normalizedQuery = normalizeSimMemorySearchText(query);
  if (normalizedQuery.length === 0) {
    return true;
  }
  const haystack = buildSearchHaystack(record);
  const tokens = normalizedQuery.split(" ");
  return tokens.every((token) => haystack.includes(token));
}

function canonicalJsonValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonValue(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(compareCodeUnits);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonValue(record[key])}`).join(",")}}`;
}

function canonicalSimMemorySnapshotKey(entry: SimMemoryEnvironmentRecord): string {
  return canonicalJsonValue({
    environmentId: entry.environmentId,
    record: entry.record,
  });
}

// Total snapshot ordering across selection, lineage, sorting, and grouping:
// revision desc -> updatedAt instant desc -> status rank asc -> canonical sorted-key JSON asc.
function compareRevisionSnapshotsDesc(
  left: SimMemoryEnvironmentRecord,
  right: SimMemoryEnvironmentRecord,
): number {
  if (left.record.revision !== right.record.revision) {
    return left.record.revision > right.record.revision ? -1 : 1;
  }
  const updatedDiff = compareIsoTimestampsDesc(left.record.updatedAt, right.record.updatedAt);
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  const statusDiff =
    STATUS_SORT_RANK[effectiveSimMemoryStatus(left.record)] -
    STATUS_SORT_RANK[effectiveSimMemoryStatus(right.record)];
  if (statusDiff !== 0) {
    return statusDiff;
  }
  return compareCodeUnits(
    canonicalSimMemorySnapshotKey(left),
    canonicalSimMemorySnapshotKey(right),
  );
}

function isNewerRevisionSnapshot(
  candidate: SimMemoryEnvironmentRecord,
  existing: SimMemoryEnvironmentRecord,
): boolean {
  return compareRevisionSnapshotsDesc(candidate, existing) < 0;
}

/**
 * Resolves lineage strictly within the target record's own environment against the newest
 * snapshot of each environment-local ID so colliding IDs across environments never cross-link.
 */
export function resolveSimMemoryLineage(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
  target: SimMemoryEnvironmentRecord,
): SimMemoryRecordLineage {
  const newestById = new Map<string, SimMemoryEnvironmentRecord>();
  for (const entry of entries) {
    if (entry.environmentId !== target.environmentId) {
      continue;
    }
    const existing = newestById.get(entry.record.id);
    if (existing === undefined || isNewerRevisionSnapshot(entry, existing)) {
      newestById.set(entry.record.id, entry);
    }
  }
  const newestTarget = newestById.get(target.record.id);
  const effectiveTarget =
    newestTarget !== undefined && isNewerRevisionSnapshot(newestTarget, target)
      ? newestTarget
      : target;
  const supersedesId = effectiveTarget.record.supersedesId;
  const supersedes =
    supersedesId === undefined || supersedesId === effectiveTarget.record.id
      ? null
      : (newestById.get(supersedesId) ?? null);
  const supersededBy = sortSimMemoryRecords(
    [...newestById.values()].filter(
      (entry) =>
        entry.record.id !== effectiveTarget.record.id &&
        entry.record.supersedesId === effectiveTarget.record.id,
    ),
  );
  return {
    supersedes,
    supersededBy,
    isSuperseded: effectiveTarget.record.status === "superseded" || supersededBy.length > 0,
  };
}

interface ResolvedSimMemorySnapshotState {
  readonly latest: ReadonlyArray<SimMemoryEnvironmentRecord>;
  readonly superseded: ReadonlyArray<SimMemoryEnvironmentRecord>;
}

function resolveLatestSnapshotState(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
): ResolvedSimMemorySnapshotState {
  const newestByKey = new Map<string, SimMemoryEnvironmentRecord>();
  for (const entry of entries) {
    const key = simMemoryRecordSelectionKey({
      environmentId: entry.environmentId,
      id: entry.record.id,
    });
    const existing = newestByKey.get(key);
    if (existing === undefined || isNewerRevisionSnapshot(entry, existing)) {
      newestByKey.set(key, entry);
    }
  }
  const latestSnapshots = [...newestByKey.values()];
  const supersededKeys = new Set<string>();
  for (const entry of latestSnapshots) {
    if (entry.record.supersedesId !== undefined && entry.record.supersedesId !== entry.record.id) {
      supersededKeys.add(
        simMemoryRecordSelectionKey({
          environmentId: entry.environmentId,
          id: entry.record.supersedesId,
        }),
      );
    }
  }
  const latest: SimMemoryEnvironmentRecord[] = [];
  const superseded: SimMemoryEnvironmentRecord[] = [];
  for (const entry of latestSnapshots) {
    const key = simMemoryRecordSelectionKey({
      environmentId: entry.environmentId,
      id: entry.record.id,
    });
    if (entry.record.status === "superseded" || supersededKeys.has(key)) {
      superseded.push(entry);
    } else {
      latest.push(entry);
    }
  }
  return { latest, superseded };
}

/**
 * Returns only the latest revision per `(environmentId, id)` and drops any record superseded
 * by status or by a successor's `supersedesId` in the same environment.
 */
export function selectLatestRevisionRecords(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
): ReadonlyArray<SimMemoryEnvironmentRecord> {
  return resolveLatestSnapshotState(entries).latest;
}

export function summarizeSimModelStat(stat: SimModelStat): SimModelStatSummary {
  const verdictCount = stat.passes + stat.fails;
  const passRate = verdictCount > 0 ? stat.passes / verdictCount : null;
  const isUntested = stat.transferStatus === "untested" && verdictCount === 0;
  return {
    stat,
    verdictCount,
    passRate,
    hasEvidence: !isUntested,
    isUntested,
  };
}

export function summarizeSimMemoryRecordStats(
  record: SimMemoryRecord,
): SimMemoryRecordStatsSummary {
  let totalInjections = 0;
  let totalPasses = 0;
  let totalFails = 0;
  let totalRetries = 0;
  let testedModelCount = 0;
  let untestedModelCount = 0;
  let confirmedModelCount = 0;
  let adaptedModelCount = 0;
  let regressedModelCount = 0;

  for (const stat of record.modelStats) {
    totalInjections += stat.injections;
    totalPasses += stat.passes;
    totalFails += stat.fails;
    totalRetries += stat.retries;
    switch (stat.transferStatus) {
      case "confirmed":
        testedModelCount += 1;
        confirmedModelCount += 1;
        break;
      case "adapted":
        testedModelCount += 1;
        adaptedModelCount += 1;
        break;
      case "regressed":
        testedModelCount += 1;
        regressedModelCount += 1;
        break;
      case "untested":
        untestedModelCount += 1;
        break;
    }
  }

  const verdictCount = totalPasses + totalFails;
  const passRate = verdictCount > 0 ? totalPasses / verdictCount : null;
  const confirmedOrAdaptedModelCount = confirmedModelCount + adaptedModelCount;
  const transferSuccessRate =
    testedModelCount > 0 ? confirmedOrAdaptedModelCount / testedModelCount : null;
  const overallTransferStatus: SimTransferStatus =
    regressedModelCount > 0
      ? "regressed"
      : adaptedModelCount > 0
        ? "adapted"
        : confirmedModelCount > 0
          ? "confirmed"
          : "untested";

  return {
    totalInjections,
    totalPasses,
    totalFails,
    totalRetries,
    verdictCount,
    passRate,
    modelCount: record.modelStats.length,
    testedModelCount,
    untestedModelCount,
    confirmedModelCount,
    adaptedModelCount,
    regressedModelCount,
    confirmedOrAdaptedModelCount,
    transferSuccessRate,
    overallTransferStatus,
    hasEvidence: verdictCount > 0 || testedModelCount > 0,
    isLegacy: isLegacySimMemoryRecord(record),
  };
}

function summarizeResolvedSimMemoryLedger(
  totalRecords: number,
  latest: ReadonlyArray<SimMemoryEnvironmentRecord>,
  supersededRules: number,
): SimMemoryLedgerKpiSummary {
  let activeRules = 0;
  let globalRules = 0;
  let projectRules = 0;
  let retiredRules = 0;
  let legacyRules = 0;
  let confirmedTransferRules = 0;
  let regressedRules = 0;
  let testedRules = 0;
  let untestedRules = 0;
  let totalInjections = 0;
  let totalPasses = 0;
  let totalFails = 0;
  let totalRetries = 0;
  let testedModelCount = 0;
  let untestedModelCount = 0;
  let confirmedModelCount = 0;
  let adaptedModelCount = 0;
  let regressedModelCount = 0;

  for (const { record } of latest) {
    if (record.status === "retired") {
      retiredRules += 1;
      continue;
    }
    activeRules += 1;
    if (record.scope === "global") {
      globalRules += 1;
    } else {
      projectRules += 1;
    }

    const stats = summarizeSimMemoryRecordStats(record);
    if (stats.isLegacy) {
      legacyRules += 1;
    }
    if (stats.testedModelCount > 0) {
      testedRules += 1;
    } else {
      untestedRules += 1;
    }
    if (stats.confirmedOrAdaptedModelCount > 0) {
      confirmedTransferRules += 1;
    }
    if (stats.regressedModelCount > 0) {
      regressedRules += 1;
    }

    totalInjections += stats.totalInjections;
    totalPasses += stats.totalPasses;
    totalFails += stats.totalFails;
    totalRetries += stats.totalRetries;
    testedModelCount += stats.testedModelCount;
    untestedModelCount += stats.untestedModelCount;
    confirmedModelCount += stats.confirmedModelCount;
    adaptedModelCount += stats.adaptedModelCount;
    regressedModelCount += stats.regressedModelCount;
  }

  const verdictCount = totalPasses + totalFails;
  return {
    totalRecords,
    latestRevisionCount: latest.length,
    activeRules,
    globalRules,
    projectRules,
    retiredRules,
    supersededRules,
    legacyRules,
    confirmedTransferRules,
    regressedRules,
    testedRules,
    untestedRules,
    transferCoverageRate: testedRules > 0 ? confirmedTransferRules / testedRules : null,
    totalInjections,
    totalPasses,
    totalFails,
    totalRetries,
    verdictCount,
    passRate: verdictCount > 0 ? totalPasses / verdictCount : null,
    testedModelCount,
    untestedModelCount,
    confirmedModelCount,
    adaptedModelCount,
    regressedModelCount,
    modelTransferRate:
      testedModelCount > 0 ? (confirmedModelCount + adaptedModelCount) / testedModelCount : null,
  };
}

/**
 * Computes ledger KPIs strictly from latest active/revised revisions so superseded ancestors
 * and duplicate older snapshots never inflate counts, while excluding untested rows from rate
 * denominators (`null` instead of `0%` or `NaN`).
 */
export function summarizeSimMemoryLedger(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
): SimMemoryLedgerKpiSummary {
  const { latest, superseded } = resolveLatestSnapshotState(entries);
  return summarizeResolvedSimMemoryLedger(entries.length, latest, superseded.length);
}

function recordMatchesModel(record: SimMemoryRecord, normalizedModel: string): boolean {
  if (record.model !== undefined && normalizeSimMemoryFacetKey(record.model) === normalizedModel) {
    return true;
  }
  return record.modelStats.some(
    (stat) => normalizeSimMemoryFacetKey(stat.model) === normalizedModel,
  );
}

function recordMatchesTransferStatus(
  record: SimMemoryRecord,
  transferStatus: SimTransferStatus,
): boolean {
  if (transferStatus === "untested") {
    return (
      record.modelStats.length === 0 ||
      record.modelStats.some((stat) => stat.transferStatus === "untested")
    );
  }
  return record.modelStats.some((stat) => stat.transferStatus === transferStatus);
}

export function filterSimMemoryRecords(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
  filter: SimMemoryLedgerFilter,
): ReadonlyArray<SimMemoryEnvironmentRecord> {
  const base = filter.latestRevisionOnly ? selectLatestRevisionRecords(entries) : entries;
  const domainFilter = filter.domain === undefined ? "" : normalizeSimMemoryFacetKey(filter.domain);
  const modelFilter = filter.model === undefined ? "" : normalizeSimMemoryFacetKey(filter.model);
  const groupFilter =
    filter.problemGroup === undefined || filter.problemGroup === null
      ? filter.problemGroup
      : normalizeSimMemoryText(filter.problemGroup).normalize("NFC");
  const queryFilter = filter.query ?? "";

  return base.filter((entry) => {
    const { record } = entry;
    if (filter.environmentId !== undefined && entry.environmentId !== filter.environmentId) {
      return false;
    }
    if (filter.scope !== undefined && record.scope !== filter.scope) {
      return false;
    }
    if (filter.status !== undefined && effectiveSimMemoryStatus(record) !== filter.status) {
      return false;
    }
    if (
      domainFilter.length > 0 &&
      normalizeSimMemoryFacetKey(effectiveSimMemoryDomain(record)) !== domainFilter
    ) {
      return false;
    }
    if (modelFilter.length > 0 && !recordMatchesModel(record, modelFilter)) {
      return false;
    }
    if (filter.role !== undefined && !(record.roles?.includes(filter.role) ?? false)) {
      return false;
    }
    if (groupFilter === null) {
      if (effectiveSimMemoryProblemGroup(record) !== null) {
        return false;
      }
    } else if (groupFilter !== undefined && groupFilter.length > 0) {
      if (effectiveSimMemoryProblemGroup(record) !== groupFilter) {
        return false;
      }
    }
    if (
      filter.transferStatus !== undefined &&
      !recordMatchesTransferStatus(record, filter.transferStatus)
    ) {
      return false;
    }
    if (!matchesSimMemorySearch(record, queryFilter)) {
      return false;
    }
    return true;
  });
}

export function collectSimMemoryFilterFacets(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
): SimMemoryFilterFacets {
  const canonicalDomains = new Set<SimMemoryCanonicalDomain>();
  const customDomains = new Map<string, string>();
  const models = new Map<string, string>();
  const problemGroups = new Set<string>();
  const roles = new Set<LessonRole>();
  const statuses = new Set<SimMemoryStatus>();
  let hasUncategorized = false;

  for (const { record } of entries) {
    const domain = effectiveSimMemoryDomain(record);
    const domainKey = normalizeSimMemoryFacetKey(domain);
    if (isCanonicalSimMemoryDomain(domainKey)) {
      canonicalDomains.add(domainKey);
    } else {
      customDomains.set(domainKey, choosePreferredFacetLabel(customDomains.get(domainKey), domain));
    }
    if (record.model !== undefined) {
      const normalizedModel = normalizeSimMemoryText(record.model).normalize("NFC");
      if (normalizedModel.length > 0) {
        const modelKey = normalizeSimMemoryFacetKey(normalizedModel);
        models.set(modelKey, choosePreferredFacetLabel(models.get(modelKey), normalizedModel));
      }
    }
    for (const stat of record.modelStats) {
      const normalizedModel = normalizeSimMemoryText(stat.model).normalize("NFC");
      if (normalizedModel.length > 0) {
        const modelKey = normalizeSimMemoryFacetKey(normalizedModel);
        models.set(modelKey, choosePreferredFacetLabel(models.get(modelKey), normalizedModel));
      }
    }
    const group = effectiveSimMemoryProblemGroup(record);
    if (group === null) {
      hasUncategorized = true;
    } else {
      problemGroups.add(group);
    }
    for (const role of record.roles ?? []) {
      roles.add(role);
    }
    statuses.add(effectiveSimMemoryStatus(record));
  }

  return {
    domains: [
      ...SIM_MEMORY_DOMAINS.filter((domain) => canonicalDomains.has(domain)),
      ...[...customDomains.values()].sort(compareDisplayStrings),
    ],
    models: [...models.values()].sort(compareDisplayStrings),
    problemGroups: [...problemGroups].sort(compareDisplayStrings),
    hasUncategorized,
    roles: SIM_LESSON_ROLES.filter((role) => roles.has(role)),
    statuses: SIM_MEMORY_STATUSES.filter((status) => statuses.has(status)),
  };
}

/** Suggested domains for editor pickers: canonical defaults followed by any custom domains in use. */
export function collectSimMemorySuggestedDomains(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
): ReadonlyArray<string> {
  const customDomains = new Map<string, string>();
  for (const { record } of entries) {
    const domain = effectiveSimMemoryDomain(record);
    const domainKey = normalizeSimMemoryFacetKey(domain);
    if (!isCanonicalSimMemoryDomain(domainKey)) {
      customDomains.set(domainKey, choosePreferredFacetLabel(customDomains.get(domainKey), domain));
    }
  }
  return [...SIM_MEMORY_DOMAINS, ...[...customDomains.values()].sort(compareDisplayStrings)];
}

function compareDisplayRecordKeys(
  left: SimMemoryEnvironmentRecord,
  right: SimMemoryEnvironmentRecord,
): number {
  const statusDiff =
    STATUS_SORT_RANK[effectiveSimMemoryStatus(left.record)] -
    STATUS_SORT_RANK[effectiveSimMemoryStatus(right.record)];
  if (statusDiff !== 0) {
    return statusDiff;
  }
  const updatedDiff = compareIsoTimestampsDesc(left.record.updatedAt, right.record.updatedAt);
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  return (
    compareCodeUnits(left.environmentId, right.environmentId) ||
    compareCodeUnits(left.record.id, right.record.id)
  );
}

// Group snapshots under each identity's canonical display key so the canonical winner always
// sorts first within an identity while preserving a strict total order across identities.
export function sortSimMemoryRecords(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
): ReadonlyArray<SimMemoryEnvironmentRecord> {
  if (entries.length <= 1) {
    return [...entries];
  }
  const canonicalByKey = new Map<string, SimMemoryEnvironmentRecord>();
  const keyed = entries.map((entry) => {
    const key = simMemoryRecordSelectionKey({
      environmentId: entry.environmentId,
      id: entry.record.id,
    });
    const existing = canonicalByKey.get(key);
    if (existing === undefined || isNewerRevisionSnapshot(entry, existing)) {
      canonicalByKey.set(key, entry);
    }
    return { entry, key };
  });
  return keyed
    .map(({ entry, key }) => ({ entry, canonical: canonicalByKey.get(key) ?? entry }))
    .sort((left, right) => {
      if (left.canonical !== right.canonical) {
        const canonicalDiff = compareDisplayRecordKeys(left.canonical, right.canonical);
        if (canonicalDiff !== 0) {
          return canonicalDiff;
        }
      }
      return compareRevisionSnapshotsDesc(left.entry, right.entry);
    })
    .map((item) => item.entry);
}

/**
 * Groups records by normalized `problemGroup`, isolating records without a group into a trailing
 * `isUncategorized: true` bucket whose key cannot collide with a literal `"Uncategorized"` group.
 * Latest revision and supersession state are resolved across each environment before computing
 * group KPIs so moving a rule between groups never double-counts it.
 */
export function groupSimMemoryRecords(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
): ReadonlyArray<SimMemoryProblemGroup> {
  const { latest, superseded } = resolveLatestSnapshotState(entries);
  const latestByGroup = new Map<string, SimMemoryEnvironmentRecord[]>();
  const latestUncategorized: SimMemoryEnvironmentRecord[] = [];
  for (const entry of latest) {
    const group = effectiveSimMemoryProblemGroup(entry.record);
    if (group === null) {
      latestUncategorized.push(entry);
      continue;
    }
    const bucket = latestByGroup.get(group);
    if (bucket === undefined) {
      latestByGroup.set(group, [entry]);
    } else {
      bucket.push(entry);
    }
  }

  const supersededCountByGroup = new Map<string, number>();
  let supersededUncategorizedCount = 0;
  for (const entry of superseded) {
    const group = effectiveSimMemoryProblemGroup(entry.record);
    if (group === null) {
      supersededUncategorizedCount += 1;
      continue;
    }
    supersededCountByGroup.set(group, (supersededCountByGroup.get(group) ?? 0) + 1);
  }

  const named = new Map<string, SimMemoryEnvironmentRecord[]>();
  const uncategorized: SimMemoryEnvironmentRecord[] = [];

  for (const entry of entries) {
    const group = effectiveSimMemoryProblemGroup(entry.record);
    if (group === null) {
      uncategorized.push(entry);
      continue;
    }
    const bucket = named.get(group);
    if (bucket === undefined) {
      named.set(group, [entry]);
    } else {
      bucket.push(entry);
    }
  }

  const groups: SimMemoryProblemGroup[] = [...named.entries()]
    .sort(([left], [right]) => compareDisplayStrings(left, right))
    .map(([problemGroup, bucket]) => {
      const sorted = sortSimMemoryRecords(bucket);
      return {
        key: `group:${problemGroup}`,
        problemGroup,
        isUncategorized: false,
        entries: sorted,
        summary: summarizeResolvedSimMemoryLedger(
          sorted.length,
          latestByGroup.get(problemGroup) ?? [],
          supersededCountByGroup.get(problemGroup) ?? 0,
        ),
      };
    });

  if (uncategorized.length > 0) {
    const sorted = sortSimMemoryRecords(uncategorized);
    groups.push({
      key: "uncategorized",
      problemGroup: null,
      isUncategorized: true,
      entries: sorted,
      summary: summarizeResolvedSimMemoryLedger(
        sorted.length,
        latestUncategorized,
        supersededUncategorizedCount,
      ),
    });
  }

  return groups;
}

const CANONICAL_DOMAIN_LABELS: Record<SimMemoryCanonicalDomain, string> = {
  coding: msg("Coding"),
  review: msg("Review"),
  planning: msg("Planning"),
  testing: msg("Testing"),
  ui: msg("UI"),
  ops: msg("Ops"),
  general: msg("General"),
};

const STATUS_LABELS: Record<SimMemoryStatus, string> = {
  active: msg("Active"),
  revised: msg("Revised"),
  superseded: msg("Superseded"),
  retired: msg("Retired"),
};

const TRANSFER_STATUS_LABELS: Record<SimTransferStatus, string> = {
  untested: msg("Untested"),
  confirmed: msg("Confirmed"),
  adapted: msg("Adapted"),
  regressed: msg("Regressed"),
};

const SCOPE_LABELS: Record<SimMemoryScope, string> = {
  project: msg("Project"),
  global: msg("Global"),
};

export function simMemoryUncategorizedGroupLabel(resolve: MFunctionType = mFallback): string {
  return resolve(msg("Uncategorized"));
}

export function simMemoryDomainLabel(
  domain: string | undefined,
  resolve: MFunctionType = mFallback,
): string {
  const effective = effectiveSimMemoryDomain({ domain });
  const canonical = normalizeSimMemoryFacetKey(effective);
  return isCanonicalSimMemoryDomain(canonical)
    ? resolve(CANONICAL_DOMAIN_LABELS[canonical])
    : effective;
}

export function simMemoryStatusLabel(
  status: SimMemoryStatus,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(STATUS_LABELS[status]);
}

export function simMemoryTransferStatusLabel(
  status: SimTransferStatus,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(TRANSFER_STATUS_LABELS[status]);
}

export function simMemoryScopeLabel(
  scope: SimMemoryScope,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(SCOPE_LABELS[scope]);
}

export function simMemoryPassRatioLabel(
  summary: {
    readonly passes: number;
    readonly verdictCount: number;
    readonly passRate: number | null;
  },
  resolve: MFunctionType = mFallback,
): string {
  if (summary.verdictCount === 0 || summary.passRate === null) {
    return resolve(msg("Untested"));
  }
  return resolve(
    msg("{passes}/{total} ({percent}%)", {
      passes: summary.passes,
      total: summary.verdictCount,
      percent: Math.round(summary.passRate * 100),
    }),
  );
}
