import {
  NonNegativeInt,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  TrimmedNonEmptyString,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  UsageBucket,
  type UsageCategoryCost,
  UsageDay,
  UsageModelFilter,
  UsagePricing,
  type UsageProviderKind,
  UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@egresscode/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@egresscode/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import type { ProviderDriver } from "@egresscode/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@egresscode/provider-core/server/instanceEnvironment";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@egresscode/provider-core/server/usage";
import {
  canonicalModelFilter,
  mergeUsageCopies,
  resolveModelAliases,
  UsageAggregator,
} from "./usageAggregation.ts";
import type { ThreadPricing } from "./threadUsage.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import {
  DESKTOP_HOST_SCOPE_ENV,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  pruneScanCache,
  SCAN_CACHE_FILE_NAME,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

const textEncoder = new TextEncoder();

const TRANSCRIPT_READ_CONCURRENCY = 4;

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

const SETTLED_DAILY_SUMMARY_VERSION = 1 as const;
const SETTLED_DAILY_SUMMARY_FILE_NAME = "usage-settled-daily-summary-v1.json";
const SETTLED_HOURLY_SUMMARY_VERSION = 1 as const;
const SETTLED_HOURLY_SUMMARY_FILE_NAME = "usage-settled-hourly-summary-v1.json";
const MAX_SETTLED_HOURLY_RECORDS = 50_000;
const HOURLY_SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

const FileStatBinding = Schema.Struct({
  size: NonNegativeInt,
  mtimeMs: Schema.Finite,
});
type FileStatBinding = typeof FileStatBinding.Type;

const StrictUsageSummary = Schema.Struct({
  contractVersion: Schema.Literal(USAGE_CONTRACT_VERSION),
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: Schema.Array(UsageBucket),
  sources: Schema.Array(UsageSource),
  pricing: UsagePricing,
  scanDurationMs: NonNegativeInt,
  modelFilter: Schema.optional(UsageModelFilter),
});

const PersistedSettledDailySummary = Schema.Struct({
  version: Schema.Literal(SETTLED_DAILY_SUMMARY_VERSION),
  matchKey: TrimmedNonEmptyString,
  hostId: TrimmedNonEmptyString,
  retainedSinceMs: Schema.Finite,
  transcriptIdentity: Schema.String,
  cursorSourceIdentities: Schema.Array(Schema.String),
  contributingSourceIndices: Schema.Array(NonNegativeInt),
  scanCacheFileName: Schema.Literal(SCAN_CACHE_FILE_NAME),
  scanCache: FileStatBinding,
  ratesCache: Schema.NullOr(FileStatBinding),
  summary: StrictUsageSummary,
});
type PersistedSettledDailySummary = typeof PersistedSettledDailySummary.Type;

const decodePersistedSettledDailySummary = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedSettledDailySummary),
);
const encodePersistedSettledDailySummary = Schema.encodeEffect(
  Schema.fromJsonString(PersistedSettledDailySummary),
);

const PersistedSettledHourlySummary = Schema.Struct({
  version: Schema.Literal(SETTLED_HOURLY_SUMMARY_VERSION),
  contractVersion: Schema.Literal(USAGE_CONTRACT_VERSION),
  matchKey: TrimmedNonEmptyString,
  hostId: TrimmedNonEmptyString,
  sinceTimeMs: Schema.Finite,
  untilTimeMs: Schema.Finite,
  windowStartMs: Schema.Finite,
  retentionCutoffMs: Schema.Finite,
  readAt: Schema.String,
  transcriptIdentity: Schema.String,
  cursorSourceIdentities: Schema.Array(Schema.String),
  scanCacheFileName: Schema.Literal(SCAN_CACHE_FILE_NAME),
  scanCache: FileStatBinding,
  ratesCache: Schema.NullOr(FileStatBinding),
  pricing: UsagePricing,
  sources: Schema.Array(UsageSource),
  models: Schema.Array(Schema.String),
  sessions: Schema.Array(Schema.String),
  records: Schema.Array(Schema.Unknown),
});
type PersistedSettledHourlySummary = typeof PersistedSettledHourlySummary.Type;

const decodePersistedSettledHourlySummary = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedSettledHourlySummary),
);
const encodePersistedSettledHourlySummary = Schema.encodeEffect(
  Schema.fromJsonString(PersistedSettledHourlySummary),
);

interface HourlySubsetEntry {
  readonly sourceIndex: number;
  readonly record: UsageRecord;
}

