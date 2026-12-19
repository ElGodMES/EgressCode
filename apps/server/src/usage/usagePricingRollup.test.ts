import { describe, expect, it } from "@effect/vitest";
import { UsageDay, type UsagePricing, type UsageSource } from "@egresscode/contracts";
import type { UsageRecord } from "@egresscode/provider-core/server/usage";

import { resolveModelAliases } from "./usageAggregation.ts";
import { createOverrideRateTable, parseRateTable } from "./usagePricing.ts";
import {
  collectUnlistedRateCandidates,
  rollupHourlyProvisionalSummary,
  rollupScannedUsage,
  type ScannedUsageSourceDescriptor,
} from "./usagePricingRollup.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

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
    dedupeKey: null,
    ...overrides,
  };
}

function makeSourceDescriptor(
  overrides: Partial<ScannedUsageSourceDescriptor> = {},
): ScannedUsageSourceDescriptor {
  return {
    provider: "claude",
    dir: "/home/user/.claude/projects",
    volumeId: "vol-1",
    hasDirectory: true,
    ...overrides,
  };
}

describe("usagePricingRollup", () => {
  it("collects deduplicated unlisted rate candidates while skipping local estimates and overrides", () => {
    const rates = parseRateTable({
      "claude-sonnet-4-5": rate(3e-6, 3e-7),
    });
    const priceOverrides = createOverrideRateTable({
      "overridden-model": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 10,
      },
      "aliased-target-override": {
        inputCostPerMillionTokens: 1,
        outputCostPerMillionTokens: 5,
      },
    });
    const modelAliases = resolveModelAliases({
      "preview-override": "aliased-target-override",
      "preview-unlisted": "cursor-unlisted",
    });

    const candidates = collectUnlistedRateCandidates({
      filesByDir: [
        [
          {
            records: [
              makeRecord({
                model: "local-estimated",
                estimatedCategoryCostUsd: { input: 0.1, cacheRead: 0, cacheWrite: 0, output: 0.2 },
              }),
              makeRecord({ model: "overridden-model" }),
              makeRecord({ model: "preview-override" }),
              makeRecord({ model: "preview-unlisted", provider: "cursor" }),
              makeRecord({ model: "preview-unlisted", provider: "cursor" }),
              makeRecord({ model: "swe-2-high", rateModel: "swe-2" }),
            ],
          },
        ],
      ],
      rates,
      priceOverrides,
      modelAliases,
      rateModel: (provider, model) =>
        provider === "cursor" && model === "cursor-unlisted" ? "cursor-rate" : undefined,
    });

    expect([...candidates.entries()]).toEqual([
      ["cursor-rate\u0000cursor-unlisted", { model: "cursor-unlisted", rateModel: "cursor-rate" }],
      ["swe-2\u0000swe-2-high", { model: "swe-2-high", rateModel: "swe-2" }],
    ]);
  });

  it("rolls up scanned usage, reuses cross-file dedupe and smallestGrokCopy, and captures hourly records", () => {
    const rates = parseRateTable({
      "claude-sonnet-4-5": rate(1e-5, 1e-6),
      "xai/grok-4.5": rate(2e-6, 2e-7),
    });
    const encodeKey = (parts: readonly unknown[]) => JSON.stringify(parts);
    const sharedCodex = makeRecord({
      provider: "codex",
      model: "unlisted-codex",
      sessionId: "shared-codex-session",
      reportedCostUsd: 0,
      dedupeKey: null,
    });
    const grokLarge = makeRecord({
      provider: "grok",
      model: "x-ai/grok-4.5",
      sessionId: "grok-session",
      dedupeKey: "grok-turn-1",
      reportedCostUsd: 2,
      totals: {
        uncachedInputTokens: 300,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        outputTokens: 80,
        reasoningTokens: 30,
      },
    });
    const grokSmall = makeRecord({
      provider: "grok",
      model: "x-ai/grok-4.5",
      sessionId: "grok-session",
      dedupeKey: "grok-turn-1",
      reportedCostUsd: 1,
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 500,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningTokens: 10,
      },
    });
    const outOfWindowGrok = makeRecord({
      provider: "grok",
      model: "x-ai/grok-4.5",
      sessionId: "grok-old",
      dedupeKey: "grok-old-turn",
      timestampMs: Date.parse("2026-08-05T00:00:00.000Z"),
    });
    const lateCopyOfOutOfWindow = makeRecord({
      provider: "grok",
      model: "x-ai/grok-4.5",
      sessionId: "grok-old",
      dedupeKey: "grok-old-turn",
      timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    });

    const result = rollupScannedUsage({
      aggregate: {
        timeZone: "UTC",
        sinceDay: "2026-08-06",
        untilDay: "2026-08-07",
        resolution: "hour",
        sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
        untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
        rates,
      },
      scannedDirs: [
        makeSourceDescriptor({
          provider: "grok",
          dir: "/home/user/.grok/sessions",
          volumeId: "vol-grok",
        }),
        makeSourceDescriptor({
          provider: "codex",
          dir: "/home/user/.codex/sessions",
          volumeId: "vol-codex",
        }),
        makeSourceDescriptor({
          provider: "claude",
          dir: "/home/user/.claude/missing",
          volumeId: "vol-missing",
          hasDirectory: false,
        }),
      ],
      filesByDir: [
        [
          {
            malformedRecords: 2,
            records: [grokLarge, grokSmall, outOfWindowGrok, lateCopyOfOutOfWindow],
          },
          { malformedRecords: 0, records: [] },
        ],
        [
          { malformedRecords: 0, records: [sharedCodex, sharedCodex] },
          { malformedRecords: 0, records: [sharedCodex] },
        ],
        [],
      ],
      defaultHostId: "host-1",
      sharedSessionProviders: new Set(["codex"]),
      transcriptProviders: new Set(["claude", "codex", "grok"]),
      fromMemory: true,
      ratesPending: false,
      captureHourlySubset: true,
      maxSettledHourlyRecords: 100,
      encodeUsageRecordKey: encodeKey,
    });

    expect(result.hourlyCaptureInvalid).toBe(false);
    expect([...result.contributingSourceIndices]).toEqual([0, 1]);

    const grokBucket = result.aggregated.buckets.find((bucket) => bucket.provider === "grok");
    expect(grokBucket).toMatchObject({
      records: 1,
      costUsd: 1,
      costSource: "providerReported",
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningTokens: 10,
      },
    });

    const codexBucket = result.aggregated.buckets.find((bucket) => bucket.provider === "codex");
    expect(codexBucket).toMatchObject({
      records: 2,
      costUsd: 0,
      costSource: "providerReported",
      unpricedRecords: 0,
      unpricedTokens: 0,
    });

    const capturedGrok = result.hourlyRecords.filter((entry) => entry.sourceIndex === 0);
    expect(capturedGrok).toHaveLength(1);
    expect(capturedGrok[0]?.record).toMatchObject({
      dedupeKey: null,
      reportedCostUsd: 1,
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningTokens: 10,
      },
    });

    expect(result.sources[0]).toMatchObject({
      status: "partial",
      scannedFiles: 1,
      skippedFiles: 1,
      malformedRecords: 2,
      distinctSessions: 1,
      refreshing: true,
    });
    expect(result.sources[0]?.message).toContain("2");
    expect(result.sources[2]).toMatchObject({
      status: "missing",
      scannedFiles: 0,
      message: "No transcript directory on this environment.",
    });
    expect(result.sources[2]?.refreshing).toBeUndefined();
  });

  it("marks hourly capture invalid when records exceed the limit or mismatch source provider", () => {
    const rates = parseRateTable({ "claude-sonnet-4-5": rate(1e-5, 1e-6) });
    const baseArgs = {
      aggregate: {
        timeZone: "UTC",
        sinceDay: "2026-08-06",
        untilDay: "2026-08-07",
        resolution: "hour" as const,
        sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
        untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
        rates,
      },
      scannedDirs: [makeSourceDescriptor()],
      defaultHostId: "host-1",
      sharedSessionProviders: new Set<UsageRecord["provider"]>(),
      transcriptProviders: new Set<UsageRecord["provider"]>(["claude"]),
      fromMemory: false,
      ratesPending: false,
      captureHourlySubset: true,
      encodeUsageRecordKey: (parts: readonly unknown[]) => JSON.stringify(parts),
    };

    const capped = rollupScannedUsage({
      ...baseArgs,
      filesByDir: [[{ malformedRecords: 0, records: [makeRecord(), makeRecord()] }]],
      maxSettledHourlyRecords: 1,
    });
    expect(capped.hourlyCaptureInvalid).toBe(true);

    const mismatched = rollupScannedUsage({
      ...baseArgs,
      filesByDir: [[{ malformedRecords: 0, records: [makeRecord({ provider: "codex" })] }]],
      maxSettledHourlyRecords: 10,
    });
    expect(mismatched.hourlyCaptureInvalid).toBe(true);
  });

  it("recomputes provisional hourly summaries and enforces refreshing and source bounds", () => {
    const rates = parseRateTable({ "claude-sonnet-4-5": rate(1e-5, 1e-6) });
    const savedPricing: UsagePricing = {
      status: "fresh",
      source: "litellm",
      fetchedAt: "2026-08-07T04:00:00.000Z",
      knownModels: 1,
    };
    const savedSources: readonly UsageSource[] = [
      {
        fingerprint: {
          hostId: "host-1",
          provider: "claude",
          resolvedHomePath: "/home/user/.claude/projects",
          volumeId: "vol-1",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 3,
        message: null,
      },
      {
        fingerprint: {
          hostId: "host-1",
          provider: "cursor",
          resolvedHomePath: "/home/user/.cursor",
          volumeId: "vol-2",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      },
    ];

    const summary = rollupHourlyProvisionalSummary({
      input: {
        timeZone: "UTC",
        sinceDay: UsageDay.make("2026-08-06"),
        untilDay: UsageDay.make("2026-08-07"),
      },
      hourlyWindow: {
        sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
        untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
      },
      rates,
      priceOverrides: createOverrideRateTable({}),
      modelAliases: new Map(),
      savedPricing,
      savedReadAt: "2026-08-07T04:30:00.000Z",
      savedSources,
      records: [{ sourceIndex: 0, record: makeRecord() }],
      refreshingCursorDirs: new Set(["/home/user/.cursor"]),
      startedAtMs: 100,
      finishedAtMs: 145,
    });

    expect(summary).not.toBeNull();
    expect(summary?.pricing.status).toBe("cached");
    expect(summary?.scanDurationMs).toBe(45);
    expect(summary?.sources[0]).toMatchObject({ distinctSessions: 1, refreshing: true });
    expect(summary?.sources[1]).toMatchObject({ distinctSessions: 0, refreshing: true });

    const outOfBounds = rollupHourlyProvisionalSummary({
      input: {
        timeZone: "UTC",
        sinceDay: UsageDay.make("2026-08-06"),
        untilDay: UsageDay.make("2026-08-07"),
      },
      hourlyWindow: {
        sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
        untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
      },
      rates,
      priceOverrides: createOverrideRateTable({}),
      modelAliases: new Map(),
      savedPricing,
      savedReadAt: "2026-08-07T04:30:00.000Z",
      savedSources,
      records: [{ sourceIndex: 5, record: makeRecord() }],
      refreshingCursorDirs: new Set(),
      startedAtMs: 100,
      finishedAtMs: 145,
    });
    expect(outOfBounds).toBeNull();
  });
});
