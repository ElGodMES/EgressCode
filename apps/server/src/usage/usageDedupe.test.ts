import { describe, expect, it } from "@effect/vitest";
import type { UsageRecord } from "@egresscode/provider-core/server/usage";

import {
  findSharedSessions,
  mergeUsageCopies,
  resolveDuplicateUsageCopy,
  smallestGrokCopy,
  withCrossFileDedupeKey,
} from "./usageDedupe.ts";

function makeRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    model: "claude-sonnet-4-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 200,
      cacheCreationTokens: 50,
      outputTokens: 40,
      reasoningTokens: 10,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg-1",
    ...overrides,
  };
}

describe("usageDedupe", () => {
  it("merges non-Grok copies by per-channel maximum and preserves identity when unchanged", () => {
    const held = makeRecord({ reportedCostUsd: 0.2, cacheCreation1hTokens: 10 });
    const smaller = makeRecord({
      reportedCostUsd: 0.1,
      cacheCreation1hTokens: 5,
      totals: {
        uncachedInputTokens: 90,
        cachedInputTokens: 150,
        cacheCreationTokens: 40,
        outputTokens: 30,
        reasoningTokens: 5,
      },
    });
    expect(mergeUsageCopies(held, smaller)).toBe(held);

    const larger = makeRecord({
      reportedCostUsd: 0.5,
      cacheCreation1hTokens: 25,
      totals: {
        uncachedInputTokens: 150,
        cachedInputTokens: 100,
        cacheCreationTokens: 60,
        outputTokens: 80,
        reasoningTokens: 20,
      },
    });
    expect(resolveDuplicateUsageCopy(held, larger)).toMatchObject({
      reportedCostUsd: 0.5,
      cacheCreation1hTokens: 25,
      totals: {
        uncachedInputTokens: 150,
        cachedInputTokens: 200,
        cacheCreationTokens: 60,
        outputTokens: 80,
        reasoningTokens: 20,
      },
    });
  });

  it("keeps the smallest Grok copy across channels and reported cost", () => {
    const large = makeRecord({
      provider: "grok",
      model: "grok-4.5",
      reportedCostUsd: 2,
      totals: {
        uncachedInputTokens: 300,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        outputTokens: 80,
        reasoningTokens: 30,
      },
    });
    const small = makeRecord({
      provider: "grok",
      model: "grok-4.5",
      reportedCostUsd: 1,
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 500,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningTokens: 10,
      },
    });

    expect(smallestGrokCopy(large, small)).toEqual(resolveDuplicateUsageCopy(large, small));
    expect(resolveDuplicateUsageCopy(large, small)).toMatchObject({
      reportedCostUsd: 1,
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningTokens: 10,
      },
    });

    const withZeroCost = makeRecord({
      provider: "grok",
      model: "grok-4.5",
      timestampMs: Date.parse("2026-08-07T05:00:00.000Z"),
      sessionId: "session-later",
      reportedCostUsd: 0,
      totals: {
        uncachedInputTokens: 120,
        cachedInputTokens: 350,
        cacheCreationTokens: 0,
        outputTokens: 25,
        reasoningTokens: 5,
      },
    });
    const withNullCost = makeRecord({
      provider: "grok",
      model: "grok-4.5",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 200,
        cachedInputTokens: 450,
        cacheCreationTokens: 10,
        outputTokens: 40,
        reasoningTokens: 15,
      },
    });
    expect(smallestGrokCopy(withNullCost, withZeroCost)).toMatchObject({
      timestampMs: withNullCost.timestampMs,
      sessionId: withNullCost.sessionId,
      reportedCostUsd: 0,
      totals: {
        uncachedInputTokens: 120,
        cachedInputTokens: 350,
        cacheCreationTokens: 0,
        outputTokens: 25,
        reasoningTokens: 5,
      },
    });
    expect(smallestGrokCopy(withNullCost, withNullCost).reportedCostUsd).toBeNull();
  });

  it("finds cross-file shared sessions and numbers per-file repeated occurrences", () => {
    const sharedProviders = new Set(["codex"] as const);
    const sharedRec = makeRecord({
      provider: "codex",
      sessionId: "shared-session",
      dedupeKey: null,
    });
    const localRec = makeRecord({ provider: "codex", sessionId: "single-file", dedupeKey: null });
    const otherProviderRec = makeRecord({
      provider: "claude",
      sessionId: "claude-shared",
      dedupeKey: null,
    });

    const shared = findSharedSessions(
      [
        { records: [sharedRec, localRec, localRec, otherProviderRec] },
        { records: [sharedRec, otherProviderRec] },
      ],
      sharedProviders,
    );
    expect([...shared]).toEqual(["shared-session"]);

    const occurrences = new Map<string, number>();
    const encodeKey = (parts: readonly unknown[]) => JSON.stringify(parts);
    const first = withCrossFileDedupeKey(
      sharedRec,
      shared,
      sharedProviders,
      occurrences,
      encodeKey,
    );
    const second = withCrossFileDedupeKey(
      sharedRec,
      shared,
      sharedProviders,
      occurrences,
      encodeKey,
    );
    const untouched = withCrossFileDedupeKey(
      localRec,
      shared,
      sharedProviders,
      occurrences,
      encodeKey,
    );

    expect(first.dedupeKey).toMatch(/:1$/);
    expect(second.dedupeKey).toMatch(/:2$/);
    expect(untouched).toBe(localRec);
  });
});