function sameFileStatBinding(
  expected: FileStatBinding | null,
  actual: FileStatBinding | null,
): boolean {
  if (expected === null || actual === null) return expected === actual;
  return expected.size === actual.size && Object.is(expected.mtimeMs, actual.mtimeMs);
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validatePersistedSourcesAndPricing(args: {
  readonly sources: readonly UsageSource[];
  readonly cursorSourceIdentities: readonly string[];
  readonly pricing: UsagePricing;
  readonly ratesCache: FileStatBinding | null;
}): boolean {
  const expectedCursorIdentities: string[] = [];
  for (const source of args.sources) {
    if (source.refreshing === true || source.status === "partial") return false;
    if (source.fingerprint.provider === "cursor") {
      if (source.status !== "ok" || source.fingerprint.volumeId.length === 0) return false;
      expectedCursorIdentities.push(
        `${source.fingerprint.resolvedHomePath}\0${source.fingerprint.volumeId}`,
      );
    }
  }
  if (expectedCursorIdentities.length !== args.cursorSourceIdentities.length) return false;
  for (let index = 0; index < expectedCursorIdentities.length; index += 1) {
    if (expectedCursorIdentities[index] !== args.cursorSourceIdentities[index]) return false;
  }
  if (args.pricing.fetchedAt === null) {
    if (args.ratesCache !== null || args.pricing.status !== "unavailable") return false;
  } else if (args.ratesCache === null) {
    return false;
  }
  return true;
}

function isValidPersistedSettledDailySummary(value: PersistedSettledDailySummary): boolean {
  const { summary, contributingSourceIndices, cursorSourceIdentities, ratesCache } = value;
  if (summary.sinceDay >= summary.untilDay || summary.buckets.length === 0) return false;
  if (contributingSourceIndices.length === 0) return false;
  const seenIndices = new Set<number>();
  for (const index of contributingSourceIndices) {
    if (index >= summary.sources.length || seenIndices.has(index)) return false;
    seenIndices.add(index);
  }
  return validatePersistedSourcesAndPricing({
    sources: summary.sources,
    cursorSourceIdentities,
    pricing: summary.pricing,
    ratesCache,
  });
}

function smallestGrokCopy(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.min(held.reportedCostUsd, copy.reportedCostUsd);
  return {
    ...held,
    totals: {
      uncachedInputTokens: Math.min(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.min(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.min(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.min(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.min(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

function encodeHourlySubsetRecords(entries: readonly HourlySubsetEntry[]): {
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly records: readonly unknown[];
} {
  const models: string[] = [];
  const sessions: string[] = [];
  const modelIndex = new Map<string, number>();
  const sessionIndex = new Map<string, number>();
  const intern = (table: string[], index: Map<string, number>, value: string): number => {
    const existing = index.get(value);
    if (existing !== undefined) return existing;
    const next = table.length;
    table.push(value);
    index.set(value, next);
    return next;
  };
  const records = entries.map(({ sourceIndex, record }) => {
    const speedIndex = HOURLY_SPEEDS.indexOf(record.speed);
    const rateModelIndex =
      record.rateModel === undefined ? null : intern(models, modelIndex, record.rateModel);
    const cacheCreation1hTokens = record.cacheCreation1hTokens ?? null;
    const estimatedCategoryCostUsd =
      record.estimatedCategoryCostUsd === undefined
        ? null
        : [
            record.estimatedCategoryCostUsd.input,
            record.estimatedCategoryCostUsd.cacheRead,
            record.estimatedCategoryCostUsd.cacheWrite,
            record.estimatedCategoryCostUsd.output,
          ];
    const estimatedCacheSavingsUsd = record.estimatedCacheSavingsUsd ?? null;
    const tuple: unknown[] = [
      sourceIndex,
      record.timestampMs,
      intern(models, modelIndex, record.model),
      intern(sessions, sessionIndex, record.sessionId),
      record.totals.uncachedInputTokens,
      record.totals.cachedInputTokens,
      record.totals.cacheCreationTokens,
      record.totals.outputTokens,
      record.totals.reasoningTokens,
      record.reportedCostUsd,
      speedIndex === -1 ? 0 : speedIndex,
    ];
    if (estimatedCacheSavingsUsd !== null) {
      tuple.push(
        rateModelIndex,
        cacheCreation1hTokens,
        estimatedCategoryCostUsd,
        estimatedCacheSavingsUsd,
      );
    } else if (estimatedCategoryCostUsd !== null) {
      tuple.push(rateModelIndex, cacheCreation1hTokens, estimatedCategoryCostUsd);
    } else if (cacheCreation1hTokens !== null) {
      tuple.push(rateModelIndex, cacheCreation1hTokens);
    } else if (rateModelIndex !== null) {
      tuple.push(rateModelIndex);
    }
    return tuple;
  });
  return { models, sessions, records };
}

function decodeValidatedPersistedHourlySummary(
  value: PersistedSettledHourlySummary,
): readonly HourlySubsetEntry[] | null {
  const {
    sinceTimeMs,
    untilTimeMs,
    windowStartMs,
    retentionCutoffMs,
    sources,
    cursorSourceIdentities,
    pricing,
    ratesCache,
    models,
    sessions,
    records,
  } = value;
  const durationMs = untilTimeMs - sinceTimeMs;
  if (
    durationMs <= 0 ||
    durationMs > MAX_HOURLY_WINDOW_MS ||
    !Object.is(windowStartMs, sinceTimeMs - MTIME_SLACK_MS) ||
    retentionCutoffMs < 0 ||
    records.length === 0 ||
    records.length > MAX_SETTLED_HOURLY_RECORDS
  ) {
    return null;
  }
  if (
    !validatePersistedSourcesAndPricing({
      sources,
      cursorSourceIdentities,
      pricing,
      ratesCache,
    })
  ) {
    return null;
  }

  const decoded: HourlySubsetEntry[] = [];
  for (const raw of records) {
    if (!Array.isArray(raw) || raw.length < 11 || raw.length > 15) return null;
    const sourceIndex = raw[0];
    const timestampMs = raw[1];
    const modelIdx = raw[2];
    const sessionIdx = raw[3];
    const uncachedInputTokens = raw[4];
    const cachedInputTokens = raw[5];
    const cacheCreationTokens = raw[6];
    const outputTokens = raw[7];
    const reasoningTokens = raw[8];
    const reportedCostUsd = raw[9];
    const speedIdx = raw[10];
    if (
      !isSafeNonNegativeInt(sourceIndex) ||
      sourceIndex >= sources.length ||
      !isFiniteNumber(timestampMs) ||
      timestampMs < sinceTimeMs ||
      timestampMs >= untilTimeMs ||
      !isSafeNonNegativeInt(modelIdx) ||
      modelIdx >= models.length ||
      !isSafeNonNegativeInt(sessionIdx) ||
      sessionIdx >= sessions.length ||
      !isSafeNonNegativeInt(uncachedInputTokens) ||
      !isSafeNonNegativeInt(cachedInputTokens) ||
      !isSafeNonNegativeInt(cacheCreationTokens) ||
      !isSafeNonNegativeInt(outputTokens) ||
      !isSafeNonNegativeInt(reasoningTokens) ||
      (reportedCostUsd !== null && !isFiniteNumber(reportedCostUsd)) ||
      !isSafeNonNegativeInt(speedIdx) ||
      speedIdx >= HOURLY_SPEEDS.length
    ) {
      return null;
    }
    const model = models[modelIdx]!;
    if (model.trim().length === 0) return null;
    const sessionId = sessions[sessionIdx]!;
    const speed = HOURLY_SPEEDS[speedIdx]!;

    const rawRateModelIdx = raw[11];
    let rateModel: string | undefined;
    if (rawRateModelIdx !== undefined && rawRateModelIdx !== null) {
      if (!isSafeNonNegativeInt(rawRateModelIdx) || rawRateModelIdx >= models.length) return null;
      rateModel = models[rawRateModelIdx]!;
    }

    const rawCacheCreation1h = raw[12];
    let cacheCreation1hTokens: number | undefined;
    if (rawCacheCreation1h !== undefined && rawCacheCreation1h !== null) {
      if (!isSafeNonNegativeInt(rawCacheCreation1h)) return null;
      cacheCreation1hTokens = rawCacheCreation1h;
    }

    const rawCategoryCost = raw[13];
    let estimatedCategoryCostUsd: UsageCategoryCost | undefined;
    if (rawCategoryCost !== undefined && rawCategoryCost !== null) {
      if (
        !Array.isArray(rawCategoryCost) ||
        rawCategoryCost.length !== 4 ||
        !isFiniteNumber(rawCategoryCost[0]) ||
        !isFiniteNumber(rawCategoryCost[1]) ||
        !isFiniteNumber(rawCategoryCost[2]) ||
        !isFiniteNumber(rawCategoryCost[3])
      ) {
        return null;
      }
      estimatedCategoryCostUsd = {
        input: rawCategoryCost[0],
        cacheRead: rawCategoryCost[1],
        cacheWrite: rawCategoryCost[2],
        output: rawCategoryCost[3],
      };
    }

    const rawCacheSavings = raw[14];
    let estimatedCacheSavingsUsd: number | undefined;
    if (rawCacheSavings !== undefined && rawCacheSavings !== null) {
      if (!isFiniteNumber(rawCacheSavings)) return null;
      estimatedCacheSavingsUsd = rawCacheSavings;
    }

    decoded.push({
      sourceIndex,
      record: {
        provider: sources[sourceIndex]!.fingerprint.provider,
        timestampMs,
        model,
        ...(rateModel === undefined ? {} : { rateModel }),
        sessionId,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens,
        },
        ...(cacheCreation1hTokens === undefined ? {} : { cacheCreation1hTokens }),
        reportedCostUsd,
        ...(estimatedCategoryCostUsd === undefined ? {} : { estimatedCategoryCostUsd }),
        ...(estimatedCacheSavingsUsd === undefined ? {} : { estimatedCacheSavingsUsd }),
        speed,
        dedupeKey: null,
      },
    });
  }
  return decoded;
}

function isCompatibleHourlyBounds(args: {
  readonly savedSinceTimeMs: number;
  readonly savedUntilTimeMs: number;
  readonly savedWindowStartMs: number;
  readonly savedRetentionCutoffMs: number;
  readonly requestedSinceTimeMs: number;
  readonly requestedUntilTimeMs: number;
  readonly windowStartMs: number;
  readonly retentionCutoffMs: number;
}): boolean {
  if (args.requestedSinceTimeMs < args.savedSinceTimeMs) return false;
  if (args.requestedSinceTimeMs >= args.savedUntilTimeMs) return false;
  if (args.requestedUntilTimeMs <= args.requestedSinceTimeMs) return false;
  if (
    (args.retentionCutoffMs > args.windowStartMs ||
      args.savedRetentionCutoffMs > args.savedWindowStartMs) &&
    args.retentionCutoffMs !== args.savedRetentionCutoffMs
  ) {
    return false;
  }
  return true;
}

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly { readonly records: readonly UsageRecord[] }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
    readonly threadPricing: Effect.Effect<ThreadPricing>;
  }
>()("ec/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const digest =
    Option.getOrUndefined(yield* Effect.serviceOption(Digest.Digest)) ??
    (yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto)));
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostHome = yield* HostProcess.HomeDirectory;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  let cacheVersion = 0;
  const markCacheChanged = (onCacheChange?: () => void) => {
    cacheDirty = true;
    cacheVersion += 1;
    onCacheChange?.();
  };
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const settledDailySummaryPath = path.join(config.stateDir, SETTLED_DAILY_SUMMARY_FILE_NAME);
  const settledHourlySummaryPath = path.join(config.stateDir, SETTLED_HOURLY_SUMMARY_FILE_NAME);
  const readFileStatBinding = (filePath: string): Effect.Effect<FileStatBinding | null> =>
    fileSystem.stat(filePath).pipe(
      Effect.map((info): FileStatBinding | null => {
        const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
        if (info.type !== "File" || mtimeMs === undefined || !Number.isFinite(mtimeMs)) {
          return null;
        }
        return { size: Number(info.size), mtimeMs };
      }),
      Effect.catchCause(() => Effect.succeed(null)),
    );
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);
  let scanCacheLoaded = false;
  let ratesFetchedInProcess = false;
  let settledStartupSnapshotDirty = false;
  let settledDailyOnDiskKnownAbsent = false;
  let settledHourlyOnDiskKnownAbsent = false;
  const removeSettledDailySummaryFile = Effect.suspend(() =>
    settledDailyOnDiskKnownAbsent
      ? Effect.void
      : fileSystem.remove(settledDailySummaryPath).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.void,
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              settledDailyOnDiskKnownAbsent = true;
            }),
          ),
          Effect.ignore,
        ),
  );
  const removeSettledHourlySummaryFile = Effect.suspend(() =>
    settledHourlyOnDiskKnownAbsent
      ? Effect.void
      : fileSystem.remove(settledHourlySummaryPath).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.void,
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              settledHourlyOnDiskKnownAbsent = true;
            }),
          ),
          Effect.ignore,
        ),
  );
  const removeAllSettledSummaryFiles = Effect.all([
    removeSettledDailySummaryFile,
    removeSettledHourlySummaryFile,
  ]).pipe(Effect.asVoid);
  const hasPossibleSettledSummaryOnDisk = () =>
    !settledDailyOnDiskKnownAbsent || !settledHourlyOnDiskKnownAbsent;
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["ECCODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  interface RateSnapshot {
    readonly rates: RateTable;
    readonly fetchedAtMs: number | null;
    readonly status: UsagePricing["status"];
  }
  interface InflightRatesFetch {
    readonly loaded: Deferred.Deferred<void>;
    readonly done: Deferred.Deferred<void>;
  }
  let currentRates: RateSnapshot = {
    rates: new Map(),
    fetchedAtMs: null,
    status: "unavailable",
  };
  interface SettledDailySummary {
    readonly kind: "day";
    readonly matchKey: string;
    readonly retainedSinceMs: number;
    readonly rateSnapshot: RateSnapshot;
    readonly cacheVersion: number;
    readonly transcriptIdentity: string;
    readonly cursorSourceIdentities: readonly string[];
    readonly contributingSourceIndices: ReadonlySet<number>;
    readonly summary: UsageSummary;
  }
  interface SettledHourlySummary {
    readonly kind: "hour";
    readonly matchKey: string;
    readonly sinceTimeMs: number;
    readonly untilTimeMs: number;
    readonly windowStartMs: number;
    readonly retentionCutoffMs: number;
    readonly readAt: string;
    readonly rateSnapshot: RateSnapshot;
    readonly cacheVersion: number;
    readonly transcriptIdentity: string;
    readonly cursorSourceIdentities: readonly string[];
    readonly pricing: UsagePricing;
    readonly sources: readonly UsageSource[];
    readonly records: readonly HourlySubsetEntry[];
  }
  type SettledStartupSnapshot = SettledDailySummary | SettledHourlySummary;
  let settledStartupSnapshot: SettledStartupSnapshot | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let inflightRatesFetch: InflightRatesFetch | null = null;

  const pricingOf = (snapshot: RateSnapshot): UsagePricing => ({
    status: snapshot.status,
    source: LITELLM_RATES_URL,
    fetchedAt:
      snapshot.fetchedAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(snapshot.fetchedAtMs)),
    knownModels: snapshot.rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null),
      ),
    );

  // Loaded independently of network fetches so a provisional answer can price with saved rates.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        currentRates = { rates: parsed, fetchedAtMs: saved.fetchedAtMs, status: "cached" };
      }),
      Effect.ignoreCause,
    ),
  );

  const needsRatesFetch = (now: number, force: boolean): boolean => {
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    if (currentRates.fetchedAtMs !== null && now - currentRates.fetchedAtMs < maxAgeMs) {
      return false;
    }
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) {
      return false;
    }
    return true;
  };

  const loadRates = Effect.fn("UsageService.loadRates")(function* (
    force: boolean,
    loaded?: Deferred.Deferred<void>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* loadSavedRates;
    if (!needsRatesFetch(now, force)) {
      if (loaded !== undefined) yield* Deferred.succeed(loaded, undefined);
      return;
    }

    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (currentRates.rates.size > 0 && currentRates.status !== "cached") {
        currentRates = { ...currentRates, status: "cached" };
      }
      if (loaded !== undefined) yield* Deferred.succeed(loaded, undefined);
      return;
    }

    currentRates = {
      rates: fetched.parsed,
      fetchedAtMs: now,
      status: "fresh",
    };
    ratesFetchedInProcess = true;
    settledStartupSnapshot = null;
    ratesLastFailedAtMs = null;
    if (loaded !== undefined) yield* Deferred.succeed(loaded, undefined);

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
    yield* Effect.suspend(() =>
      settledStartupSnapshot === null ? removeAllSettledSummaryFiles : Effect.void,
    ).pipe(persistLock.withPermit);
  });

  const startRatesLoad = Effect.fn("UsageService.startRatesLoad")(function* (force: boolean) {
    yield* loadSavedRates;
    const now = yield* Clock.currentTimeMillis;
    const started = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (inflightRatesFetch !== null) {
          return { fetch: inflightRatesFetch, created: false } as const;
        }
        if (!needsRatesFetch(now, force)) return null;
        const fetch: InflightRatesFetch = {
          loaded: Deferred.makeUnsafe<void>(),
          done: Deferred.makeUnsafe<void>(),
        };
        inflightRatesFetch = fetch;
        // Scope to the service so caller departure cannot cancel the shared fetch, while shutdown stops late writes.
        yield* restore(loadRates(force, fetch.loaded)).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (inflightRatesFetch === fetch) inflightRatesFetch = null;
              return Deferred.succeed(fetch.loaded, undefined).pipe(
                Effect.andThen(Deferred.succeed(fetch.done, undefined)),
              );
            }),
          ),
          Effect.forkIn(serviceScope),
        );
        return { fetch, created: true } as const;
      }),
    );
    if (started === null) return null;
    if (started.created) yield* Effect.yieldNow;
    return started.fetch;
  });

  const ensureRates = Effect.fn("UsageService.ensureRates")(function* (force: boolean) {
    const fetch = yield* startRatesLoad(force);
    if (fetch !== null) yield* Deferred.await(fetch.done);
  });

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, with loadRates keeping RATES_REFRESH_FLOOR_MS between attempts.
  const checkedUnlistedModels = new Set<string>();
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
    wait: boolean,
  ) {
    const unlisted = [...models].filter(
      (model) => !checkedUnlistedModels.has(model) && isUnlistedModel(currentRates.rates, model),
    );
    if (unlisted.length === 0) return null;
    const fetch = yield* startRatesLoad(true);
    if (fetch !== null) {
      if (wait) {
        yield* Deferred.await(fetch.done);
      } else if (!(yield* Deferred.isDone(fetch.loaded))) {
        return fetch;
      }
    }
    const now = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (
      currentRates.fetchedAtMs === null ||
      now - currentRates.fetchedAtMs >= RATES_REFRESH_FLOOR_MS
    ) {
      return null;
    }
    for (const model of unlisted) checkedUnlistedModels.add(model);
    return null;
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.map(() => pricingOf(currentRates)),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  const threadPricing = Effect.gen(function* () {
    const fetch = yield* startRatesLoad(false);
    // Serve saved rates during a refresh. Only the first load needs the network result.
    if (fetch !== null && currentRates.rates.size === 0) yield* Deferred.await(fetch.loaded);
    const settings = yield* readSettings.pipe(Effect.orElseSucceed(() => null));
    return {
      rates: currentRates.rates,
      priceOverrides: createOverrideRateTable(settings?.usagePriceOverrides ?? {}),
      modelAliases: resolveModelAliases(settings?.usageModelAliases ?? {}),
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
    } satisfies ThreadPricing;
  }).pipe(Effect.withSpan("UsageService.threadPricing"));

  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
  ) {
    const entries: Array<
      readonly [ProviderInstanceId, Pick<ProviderInstanceConfig, "config" | "environment">, boolean]
    > = Object.entries(settings.providerInstances)
      .filter(([, instance]) => instance.driver === driver.driverKind)
      .map(([id, instance]) => [ProviderInstanceId.make(id), instance, true] as const);
    // History in the driver's default home stays counted after every instance moves elsewhere; readers dedupe shared directories.
    entries.push([ProviderInstanceId.make(driver.driverKind), {}, false]);
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* ([instanceId, instance, configured]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId,
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured,
        };
        return instanceConfig;
      }),
    );
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    for (const { driver, reader } of transcriptReaders) {
      const { provider, format } = reader;
      const directories = yield* Effect.forEach(
        yield* usageInstances(driver, settings),
        (instance) => reader.directories(instance, { awaitRefresh }),
      );
      for (const { dir: directory, fileName, refreshing } of directories.flat()) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* fileSystem
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const hasRetainedHistory = fileCache
          .entries()
          .some(
            ([filePath, entry]) =>
              entry.provider === provider &&
              entry.mtimeMs >= retentionCutoffMs &&
              (entry.records.length + entry.tailRecords.length > 0 || entry.malformedRecords > 0) &&
              isWithinDirectory(filePath, dir),
          );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        if (previous?.dir !== dir || previous.volumeId !== volumeId) {
          sourceCache.set(sourceKey, { dir, volumeId });
          markCacheChanged();
        }
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  // Read-only probe for startup provisional reuse before ensureScanCacheLoaded populates sourceCache.
  const probeTranscriptDirs = Effect.fn("UsageService.probeTranscriptDirs")(function* (
    settings: ServerSettingsValue,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    for (const { driver, reader } of transcriptReaders) {
      const { provider, format } = reader;
      const directories = yield* Effect.forEach(
        yield* usageInstances(driver, settings),
        (instance) => reader.directories(instance, { awaitRefresh: false }),
      );
      for (const { dir: directory, fileName, refreshing } of directories.flat()) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const dir = yield* fileSystem
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => directory));
        const volumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      let document = yield* readDocument(scanCachePath);
      const current = document !== null;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        document = yield* readDocument(path.join(config.stateDir, fileName));
        cacheDirty = document !== null;
      }
      if (document !== null) {
        const decoded = decodeScanCache(document, transcriptFormats);
        for (const [path, entry] of decoded) fileCache.set(path, entry);
        const saved = (document as { readonly files?: unknown }).files;
        const complete =
          typeof saved === "object" && saved !== null && Object.keys(saved).length === decoded.size;
        const sources = decodeCachedSources(document);
        if (Option.isSome(sources)) {
          for (const [key, source] of Object.entries(sources.value.sources))
            sourceCache.set(key, source);
          // Coverage describes the saved files, so it needs every one, in this version's format.
          if (current && complete && fileCache.size > 0) {
            for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
              coveredSince.set(key, since);
          }
        }
      }
      scanCacheLoaded = true;
    }),
  );

  const writeScanCache = makeScanCacheWriter();

  // The saved cache supersedes older versions. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    const tempPrefixes = [
      SCAN_CACHE_FILE_NAME,
      SETTLED_DAILY_SUMMARY_FILE_NAME,
      SETTLED_HOURLY_SUMMARY_FILE_NAME,
      ...LEGACY_SCAN_CACHE_FILE_NAMES,
    ].map((fileName) => `${fileName}.`);
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    let scanCacheWriteFailed = false;
    if (cacheDirty) {
      cacheDirty = false;
      yield* Effect.sync(() =>
        writeScanCache(fileCache, {
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      ).pipe(
        Effect.flatMap((contents) => writeCacheFile(scanCachePath, contents)),
        Effect.andThen(
          Effect.suspend(() => {
            if (supersededFilesRemoved) return Effect.void;
            supersededFilesRemoved = true;
            return removeSupersededCacheFiles;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
            scanCacheWriteFailed = true;
          }),
        ),
      );
      if (
        !scanCacheWriteFailed &&
        (settledStartupSnapshot === null ||
          settledStartupSnapshot.cacheVersion !== cacheVersion ||
          settledStartupSnapshot.rateSnapshot !== currentRates)
      ) {
        settledStartupSnapshot = null;
        if (hasPossibleSettledSummaryOnDisk()) settledStartupSnapshotDirty = true;
      }
    }

    if (settledStartupSnapshotDirty && !scanCacheWriteFailed && !cacheDirty) {
      settledStartupSnapshotDirty = false;
      const candidate = settledStartupSnapshot;
      if (
        candidate === null ||
        fileCache.size === 0 ||
        candidate.cacheVersion !== cacheVersion ||
        candidate.rateSnapshot !== currentRates
      ) {
        yield* removeAllSettledSummaryFiles;
      } else {
        const [scanCacheStat, ratesCacheStat] = yield* Effect.all([
          readFileStatBinding(scanCachePath),
          readFileStatBinding(ratesCachePath),
        ]);
        const ratesBindingMatches =
          candidate.rateSnapshot.fetchedAtMs === null
            ? ratesCacheStat === null
            : ratesCacheStat !== null;
        if (
          scanCacheStat !== null &&
          ratesBindingMatches &&
          settledStartupSnapshot === candidate &&
          candidate.cacheVersion === cacheVersion &&
          candidate.rateSnapshot === currentRates &&
          !cacheDirty &&
          fileCache.size > 0
        ) {
          if (candidate.kind === "day") {
            yield* removeSettledHourlySummaryFile;
            const payload: PersistedSettledDailySummary = {
              version: SETTLED_DAILY_SUMMARY_VERSION,
              matchKey: candidate.matchKey,
              hostId,
              retainedSinceMs: candidate.retainedSinceMs,
              transcriptIdentity: candidate.transcriptIdentity,
              cursorSourceIdentities: [...candidate.cursorSourceIdentities],
              contributingSourceIndices: [...candidate.contributingSourceIndices],
              scanCacheFileName: SCAN_CACHE_FILE_NAME,
              scanCache: scanCacheStat,
              ratesCache: ratesCacheStat,
              summary: {
                ...candidate.summary,
                contractVersion: USAGE_CONTRACT_VERSION,
              },
            };
            yield* encodePersistedSettledDailySummary(payload).pipe(
              Effect.flatMap((contents) => writeCacheFile(settledDailySummaryPath, contents)),
              Effect.tap(() =>
                Effect.sync(() => {
                  settledDailyOnDiskKnownAbsent = false;
                }),
              ),
              Effect.catchCause(() =>
                Effect.sync(() => {
                  settledStartupSnapshotDirty = true;
                }),
              ),
            );
          } else {
            yield* removeSettledDailySummaryFile;
            const encodedRecords = encodeHourlySubsetRecords(candidate.records);
            const payload: PersistedSettledHourlySummary = {
              version: SETTLED_HOURLY_SUMMARY_VERSION,
              contractVersion: USAGE_CONTRACT_VERSION,
              matchKey: candidate.matchKey,
              hostId,
              sinceTimeMs: candidate.sinceTimeMs,
              untilTimeMs: candidate.untilTimeMs,
              windowStartMs: candidate.windowStartMs,
              retentionCutoffMs: candidate.retentionCutoffMs,
              readAt: candidate.readAt,
              transcriptIdentity: candidate.transcriptIdentity,
              cursorSourceIdentities: [...candidate.cursorSourceIdentities],
              scanCacheFileName: SCAN_CACHE_FILE_NAME,
              scanCache: scanCacheStat,
              ratesCache: ratesCacheStat,
              pricing: candidate.pricing,
              sources: [...candidate.sources],
              models: [...encodedRecords.models],
              sessions: [...encodedRecords.sessions],
              records: [...encodedRecords.records],
            };
            yield* encodePersistedSettledHourlySummary(payload).pipe(
              Effect.flatMap((contents) => writeCacheFile(settledHourlySummaryPath, contents)),
              Effect.tap(() =>
                Effect.sync(() => {
                  settledHourlyOnDiskKnownAbsent = false;
                }),
              ),
              Effect.catchCause(() =>
                Effect.sync(() => {
                  settledStartupSnapshotDirty = true;
                }),
              ),
            );
          }
        } else if (cacheDirty || settledStartupSnapshot !== candidate) {
          settledStartupSnapshotDirty = true;
        } else {
          yield* removeAllSettledSummaryFiles;
        }
      }
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const schedulePersist = Effect.forkDetach(persistCaches).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() => awaitPersisted);

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: number;
    readonly failed?: true;
    readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
  }> {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined && cached.provider === provider && size > cached.size
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() => readTranscriptRecords(filePath, format, resumeFrom));
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : 0,
        failed: true,
      };

    const identity = (record: UsageRecord) =>
      encodeUsageRecordKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: parsed.position,
        },
        replaces: cached,
      },
    };
  });

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files:
      | readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
          readonly malformedRecords: number;
        }[]
      | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    fromMemory: boolean,
  ) {
    const { provider, format, dir, volumeId, physicalSourceId, fileName } = source;
    const identity = {
      provider,
      dir,
      volumeId,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const exists = yield* fileSystem
      .exists(dir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      cover(source, windowStartMs);
      return { ...identity, files: null } satisfies ScannedDir;
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { ...identity, files: [] } satisfies ScannedDir;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
    );
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles = read.map(({ path, records, malformedRecords, update }) => {
      if (update === undefined) return { path, records, malformedRecords };
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        fileCache.set(path, {
          ...update.entry,
          records: correctedBatch(update.entry.records),
          tailRecords: correctedBatch(update.entry.tailRecords),
        });
        markCacheChanged();
      }
      return { path, records, malformedRecords };
    });
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && fileCache.delete(originalPath)) markCacheChanged();
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    if (unread === 0) cover(source, windowStartMs);
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    fromMemory: boolean,
  ) {
    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({ instances, settings, windowStartMs, retentionCutoffMs, awaitRefresh }),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, ...source }) =>
              Effect.map(
                // A reader's own volumeId names a remote account, not a local directory.
                volumeId === undefined
                  ? Effect.all([
                      Effect.promise(() => readDirectoryVolumeId(source.dir)),
                      physicalSourceId(source.dir),
                    ])
                  : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
                ([resolved, sourceId]): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: 0 })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                  ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
                }),
              ),
            ),
          ),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Scan independent sources together, directories sequentially to bound open files; keep order, since the first copy decides a duplicate's bucket.
    const [[transcripts, transcriptCacheVersion], scanDirs] = yield* Effect.all(
      [
        Effect.forEach(dirs, (dir) => scanTranscriptDir(dir, windowStartMs, fromMemory)).pipe(
          Effect.map((result) => [result, cacheVersion] as const),
        ),
        scans,
      ],
      { concurrency: "unbounded" },
    );
    const scanned: readonly ScannedDir[] = [...transcripts, ...pending, ...scanDirs.flat()];
    return { scanned, transcriptCacheVersion };
  });

  let nextScanSeq = 0;
  let latestCompletedScanSeq = 0;

  const antigravityScanDriver = scanReaders.find(
    ({ reader }) => reader.provider === "antigravity",
  )?.driver;
  const openCodeScanDriver = scanReaders.find(
    ({ reader }) => reader.provider === "opencode",
  )?.driver;
  const devinScanDriver = scanReaders.find(({ reader }) => reader.provider === "devin")?.driver;

  const canonicalizePath = (dir: string): Effect.Effect<string> => {
    const resolved = path.resolve(dir);
    return fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  };

  const envLookup = (environment: NodeJS.ProcessEnv, name: string): string | undefined => {
    const direct = environment[name];
    if (direct !== undefined) return direct.trim() || undefined;
    if (hostPlatform !== "win32") return undefined;
    const target = name.toUpperCase();
    for (const [key, value] of Object.entries(environment)) {
      if (key.toUpperCase() === target && value !== undefined) {
        return value.trim() || undefined;
      }
    }
    return undefined;
  };

  const expandHome = (value: string, home: string): string => {
    if (value === "~") return home;
    if (value.startsWith("~/") || value.startsWith("~\\")) {
      return path.join(home, value.slice(2));
    }
    return value;
  };

  const resolveRuntimeSourceRootIdentity = Effect.fn(
    "UsageService.resolveRuntimeSourceRootIdentity",
  )(function* (settings: ServerSettingsValue) {
    const resolveInstances = <Config>(driver: ProviderDriver<Config, unknown, unknown>) =>
      usageInstances(driver, settings).pipe(
        Effect.provideService(HostProcess.HomeDirectory, hostHome),
        Effect.provideService(HostProcess.Platform, hostPlatform),
      );

    const antigravityDirs = new Set<string>();
    if (antigravityScanDriver !== undefined) {
      const defaults = [
        ...["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-backup"].map((name) =>
          path.join(hostHome, ".gemini", name),
        ),
        path.join(hostHome, ".config", "antigravity"),
      ];
      for (const instance of yield* resolveInstances(antigravityScanDriver)) {
        const configured = instance.environment["ANTIGRAVITY_DATA_DIR"]
          ?.split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        for (const root of configured?.length ? configured : defaults) {
          const resolved = path.resolve(expandHome(root, hostHome));
          const canonical = yield* fileSystem.realPath(resolved).pipe(Effect.option);
          if (Option.isNone(canonical)) {
            antigravityDirs.add(resolved);
            continue;
          }
          const nested = path.join(canonical.value, "conversations");
          const nestedCanonical = yield* fileSystem.realPath(nested).pipe(Effect.option);
          antigravityDirs.add(
            Option.isSome(nestedCanonical) ? nestedCanonical.value : canonical.value,
          );
        }
      }
    }

    const openCodeDirs = new Set<string>();
    if (openCodeScanDriver !== undefined) {
      for (const instance of yield* resolveInstances(openCodeScanDriver)) {
        const configured = instance.environment["OPENCODE_DATA_DIR"]
          ?.split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        const dataHome = instance.environment["XDG_DATA_HOME"]?.trim();
        const defaults = [
          path.join(
            dataHome && path.isAbsolute(dataHome)
              ? dataHome
              : path.join(hostHome, ".local", "share"),
            "opencode",
          ),
        ];
        for (const root of configured?.length ? configured : defaults) {
          openCodeDirs.add(yield* canonicalizePath(expandHome(root, hostHome)));
        }
      }
    }

    const devinDirs = new Set<string>();
    if (devinScanDriver !== undefined) {
      const resolveDevinCliDir = (configDir: string) =>
        canonicalizePath(configDir).pipe(
          Effect.flatMap((canonicalConfig) => canonicalizePath(path.join(canonicalConfig, "cli"))),
        );
      for (const instance of yield* resolveInstances(devinScanDriver)) {
        const env = instance.environment;
        const home =
          hostPlatform === "win32"
            ? envLookup(env, "USERPROFILE") || envLookup(env, "HOME") || hostHome
            : envLookup(env, "HOME") || envLookup(env, "USERPROFILE") || hostHome;
        const configured = envLookup(env, "DEVIN_CONFIG_DIR");
        if (configured) {
          devinDirs.add(yield* resolveDevinCliDir(expandHome(configured, home)));
          continue;
        }
        if (hostPlatform === "win32") {
          const appData = envLookup(env, "APPDATA");
          const dataHome = appData
            ? expandHome(appData, home)
            : path.join(home, "AppData", "Roaming");
          devinDirs.add(yield* resolveDevinCliDir(path.join(dataHome, "devin")));
          continue;
        }
        const rawDataHome = envLookup(env, "XDG_DATA_HOME");
        const expandedDataHome = rawDataHome ? expandHome(rawDataHome, home) : undefined;
        const xdgDataRoot = path.join(
          expandedDataHome && path.isAbsolute(expandedDataHome)
            ? expandedDataHome
            : path.join(home, ".local", "share"),
          "devin",
        );
        devinDirs.add(yield* resolveDevinCliDir(xdgDataRoot));
        devinDirs.add(yield* resolveDevinCliDir(path.join(home, ".config", "devin")));
      }
    }

    const bindDirectoryVolumeIds = (dirs: ReadonlySet<string>) =>
      Effect.forEach(
        [...dirs],
        (dir) =>
          Effect.promise(() => readDirectoryVolumeId(dir)).pipe(
            Effect.map((volumeId) => [dir, volumeId] as const),
          ),
        { concurrency: "unbounded" },
      );

    const [antigravity, opencode, devin] = yield* Effect.all(
      [
        bindDirectoryVolumeIds(antigravityDirs),
        bindDirectoryVolumeIds(openCodeDirs),
        bindDirectoryVolumeIds(devinDirs),
      ],
      { concurrency: "unbounded" },
    );

    return {
      hostPlatform,
      hostHome,
      stateDir: config.stateDir,
      antigravity,
      opencode,
      devin,
    };
  });

  const encodeDailySummaryKeyPayload = Schema.encodeEffect(ScanCacheJson);
  const dailySummaryKey = Effect.fn("UsageService.dailySummaryKey")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
  ) {
    const runtimeSourceRoots = yield* resolveRuntimeSourceRootIdentity(settings);
    const payload = yield* encodeDailySummaryKeyPayload([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.modelFilter ?? null,
      settings,
      runtimeSourceRoots,
    ]).pipe(Effect.orDie);
    return yield* digest.digestHex(Digest.sha256, textEncoder.encode(payload)).pipe(Effect.orDie);
  });

  const hourlySummaryKey = Effect.fn("UsageService.hourlySummaryKey")(function* (
    settings: ServerSettingsValue,
  ) {
    const runtimeSourceRoots = yield* resolveRuntimeSourceRootIdentity(settings);
    const payload = yield* encodeDailySummaryKeyPayload([
      "hour",
      settings,
      runtimeSourceRoots,
    ]).pipe(Effect.orDie);
    return yield* digest.digestHex(Digest.sha256, textEncoder.encode(payload)).pipe(Effect.orDie);
  });

  const transcriptIdentityOf = (
    resolved: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
  ): string =>
    JSON.stringify(
      resolved.dirs.map(({ provider, dir, volumeId, physicalSourceId, fileName }) => [
        provider,
        dir,
        volumeId,
        physicalSourceId ?? null,
        fileName ?? null,
      ]),
    );

  const cursorScanReader = scanReaders.find(({ reader }) => reader.provider === "cursor");
  const revalidateCursorSources = Effect.fn("UsageService.revalidateCursorSources")(function* (
    expected: readonly string[],
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
  ) {
    const refreshingDirs = new Set<string>();
    if (cursorScanReader === undefined) {
      return { valid: expected.length === 0, refreshingDirs } as const;
    }
    const { driver, reader } = cursorScanReader;
    const sources = yield* usageInstances(driver, settings).pipe(
      Effect.flatMap((instances) =>
        reader.scan({
          instances,
          settings,
          windowStartMs,
          retentionCutoffMs,
          awaitRefresh: false,
        }),
      ),
      Effect.provideContext(readerContext),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (sources === null || sources.length !== expected.length) {
      return { valid: false, refreshingDirs } as const;
    }
    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index]!;
      if (
        source.volumeId === undefined ||
        source.volumeId.length === 0 ||
        (source.status !== undefined && source.status !== "ok") ||
        `${source.dir}\0${source.volumeId}` !== expected[index]
      ) {
        return { valid: false, refreshingDirs } as const;
      }
      if (source.refreshing) refreshingDirs.add(source.dir);
    }
    return { valid: true, refreshingDirs } as const;
  });

  const tryReadPersistedSettledDailySummary = Effect.fn(
    "UsageService.tryReadPersistedSettledDailySummary",
  )(function* (args: {
    readonly matchKey: string;
    readonly retainedSinceMs: number;
    readonly windowStartMs: number;
    readonly settings: ServerSettingsValue;
    readonly retentionCutoffMs: number;
    readonly startedAtMs: number;
  }): Effect.fn.Return<UsageSummary | null> {
    const raw = yield* fileSystem
      .readFileString(settledDailySummaryPath)
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (raw === null) return null;

    const decoded = yield* decodePersistedSettledDailySummary(raw).pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (decoded === null || !isValidPersistedSettledDailySummary(decoded)) return null;

    if (
      decoded.hostId !== hostId ||
      decoded.matchKey !== args.matchKey ||
      decoded.retainedSinceMs !== args.retainedSinceMs ||
      ratesFetchedInProcess
    ) {
      return null;
    }

    if (currentRates.fetchedAtMs !== null) {
      const currentFetchedAt = DateTime.formatIso(DateTime.makeUnsafe(currentRates.fetchedAtMs));
      if (
        decoded.summary.pricing.fetchedAt !== currentFetchedAt ||
        decoded.summary.pricing.knownModels !== currentRates.rates.size
      ) {
        return null;
      }
    }

    const [scanCacheStat, ratesCacheStat] = yield* Effect.all([
      readFileStatBinding(scanCachePath),
      readFileStatBinding(ratesCachePath),
    ]);
    if (
      !sameFileStatBinding(decoded.scanCache, scanCacheStat) ||
      !sameFileStatBinding(decoded.ratesCache, ratesCacheStat)
    ) {
      return null;
    }

    const probed = yield* probeTranscriptDirs(args.settings).pipe(
      Effect.provideContext(readerContext),
    );
    const uniqueProbedDirs =
      new Set(probed.dirs.map((source) => source.dir)).size === probed.dirs.length;
    if (
      probed.pending.length > 0 ||
      !uniqueProbedDirs ||
      transcriptIdentityOf(probed) !== decoded.transcriptIdentity
    ) {
      return null;
    }

    const cursorCheck = yield* revalidateCursorSources(
      decoded.cursorSourceIdentities,
      args.windowStartMs,
      args.settings,
      args.retentionCutoffMs,
    );
    if (!cursorCheck.valid) return null;

    if (scanCacheLoaded || settledStartupSnapshot !== null || ratesFetchedInProcess) return null;
    if (currentRates.fetchedAtMs !== null) {
      const currentFetchedAt = DateTime.formatIso(DateTime.makeUnsafe(currentRates.fetchedAtMs));
      if (
        decoded.summary.pricing.fetchedAt !== currentFetchedAt ||
        decoded.summary.pricing.knownModels !== currentRates.rates.size
      ) {
        return null;
      }
    }

    const contributing = new Set(decoded.contributingSourceIndices);
    const finishedAtMs = yield* Clock.currentTimeMillis;
    const pricing: UsagePricing =
      decoded.summary.pricing.status === "fresh"
        ? { ...decoded.summary.pricing, status: "cached" }
        : decoded.summary.pricing;
    return {
      ...decoded.summary,
      pricing,
      sources: decoded.summary.sources.map((source, index): UsageSource =>
        contributing.has(index) ||
        (source.fingerprint.provider === "cursor" &&
          cursorCheck.refreshingDirs.has(source.fingerprint.resolvedHomePath))
          ? { ...source, refreshing: true }
          : source,
      ),
      scanDurationMs: Math.max(0, finishedAtMs - args.startedAtMs),
    };
  });

  const recomputeHourlyProvisionalSummary = (args: {
    readonly input: UsageSummaryInput;
    readonly hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number };
    readonly settings: ServerSettingsValue;
    readonly rateSnapshot: RateSnapshot;
    readonly savedPricing: UsagePricing;
    readonly savedReadAt: string;
    readonly savedSources: readonly UsageSource[];
    readonly records: readonly HourlySubsetEntry[];
    readonly refreshingCursorDirs: ReadonlySet<string>;
    readonly startedAtMs: number;
    readonly finishedAtMs: number;
  }): UsageSummary | null => {
    const priceOverrides = createOverrideRateTable(args.settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(args.settings.usageModelAliases);
    const aggregator = new UsageAggregator({
      timeZone: args.input.timeZone,
      sinceDay: args.input.sinceDay,
      untilDay: args.input.untilDay,
      resolution: "hour",
      sinceTimeMs: args.hourlyWindow.sinceTimeMs,
      untilTimeMs: args.hourlyWindow.untilTimeMs,
      rates: args.rateSnapshot.rates,
      priceOverrides,
      modelAliases,
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
    });
    const countedBySource = args.savedSources.map(() => false);
    const sessionIdsBySource = args.savedSources.map(() => new Set<string>());
    for (const { sourceIndex, record } of args.records) {
      const source = args.savedSources[sourceIndex];
      if (source === undefined) return null;
      if (aggregator.add(record, source.fingerprint.resolvedHomePath)) {
        countedBySource[sourceIndex] = true;
        if (record.sessionId.length > 0) {
          sessionIdsBySource[sourceIndex]!.add(record.sessionId);
        }
      }
    }
    const aggregated = aggregator.finish();
    if (aggregated.buckets.length === 0) return null;
    const sources: UsageSource[] = args.savedSources.map((source, index): UsageSource => {
      const isRefreshing =
        countedBySource[index] === true ||
        (source.fingerprint.provider === "cursor" &&
          args.refreshingCursorDirs.has(source.fingerprint.resolvedHomePath));
      return {
        ...source,
        distinctSessions: sessionIdsBySource[index]!.size,
        ...(isRefreshing ? { refreshing: true } : {}),
      };
    });
    // Never return a provisional hourly snapshot unless at least one source forces an exact follow-up.
    if (!sources.some((source) => source.refreshing === true)) return null;
    const pricing: UsagePricing =
      args.savedPricing.status === "fresh"
        ? { ...args.savedPricing, status: "cached" }
        : args.savedPricing;
    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: args.savedReadAt,
      timeZone: args.input.timeZone,
      sinceDay: args.input.sinceDay,
      untilDay: args.input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing,
      scanDurationMs: Math.max(0, args.finishedAtMs - args.startedAtMs),
    };
  };

  const tryReadPersistedSettledHourlySummary = Effect.fn(
    "UsageService.tryReadPersistedSettledHourlySummary",
  )(function* (args: {
    readonly matchKey: string;
    readonly input: UsageSummaryInput;
    readonly hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number };
    readonly windowStartMs: number;
    readonly settings: ServerSettingsValue;
    readonly retentionCutoffMs: number;
    readonly startedAtMs: number;
  }): Effect.fn.Return<UsageSummary | null> {
    const raw = yield* fileSystem
      .readFileString(settledHourlySummaryPath)
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (raw === null) return null;

    const decoded = yield* decodePersistedSettledHourlySummary(raw).pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (decoded === null) return null;

    if (
      decoded.hostId !== hostId ||
      decoded.matchKey !== args.matchKey ||
      ratesFetchedInProcess ||
      !isCompatibleHourlyBounds({
        savedSinceTimeMs: decoded.sinceTimeMs,
        savedUntilTimeMs: decoded.untilTimeMs,
        savedWindowStartMs: decoded.windowStartMs,
        savedRetentionCutoffMs: decoded.retentionCutoffMs,
        requestedSinceTimeMs: args.hourlyWindow.sinceTimeMs,
        requestedUntilTimeMs: args.hourlyWindow.untilTimeMs,
        windowStartMs: args.windowStartMs,
        retentionCutoffMs: args.retentionCutoffMs,
      })
    ) {
      return null;
    }

    const records = decodeValidatedPersistedHourlySummary(decoded);
    if (records === null) return null;

    const [scanCacheStat, ratesCacheStat] = yield* Effect.all([
      readFileStatBinding(scanCachePath),
      readFileStatBinding(ratesCachePath),
    ]);
    if (
      !sameFileStatBinding(decoded.scanCache, scanCacheStat) ||
      !sameFileStatBinding(decoded.ratesCache, ratesCacheStat)
    ) {
      return null;
    }

    if (decoded.ratesCache !== null) {
      if (currentRates.fetchedAtMs === null) yield* loadSavedRates;
      if (ratesFetchedInProcess || currentRates.fetchedAtMs === null) return null;
      const currentFetchedAt = DateTime.formatIso(DateTime.makeUnsafe(currentRates.fetchedAtMs));
      if (
        decoded.pricing.fetchedAt !== currentFetchedAt ||
        decoded.pricing.knownModels !== currentRates.rates.size
      ) {
        return null;
      }
    } else if (currentRates.fetchedAtMs !== null) {
      return null;
    }

    const probed = yield* probeTranscriptDirs(args.settings).pipe(
      Effect.provideContext(readerContext),
    );
    const uniqueProbedDirs =
      new Set(probed.dirs.map((source) => source.dir)).size === probed.dirs.length;
    if (
      probed.pending.length > 0 ||
      !uniqueProbedDirs ||
      transcriptIdentityOf(probed) !== decoded.transcriptIdentity
    ) {
      return null;
    }

    const cursorCheck = yield* revalidateCursorSources(
      decoded.cursorSourceIdentities,
      args.windowStartMs,
      args.settings,
      args.retentionCutoffMs,
    );
    if (!cursorCheck.valid) return null;

    if (scanCacheLoaded || settledStartupSnapshot !== null || ratesFetchedInProcess) return null;
    const rateSnapshot = currentRates;
    if (decoded.ratesCache !== null) {
      if (rateSnapshot.fetchedAtMs === null) return null;
      const currentFetchedAt = DateTime.formatIso(DateTime.makeUnsafe(rateSnapshot.fetchedAtMs));
      if (
        decoded.pricing.fetchedAt !== currentFetchedAt ||
        decoded.pricing.knownModels !== rateSnapshot.rates.size
      ) {
        return null;
      }
    } else if (rateSnapshot.fetchedAtMs !== null) {
      return null;
    }

    const finishedAtMs = yield* Clock.currentTimeMillis;
    return recomputeHourlyProvisionalSummary({
      input: args.input,
      hourlyWindow: args.hourlyWindow,
      settings: args.settings,
      rateSnapshot,
      savedPricing: decoded.pricing,
      savedReadAt: decoded.readAt,
      savedSources: decoded.sources,
      records,
      refreshingCursorDirs: cursorCheck.refreshingDirs,
      startedAtMs: args.startedAtMs,
      finishedAtMs,
    });
  });

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);

    const awaitRefresh = input.awaitRefresh === true;
    const isDaily = (input.resolution ?? "day") === "day";
    // Multi-day and rolling 24h windows follow up on refreshing sources; single-day callers (e.g. botHttp) do not.
    const isMultiDayDaily = isDaily && input.sinceDay < input.untilDay;
    const isEligibleHourly = hourlyWindow !== null && input.modelFilter === undefined;
    const allowMultiDayProvisional = provisional && isMultiDayDaily;
    const allowHourlyProvisional = provisional && isEligibleHourly;
    const allowProvisionalRates = provisional && (isMultiDayDaily || hourlyWindow !== null);

    // Answer matching startup provisional reads from the persisted snapshot before loading the full scan cache.
    let matchKey: string | null = null;
    if (
      allowMultiDayProvisional &&
      settledStartupSnapshot === null &&
      !scanCacheLoaded &&
      !ratesFetchedInProcess
    ) {
      matchKey = yield* dailySummaryKey(input, settings);
      const persisted = yield* tryReadPersistedSettledDailySummary({
        matchKey,
        retainedSinceMs,
        windowStartMs,
        settings,
        retentionCutoffMs,
        startedAtMs,
      });
      if (persisted !== null) {
        return { summary: persisted, fromMemory: true };
      }
    } else if (
      allowHourlyProvisional &&
      hourlyWindow !== null &&
      settledStartupSnapshot === null &&
      !scanCacheLoaded &&
      !ratesFetchedInProcess
    ) {
      matchKey = yield* hourlySummaryKey(settings);
      const persisted = yield* tryReadPersistedSettledHourlySummary({
        matchKey,
        input,
        hourlyWindow,
        windowStartMs,
        settings,
        retentionCutoffMs,
        startedAtMs,
      });
      if (persisted !== null) {
        return { summary: persisted, fromMemory: true };
      }
    }

    yield* ensureScanCacheLoaded;

    const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
      Effect.provideContext(readerContext),
    );
    const uniqueDirs =
      new Set(resolved.dirs.map((source) => source.dir)).size === resolved.dirs.length;
    const areDirsCovered = () =>
      uniqueDirs &&
      resolved.dirs.every(
        (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
      );

    // Reuse the latest settled nonempty multi-day or rolling 24h snapshot for matching provisional reads only.
    if (allowMultiDayProvisional && settledStartupSnapshot?.kind === "day") {
      matchKey = matchKey ?? (yield* dailySummaryKey(input, settings));
      const candidate = settledStartupSnapshot;
      if (
        candidate !== null &&
        candidate.kind === "day" &&
        resolved.pending.length === 0 &&
        areDirsCovered() &&
        candidate.matchKey === matchKey &&
        candidate.retainedSinceMs === retainedSinceMs &&
        candidate.rateSnapshot === currentRates &&
        candidate.cacheVersion === cacheVersion &&
        candidate.transcriptIdentity === transcriptIdentityOf(resolved)
      ) {
        const cursorCheck = yield* revalidateCursorSources(
          candidate.cursorSourceIdentities,
          windowStartMs,
          settings,
          retentionCutoffMs,
        );
        if (
          cursorCheck.valid &&
          settledStartupSnapshot === candidate &&
          candidate.rateSnapshot === currentRates &&
          candidate.cacheVersion === cacheVersion
        ) {
          const finishedAtMs = yield* Clock.currentTimeMillis;
          const summary: UsageSummary = {
            ...candidate.summary,
            sources: candidate.summary.sources.map((source, index): UsageSource =>
              candidate.contributingSourceIndices.has(index) ||
              (source.fingerprint.provider === "cursor" &&
                cursorCheck.refreshingDirs.has(source.fingerprint.resolvedHomePath))
                ? { ...source, refreshing: true }
                : source,
            ),
            scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
          };
          return { summary, fromMemory: true };
        }
        if (settledStartupSnapshot === candidate) {
          settledStartupSnapshot = null;
          if (hasPossibleSettledSummaryOnDisk()) settledStartupSnapshotDirty = true;
        }
      }
    } else if (
      allowHourlyProvisional &&
      hourlyWindow !== null &&
      settledStartupSnapshot?.kind === "hour"
    ) {
      matchKey = matchKey ?? (yield* hourlySummaryKey(settings));
      const candidate = settledStartupSnapshot;
      if (
        candidate !== null &&
        candidate.kind === "hour" &&
        resolved.pending.length === 0 &&
        areDirsCovered() &&
        candidate.matchKey === matchKey &&
        candidate.rateSnapshot === currentRates &&
        candidate.cacheVersion === cacheVersion &&
        candidate.transcriptIdentity === transcriptIdentityOf(resolved) &&
        isCompatibleHourlyBounds({
          savedSinceTimeMs: candidate.sinceTimeMs,
          savedUntilTimeMs: candidate.untilTimeMs,
          savedWindowStartMs: candidate.windowStartMs,
          savedRetentionCutoffMs: candidate.retentionCutoffMs,
          requestedSinceTimeMs: hourlyWindow.sinceTimeMs,
          requestedUntilTimeMs: hourlyWindow.untilTimeMs,
          windowStartMs,
          retentionCutoffMs,
        })
      ) {
        const cursorCheck = yield* revalidateCursorSources(
          candidate.cursorSourceIdentities,
          windowStartMs,
          settings,
          retentionCutoffMs,
        );
        if (
          cursorCheck.valid &&
          settledStartupSnapshot === candidate &&
          candidate.rateSnapshot === currentRates &&
          candidate.cacheVersion === cacheVersion
        ) {
          const finishedAtMs = yield* Clock.currentTimeMillis;
          const summary = recomputeHourlyProvisionalSummary({
            input,
            hourlyWindow,
            settings,
            rateSnapshot: candidate.rateSnapshot,
            savedPricing: candidate.pricing,
            savedReadAt: candidate.readAt,
            savedSources: candidate.sources,
            records: candidate.records,
            refreshingCursorDirs: cursorCheck.refreshingDirs,
            startedAtMs,
            finishedAtMs,
          });
          if (summary !== null) {
            return { summary, fromMemory: true };
          }
        } else if (!cursorCheck.valid && settledStartupSnapshot === candidate) {
          settledStartupSnapshot = null;
          if (hasPossibleSettledSummaryOnDisk()) settledStartupSnapshotDirty = true;
        }
      }
    }

    // A window no complete scan has read would show partial totals, so every directory must cover it.
    // Saved files are keyed by path, so two providers reading one directory keep only one parse.
    const fromMemory = provisional && resolved.dirs.length > 0 && areDirsCovered();
    const scanSeq = fromMemory ? 0 : ++nextScanSeq;
    let ownCacheChanges = 0;
    const recordCacheChange = () => {
      ownCacheChanges += 1;
    };
    let ratesPending = false;

    const [{ scanned: scannedDirs, transcriptCacheVersion }, startedRatesFetch] = yield* Effect.all(
      [
        collectDirs(resolved, windowStartMs, settings, retentionCutoffMs, awaitRefresh, fromMemory),
        fromMemory
          ? loadSavedRates.pipe(Effect.as(null))
          : allowProvisionalRates
            ? startRatesLoad(false)
            : ensureRates(false).pipe(Effect.as(null)),
      ],
      { concurrency: 2 },
    );
    let pendingRatesFetch: InflightRatesFetch | null = startedRatesFetch;
    if (allowProvisionalRates && !fromMemory && pendingRatesFetch !== null) {
      ratesPending = !(yield* Deferred.isDone(pendingRatesFetch.loaded));
    }

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };
    const filesByDir = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles = [...(files ?? [])];
      const livePaths = new Set(retainedFiles.map((file) => file.path));
      const isRetained = withinDir(dir);
      for (const [filePath, entry] of fileCache) {
        if (
          entry.provider !== provider ||
          entry.mtimeMs < retainedSinceMs ||
          livePaths.has(filePath) ||
          !isRetained(filePath)
        )
          continue;
        retainedFiles.push({
          path: filePath,
          records:
            entry.tailRecords.length === 0
              ? entry.records
              : [...entry.records, ...entry.tailRecords],
          malformedRecords: entry.malformedRecords,
        });
      }
      return retainedFiles;
    });
    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    for (const { provider, dir, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const within = withinDir(dir);
      const saved = [...fileCache.keys()];
      const members = new Set(
        saved.filter(
          (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
        ),
      );
      if (members.size < 2) continue;
      const listed = new Set(walked);
      const target = [
        ...walked.filter((filePath) => members.has(filePath)),
        ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
      ];
      let next = 0;
      const ordered = saved.map((filePath) => (members.has(filePath) ? target[next++]! : filePath));
      if (ordered.every((filePath, index) => filePath === saved[index])) continue;
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      markCacheChanged(recordCacheChange);
    }

    // A saved answer prices with saved rates and the full scan after it refetches.
    if (!fromMemory && !ratesPending) {
      // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
      const rateModels = new Set<string>();
      for (const files of filesByDir) {
        for (const file of files) {
          for (const record of file.records) {
            if (record.estimatedCategoryCostUsd !== undefined) continue;
            const alias = modelAliases.get(record.model);
            const model = alias ?? record.model;
            if (priceOverrides.has(model.trim())) continue;
            rateModels.add(alias === undefined ? (record.rateModel ?? model) : model);
          }
        }
      }
      const unlistedFetch = yield* refreshForUnlistedModels(rateModels, !allowProvisionalRates);
      if (unlistedFetch !== null) {
        pendingRatesFetch = unlistedFetch;
        ratesPending = true;
      }
    }

    const rateSnapshot = currentRates;
    let summaryPricing = pricingOf(rateSnapshot);

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates: rateSnapshot.rates,
      priceOverrides,
      modelAliases,
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });

    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;
    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        fileCache.set(filePath, { ...entry, records, tailRecords });
        markCacheChanged(recordCacheChange);
      }
    }
    const crossFileSessions = sharedSessions(filesByDir.flat());
    const contributingSourceIndices = new Set<number>();
    const captureHourlySubset = !fromMemory && isEligibleHourly;
    const hourlyRecords: Array<{ readonly sourceIndex: number; record: UsageRecord }> = [];
    const hourlyKeyed = captureHourlySubset ? new Map<string, number | null>() : null;
    let hourlyCaptureInvalid = false;

    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        physicalSourceId,
        files,
        status,
        message,
        refreshing,
        hostId: sourceHostId,
      },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      let malformedRecords = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      let counted = false;

      for (const file of filesByDir[index] ?? []) {
        malformedRecords += file.malformedRecords;
        if (file.records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of file.records) {
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageRecordKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          const added = aggregator.add(usageRecord, dir);
          if (added) {
            counted = true;
            if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
          }
          if (captureHourlySubset && !hourlyCaptureInvalid && hourlyKeyed !== null) {
            if (usageRecord.dedupeKey !== null) {
              const heldIndex = hourlyKeyed.get(usageRecord.dedupeKey);
              if (heldIndex !== undefined) {
                if (heldIndex !== null) {
                  const held = hourlyRecords[heldIndex]!;
                  held.record =
                    usageRecord.provider === "grok"
                      ? smallestGrokCopy(held.record, usageRecord)
                      : mergeUsageCopies(held.record, usageRecord);
                }
              } else if (added) {
                if (
                  usageRecord.provider !== provider ||
                  usageRecord.model.trim().length === 0 ||
                  hourlyRecords.length >= MAX_SETTLED_HOURLY_RECORDS
                ) {
                  hourlyCaptureInvalid = true;
                } else {
                  hourlyKeyed.set(usageRecord.dedupeKey, hourlyRecords.length);
                  hourlyRecords.push({
                    sourceIndex: index,
                    record: { ...usageRecord, dedupeKey: null },
                  });
                }
              } else {
                hourlyKeyed.set(usageRecord.dedupeKey, null);
              }
            } else if (added) {
              if (
                usageRecord.provider !== provider ||
                usageRecord.model.trim().length === 0 ||
                hourlyRecords.length >= MAX_SETTLED_HOURLY_RECORDS
              ) {
                hourlyCaptureInvalid = true;
              } else {
                hourlyRecords.push({ sourceIndex: index, record: usageRecord });
              }
            }
          }
        }
      }

      if (counted) contributingSourceIndices.add(index);

      const sourceMessage =
        message ?? (files === null ? "No transcript directory on this environment." : null);
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        status:
          files === null && scannedFiles === 0
            ? "missing"
            : malformedRecords > 0
              ? status === undefined || status === "ok"
                ? "partial"
                : status
              : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer or pending rate fetch misses updates, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(refreshing ||
        (counted && ((fromMemory && transcriptFormats.has(provider)) || ratesPending))
          ? { refreshing: true }
          : {}),
      });
    }

    // With nothing marked refreshing the client would keep pending pricing as final.
    let finalRateSnapshot = rateSnapshot;
    if (
      ratesPending &&
      pendingRatesFetch !== null &&
      !sources.some((source) => source.refreshing === true)
    ) {
      yield* Deferred.await(pendingRatesFetch.done);
      finalRateSnapshot = currentRates;
      summaryPricing = pricingOf(finalRateSnapshot);
      ratesPending = false;
    }

    yield* settingsService
      .withSettingsSnapshot((currentSettings) =>
        Effect.sync(() => {
          if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
            const pruned = pruneScanCache(fileCache, retentionCutoffMs);
            if (pruned > 0) {
              markCacheChanged(recordCacheChange);
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
              }
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
        ),
      );

    const aggregated = aggregator.finish();
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    } satisfies UsageSummary;

    if (!fromMemory && scanSeq > latestCompletedScanSeq) {
      const settled =
        !ratesPending &&
        !summary.sources.some(
          (source) => source.refreshing === true || source.status === "partial",
        );
      const cursorReusable = summary.sources.every(
        (source) =>
          source.fingerprint.provider !== "cursor" ||
          (source.status === "ok" && source.fingerprint.volumeId.length > 0),
      );
      const commonEligible =
        settled &&
        cursorReusable &&
        summary.buckets.length > 0 &&
        contributingSourceIndices.size > 0 &&
        resolved.pending.length === 0 &&
        areDirsCovered();
      const eligibleDaily = isMultiDayDaily && commonEligible;
      const eligibleHourly =
        isEligibleHourly &&
        hourlyWindow !== null &&
        commonEligible &&
        !hourlyCaptureInvalid &&
        hourlyRecords.length > 0;
      const computedMatchKey = eligibleDaily
        ? (matchKey ?? (yield* dailySummaryKey(input, settings)))
        : eligibleHourly
          ? (matchKey ?? (yield* hourlySummaryKey(settings)))
          : null;
      if (scanSeq > latestCompletedScanSeq) {
        latestCompletedScanSeq = scanSeq;
        const cacheConsistent = cacheVersion === transcriptCacheVersion + ownCacheChanges;
        const ratesConsistent = finalRateSnapshot === currentRates;
        const cursorSourceIdentities = summary.sources
          .filter((source) => source.fingerprint.provider === "cursor")
          .map(
            (source) => `${source.fingerprint.resolvedHomePath}\0${source.fingerprint.volumeId}`,
          );
        if (eligibleDaily && computedMatchKey !== null && cacheConsistent && ratesConsistent) {
          settledStartupSnapshot = {
            kind: "day",
            matchKey: computedMatchKey,
            retainedSinceMs,
            rateSnapshot: finalRateSnapshot,
            cacheVersion,
            transcriptIdentity: transcriptIdentityOf(resolved),
            cursorSourceIdentities,
            contributingSourceIndices,
            summary,
          };
          settledStartupSnapshotDirty = true;
        } else if (
          eligibleHourly &&
          hourlyWindow !== null &&
          computedMatchKey !== null &&
          cacheConsistent &&
          ratesConsistent
        ) {
          settledStartupSnapshot = {
            kind: "hour",
            matchKey: computedMatchKey,
            sinceTimeMs: hourlyWindow.sinceTimeMs,
            untilTimeMs: hourlyWindow.untilTimeMs,
            windowStartMs,
            retentionCutoffMs,
            readAt: summary.readAt,
            rateSnapshot: finalRateSnapshot,
            cacheVersion,
            transcriptIdentity: transcriptIdentityOf(resolved),
            cursorSourceIdentities,
            pricing: summary.pricing,
            sources: summary.sources,
            records: hourlyRecords,
          };
          settledStartupSnapshotDirty = true;
        } else if (isMultiDayDaily || isEligibleHourly || !settled) {
          settledStartupSnapshot = null;
          if (hasPossibleSettledSummaryOnDisk()) settledStartupSnapshotDirty = true;
        }
      }
    }

    return { summary, fromMemory };
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const key = scanKey(input, settings, provisional);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* readWindow(input, settings, provisional).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    return yield* Deferred.await(deferred);
  });

  return { readSummary, refreshRates, threadPricing, awaitPersisted } as const;
});

export const layer = Layer.effect(UsageService, make);
