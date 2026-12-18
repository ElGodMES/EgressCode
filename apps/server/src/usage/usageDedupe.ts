import type { UsageProviderKind } from "@egresscode/contracts";
import type { UsageRecord } from "@egresscode/provider-core/server/usage";

/**
 * Partial copies share a billed message's key: keep each token channel's maximum and the larger
 * reported cost, and the first copy's time, model, session and speed so it stays in its bucket.
 */
export function mergeUsageCopies(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd);
  if (
    b.uncachedInputTokens <= a.uncachedInputTokens &&
    b.cachedInputTokens <= a.cachedInputTokens &&
    b.cacheCreationTokens <= a.cacheCreationTokens &&
    b.outputTokens <= a.outputTokens &&
    b.reasoningTokens <= a.reasoningTokens &&
    (copy.cacheCreation1hTokens ?? 0) <= (held.cacheCreation1hTokens ?? 0) &&
    reportedCostUsd === held.reportedCostUsd
  ) {
    return held;
  }
  const cacheCreation1hTokens = Math.max(
    held.cacheCreation1hTokens ?? 0,
    copy.cacheCreation1hTokens ?? 0,
  );
  const estimatedCategoryCostUsd = copy.estimatedCategoryCostUsd ?? held.estimatedCategoryCostUsd;
  const estimatedCacheSavingsUsd =
    held.estimatedCacheSavingsUsd === undefined || copy.estimatedCacheSavingsUsd === undefined
      ? (held.estimatedCacheSavingsUsd ?? copy.estimatedCacheSavingsUsd)
      : Math.max(held.estimatedCacheSavingsUsd, copy.estimatedCacheSavingsUsd);
  return {
    ...held,
    ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
    ...(estimatedCategoryCostUsd !== undefined ? { estimatedCategoryCostUsd } : {}),
    ...(estimatedCacheSavingsUsd !== undefined ? { estimatedCacheSavingsUsd } : {}),
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

/**
 * Grok reports each turn once, complete, so real copies are equal. A larger one is a deleted
 * transcript's pre-v17 maximum over turns that shared a prompt id, whichever source it came from.
 */
export function smallestGrokCopy(held: UsageRecord, copy: UsageRecord): UsageRecord {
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

export function resolveDuplicateUsageCopy(held: UsageRecord, copy: UsageRecord): UsageRecord {
  return copy.provider === "grok" ? smallestGrokCopy(held, copy) : mergeUsageCopies(held, copy);
}

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
export function findSharedSessions(
  files: readonly { readonly records: readonly UsageRecord[] }[],
  sharedSessionProviders: ReadonlySet<UsageProviderKind>,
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

// Dedupe moved copies while retaining repeated equal events within a single file.
export function withCrossFileDedupeKey(
  record: UsageRecord,
  crossFileSessions: ReadonlySet<string>,
  sharedSessionProviders: ReadonlySet<UsageProviderKind>,
  eventOccurrences: Map<string, number>,
  encodeKey: (parts: readonly unknown[]) => string,
): UsageRecord {
  if (!sharedSessionProviders.has(record.provider) || !crossFileSessions.has(record.sessionId)) {
    return record;
  }
  const key = encodeKey([
    record.provider,
    record.sessionId,
    record.timestampMs,
    record.model,
    record.totals,
  ]);
  const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
  eventOccurrences.set(key, occurrence);
  return { ...record, dedupeKey: `${key}:${occurrence}` };
}
