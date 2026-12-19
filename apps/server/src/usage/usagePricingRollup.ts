import {
  USAGE_CONTRACT_VERSION,
  type UsagePricing,
  type UsageProviderKind,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@egresscode/contracts";
import type { UsageRecord } from "@egresscode/provider-core/server/usage";
import { formatMalformedUsageWarning } from "@egresscode/shared/usageFormat";

import {
  type AggregateOptions,
  type AggregateResult,
  resolveRecordPricingTarget,
  UsageAggregator,
} from "./usageAggregation.ts";
import {
  findSharedSessions,
  resolveDuplicateUsageCopy,
  withCrossFileDedupeKey,
} from "./usageDedupe.ts";
import type { RateTable } from "./usagePricing.ts";

export interface ScannedUsageSourceDescriptor {
  readonly provider: UsageProviderKind;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly hasDirectory: boolean;
  readonly status?: UsageSource["status"];
  readonly message?: string | null;
  readonly refreshing?: boolean;
  readonly hostId?: string;
}

export interface ScannedUsageFile {
  readonly malformedRecords: number;
  readonly records: readonly UsageRecord[];
}

export interface HourlySubsetRecord {
  readonly sourceIndex: number;
  readonly record: UsageRecord;
}

export interface CollectUnlistedRateCandidatesArgs {
  readonly filesByDir: readonly (readonly { readonly records: readonly UsageRecord[] }[])[];
  readonly rates: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases?: ReadonlyMap<string, string>;
  readonly rateModel?: (provider: UsageRecord["provider"], model: string) => string | undefined;
}

/** Collects deduplicated pricing targets that match what UsageAggregator will look up. */
export function collectUnlistedRateCandidates(
  args: CollectUnlistedRateCandidatesArgs,
): ReadonlyMap<string, Pick<UsageRecord, "model" | "rateModel">> {
  const rateCandidates = new Map<string, Pick<UsageRecord, "model" | "rateModel">>();
  const pricingTargetOptions = {
    rates: args.rates,
    ...(args.modelAliases === undefined ? {} : { modelAliases: args.modelAliases }),
    ...(args.rateModel === undefined ? {} : { rateModel: args.rateModel }),
  };
  for (const files of args.filesByDir) {
    for (const file of files) {
      for (const record of file.records) {
        if (record.estimatedCategoryCostUsd !== undefined) continue;
        const target = resolveRecordPricingTarget(record, pricingTargetOptions);
        if (args.priceOverrides.has(target.model.trim())) continue;
        const candidateKey =
          target.rateModel === undefined
            ? target.model
            : `${target.rateModel}\u0000${target.model}`;
        if (!rateCandidates.has(candidateKey)) rateCandidates.set(candidateKey, target);
      }
    }
  }
  return rateCandidates;
}

export interface RollupScannedUsageArgs {
  readonly aggregate: AggregateOptions;
  readonly scannedDirs: readonly ScannedUsageSourceDescriptor[];
  readonly filesByDir: readonly (readonly ScannedUsageFile[])[];
  readonly defaultHostId: string;
  readonly sharedSessionProviders: ReadonlySet<UsageProviderKind>;
  readonly transcriptProviders: ReadonlySet<UsageProviderKind>;
  readonly fromMemory: boolean;
  readonly ratesPending: boolean;
  readonly captureHourlySubset: boolean;
  readonly maxSettledHourlyRecords: number;
  readonly encodeUsageRecordKey: (parts: readonly unknown[]) => string;
  readonly resolveRecord?: (record: UsageRecord) => UsageRecord;
}

export interface RollupScannedUsageResult {
  readonly aggregated: AggregateResult;
  readonly sources: readonly UsageSource[];
  readonly contributingSourceIndices: ReadonlySet<number>;
  readonly hourlyRecords: readonly HourlySubsetRecord[];
  readonly hourlyCaptureInvalid: boolean;
}

export function rollupScannedUsage(args: RollupScannedUsageArgs): RollupScannedUsageResult {
  const aggregator = new UsageAggregator(args.aggregate);
  const crossFileSessions = findSharedSessions(args.filesByDir.flat(), args.sharedSessionProviders);
  const contributingSourceIndices = new Set<number>();
  const hourlyRecords: Array<{ readonly sourceIndex: number; record: UsageRecord }> = [];
  const hourlyKeyed = args.captureHourlySubset ? new Map<string, number | null>() : null;
  let hourlyCaptureInvalid = false;
  const sources: UsageSource[] = [];

  for (const [index, scanned] of args.scannedDirs.entries()) {
    const {
      provider,
      dir,
      volumeId,
      physicalSourceId,
      hasDirectory,
      status,
      message,
      refreshing,
      hostId: sourceHostId,
    } = scanned;
    let scannedFiles = 0;
    let skippedFiles = 0;
    let malformedRecords = 0;
    // Distinct per directory. Buckets carry per-cell session counts, but a
    // session spans days and models, so clients total this figure instead.
    const sessionIds = new Set<string>();
    let counted = false;

    for (const file of args.filesByDir[index] ?? []) {
      malformedRecords += file.malformedRecords;
      if (file.records.length === 0) {
        skippedFiles += 1;
        continue;
      }
      scannedFiles += 1;
      const eventOccurrences = new Map<string, number>();
      for (const rawRecord of file.records) {
        const record = args.resolveRecord === undefined ? rawRecord : args.resolveRecord(rawRecord);
        const usageRecord = withCrossFileDedupeKey(
          record,
          crossFileSessions,
          args.sharedSessionProviders,
          eventOccurrences,
          args.encodeUsageRecordKey,
        );
        const added = aggregator.add(usageRecord, dir);
        if (added) {
          counted = true;
          if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
        }
        if (args.captureHourlySubset && !hourlyCaptureInvalid && hourlyKeyed !== null) {
          if (usageRecord.dedupeKey !== null) {
            const heldIndex = hourlyKeyed.get(usageRecord.dedupeKey);
            if (heldIndex !== undefined) {
              if (heldIndex !== null) {
                const held = hourlyRecords[heldIndex]!;
                held.record = resolveDuplicateUsageCopy(held.record, usageRecord);
              }
            } else if (added) {
              if (
                usageRecord.provider !== provider ||
                usageRecord.model.trim().length === 0 ||
                hourlyRecords.length >= args.maxSettledHourlyRecords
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
              hourlyRecords.length >= args.maxSettledHourlyRecords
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
      message ?? (!hasDirectory ? "No transcript directory on this environment." : null);
    sources.push({
      fingerprint: {
        hostId: sourceHostId ?? args.defaultHostId,
        provider,
        resolvedHomePath: dir,
        volumeId,
        ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
      },
      status:
        !hasDirectory && scannedFiles === 0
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
          ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)].filter(Boolean).join(" ")
          : sourceMessage,
      // A saved answer or pending rate fetch misses updates, so the client must ask again. An
      // empty source stays unmarked: it would only flash a loading row.
      ...(refreshing ||
      (counted &&
        ((args.fromMemory && args.transcriptProviders.has(provider)) || args.ratesPending))
        ? { refreshing: true }
        : {}),
    });
  }

  return {
    aggregated: aggregator.finish(),
    sources,
    contributingSourceIndices,
    hourlyRecords,
    hourlyCaptureInvalid,
  };
}

export interface RollupHourlyProvisionalSummaryArgs {
  readonly input: Pick<UsageSummaryInput, "timeZone" | "sinceDay" | "untilDay">;
  readonly hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number };
  readonly rates: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
  readonly rateModel?: (provider: UsageRecord["provider"], model: string) => string | undefined;
  readonly savedPricing: UsagePricing;
  readonly savedReadAt: string;
  readonly savedSources: readonly UsageSource[];
  readonly records: readonly HourlySubsetRecord[];
  readonly refreshingCursorDirs: ReadonlySet<string>;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

export function rollupHourlyProvisionalSummary(
  args: RollupHourlyProvisionalSummaryArgs,
): UsageSummary | null {
  const aggregator = new UsageAggregator({
    timeZone: args.input.timeZone,
    sinceDay: args.input.sinceDay,
    untilDay: args.input.untilDay,
    resolution: "hour",
    sinceTimeMs: args.hourlyWindow.sinceTimeMs,
    untilTimeMs: args.hourlyWindow.untilTimeMs,
    rates: args.rates,
    priceOverrides: args.priceOverrides,
    modelAliases: args.modelAliases,
    ...(args.rateModel === undefined ? {} : { rateModel: args.rateModel }),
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
}
