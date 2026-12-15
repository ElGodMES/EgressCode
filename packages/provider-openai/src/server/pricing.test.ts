import { APIError } from "openai";
import { describe, expect, it } from "vite-plus/test";

import { inferOpenAIWorstCaseCacheWriteTtl } from "./accounting.ts";
import { getOpenAIModelProfile, OPENAI_MODEL_PROFILES } from "./catalog.ts";
import {
  calculateOpenAIReservationUpperBound,
  calculateOpenAIUsageCost,
  microUsdToUsd,
  normalizeOpenAISdkResponseUsage,
  normalizeOpenAIUsage,
  normalizeOpenAIUsageTokens,
  resolveUnattributedCacheWriteTtl,
  resolveUtcMonthlyBillingPeriod,
  snapshotOpenAIModelRates,
  usdToMicroUsdCeil,
  type OpenAIReservationCacheWriteTtl,
} from "./pricing.ts";
import {
  classifyOpenAISdkError,
  isProvenUnsentOpenAISdkError,
  OPENAI_DOCUMENTED_SPEND_LIMIT_CODES,
} from "./sdk.ts";

describe("OpenAI Standard pricing and independent billing reference vectors", () => {
  const astraProfile = getOpenAIModelProfile("gpt-6.3-astra")!;
  const astraRates = snapshotOpenAIModelRates(astraProfile);

  it("matches exact GPT-6.3 Astra reference vectors for short, threshold, and long-context requests", () => {
    const shortTokens = normalizeOpenAIUsageTokens({
      inputTokens: 12_000,
      cachedInputTokens: 4_000,
      cacheWriteTokens: 7_000,
      cacheWrite30mTokens: 3_000,
      cacheWrite12hTokens: 4_000,
      outputTokens: 250,
      reasoningTokens: 180,
    })!;

    expect(shortTokens.uncachedInputTokens).toBe(1_000);
    expect(shortTokens.reasoningTokens).toBe(180);

    const shortCost = calculateOpenAIUsageCost(astraRates, shortTokens);
    expect(shortCost.isLongContext).toBe(false);
    expect(shortCost.totalMicroUsd).toBe(129_600);
    expect(shortCost.categoryMicroUsd).toEqual({
      input: 8_000,
      cacheRead: 1_600,
      cacheWrite: 110_000,
      output: 10_000,
    });
    expect(microUsdToUsd(shortCost.totalMicroUsd)).toBe(0.1296);

    // Changing reasoningTokens inside the same outputTokens must never add extra cost.
    const differentReasoningTokens = normalizeOpenAIUsageTokens({
      inputTokens: 12_000,
      cachedInputTokens: 4_000,
      cacheWriteTokens: 7_000,
      cacheWrite30mTokens: 3_000,
      cacheWrite12hTokens: 4_000,
      outputTokens: 250,
      reasoningTokens: 0,
    })!;
    expect(calculateOpenAIUsageCost(astraRates, differentReasoningTokens).totalMicroUsd).toBe(
      129_600,
    );

    const atThreshold = calculateOpenAIUsageCost(
      astraRates,
      normalizeOpenAIUsageTokens({
        inputTokens: 272_000,
        cachedInputTokens: 4_000,
        cacheWriteTokens: 7_000,
        cacheWrite30mTokens: 3_000,
        cacheWrite12hTokens: 4_000,
        outputTokens: 250,
        reasoningTokens: 100,
      })!,
    );
    expect(atThreshold.isLongContext).toBe(false);
    expect(atThreshold.totalMicroUsd).toBe(2_209_600);

    const overThreshold = calculateOpenAIUsageCost(
      astraRates,
      normalizeOpenAIUsageTokens({
        inputTokens: 272_001,
        cachedInputTokens: 4_000,
        cacheWriteTokens: 7_000,
        cacheWrite30mTokens: 3_000,
        cacheWrite12hTokens: 4_000,
        outputTokens: 250,
        reasoningTokens: 100,
      })!,
    );
    expect(overThreshold.isLongContext).toBe(true);
    expect(overThreshold.totalMicroUsd).toBe(4_414_216);
    expect(
      overThreshold.categoryMicroUsd.input +
        overThreshold.categoryMicroUsd.cacheRead +
        overThreshold.categoryMicroUsd.cacheWrite +
        overThreshold.categoryMicroUsd.output,
    ).toBe(4_414_216);
  });

  it("applies no long-context surcharge on gpt-5.4-mini and rounds fractional micro-USD up", () => {
    const miniRates = snapshotOpenAIModelRates(getOpenAIModelProfile("gpt-5.4-mini")!);
    const longMini = calculateOpenAIUsageCost(
      miniRates,
      normalizeOpenAIUsageTokens({
        inputTokens: 300_000,
        outputTokens: 100,
      })!,
    );
    expect(longMini.isLongContext).toBe(false);
    // 300,000 * 0.75 + 100 * 4.5 = 225,000 + 450 = 225,450 micro-USD.
    expect(longMini.totalMicroUsd).toBe(225_450);

    // 1 uncached (0.75) + 1 cached (0.075) + 1 output (4.5) = 5.325 micro-USD -> rounds up to 6.
    const fractional = calculateOpenAIUsageCost(
      miniRates,
      normalizeOpenAIUsageTokens({
        inputTokens: 2,
        cachedInputTokens: 1,
        outputTokens: 1,
      })!,
    );
    expect(fractional.totalMicroUsd).toBe(6);
    expect(
      fractional.categoryMicroUsd.input +
        fractional.categoryMicroUsd.cacheRead +
        fractional.categoryMicroUsd.cacheWrite +
        fractional.categoryMicroUsd.output,
    ).toBe(6);

    const lunaRates = snapshotOpenAIModelRates(getOpenAIModelProfile("gpt-6-luna")!);
    const tiny = calculateOpenAIUsageCost(
      lunaRates,
      normalizeOpenAIUsageTokens({
        inputTokens: 1,
        cachedInputTokens: 1,
        outputTokens: 0,
      })!,
    );
    // 0.01 micro-USD rounds conservatively up to 1 micro-USD.
    expect(tiny.totalMicroUsd).toBe(1);
    expect(usdToMicroUsdCeil(0.05)).toBe(50_000);
  });

  it("computes conservative worst-case reservation upper bounds across cache TTLs and long context", () => {
    const noneBound = calculateOpenAIReservationUpperBound({
      rates: astraRates,
      countedInputTokens: 1_000,
      maxOutputTokens: 200,
      worstCaseCacheWriteTtl: "none",
    });
    const ttl30mBound = calculateOpenAIReservationUpperBound({
      rates: astraRates,
      countedInputTokens: 1_000,
      maxOutputTokens: 200,
      worstCaseCacheWriteTtl: "30m",
    });
    const ttl12hBound = calculateOpenAIReservationUpperBound({
      rates: astraRates,
      countedInputTokens: 1_000,
      maxOutputTokens: 200,
      worstCaseCacheWriteTtl: "12h",
    });

    // input: 1000 * 8 = 8,000; output: 200 * 40 = 8,000.
    expect(noneBound.totalMicroUsd).toBe(16_000);
    // 30m write: 1000 * 10 = 10,000; output: 8,000.
    expect(ttl30mBound.totalMicroUsd).toBe(18_000);
    // 12h write: 1000 * 20 = 20,000; output: 8,000.
    expect(ttl12hBound.totalMicroUsd).toBe(28_000);

    const long30mBound = calculateOpenAIReservationUpperBound({
      rates: astraRates,
      countedInputTokens: 272_001,
      maxOutputTokens: 100,
      worstCaseCacheWriteTtl: "30m",
    });
    expect(long30mBound.isLongContext).toBe(true);
    // Long context 30m input: 272,001 * 20 = 5,440,020; output: 100 * 60 = 6,000.
    expect(long30mBound.totalMicroUsd).toBe(5_446_020);
  });

  it("normalizes official SDK ResponseUsage including unattributed cache writes and rejects missing usage", () => {
    const normalized = normalizeOpenAISdkResponseUsage({
      input_tokens: 1_000,
      input_tokens_details: {
        cached_tokens: 200,
        cache_write_tokens: 500,
        cache_write_tokens_details: {
          ttl_30m_tokens: 300,
          ttl_12h_tokens: 0,
        },
      },
      output_tokens: 100,
      output_tokens_details: {
        reasoning_tokens: 40,
      },
      total_tokens: 1_100,
    });
    // Remaining 200 unattributed cache writes conservatively attributed to 12h.
    expect(normalized).toEqual({
      inputTokens: 1_000,
      uncachedInputTokens: 300,
      cachedInputTokens: 200,
      cacheWriteTokens: 500,
      cacheWrite30mTokens: 300,
      cacheWrite12hTokens: 200,
      outputTokens: 100,
      reasoningTokens: 40,
    });
    expect(normalizeOpenAISdkResponseUsage(undefined)).toBeNull();
    expect(normalizeOpenAISdkResponseUsage(null)).toBeNull();
  });

  it("allocates unlabelled cache writes using the request max TTL while preserving explicit 12h charges", () => {
    expect(resolveUnattributedCacheWriteTtl("30m")).toBe("30m");
    expect(resolveUnattributedCacheWriteTtl("12h")).toBe("12h");
    expect(resolveUnattributedCacheWriteTtl("none")).toBe("12h");
    expect(resolveUnattributedCacheWriteTtl(undefined)).toBe("12h");

    const unlabelled30m = normalizeOpenAISdkResponseUsage(
      {
        input_tokens: 5_000,
        input_tokens_details: {
          cached_tokens: 0,
          cache_write_tokens: 4_000,
        },
        output_tokens: 100,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 5_100,
      },
      { unattributedCacheWriteTtl: "30m" },
    )!;
    expect(unlabelled30m.cacheWrite30mTokens).toBe(4_000);
    expect(unlabelled30m.cacheWrite12hTokens).toBe(0);
    expect(calculateOpenAIUsageCost(astraRates, unlabelled30m).totalMicroUsd).toBe(52_000);

    // Explicit ttl_12h_tokens must never be downgraded or suppressed even under a 30m fallback.
    const explicit12hUnder30m = normalizeOpenAIUsage(
      {
        input_tokens: 5_000,
        input_tokens_details: {
          cached_tokens: 0,
          cache_write_tokens: 4_000,
          cache_write_tokens_details: {
            ttl_30m_tokens: 0,
            ttl_12h_tokens: 2_500,
          },
        },
        output_tokens: 100,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 5_100,
      },
      { unattributedCacheWriteTtl: "30m" },
    )!;
    expect(explicit12hUnder30m.cacheWrite12hTokens).toBe(2_500);
    expect(explicit12hUnder30m.cacheWrite30mTokens).toBe(1_500);
    // 1000*8 + 1500*10 + 2500*20 + 100*40 = 8,000 + 15,000 + 50,000 + 4,000 = 77,000.
    expect(calculateOpenAIUsageCost(astraRates, explicit12hUnder30m).totalMicroUsd).toBe(77_000);
  });

  it("guarantees settled cost <= reserved upper bound across all catalog models, boundaries, and breakdown shapes", () => {
    const ttls: ReadonlyArray<OpenAIReservationCacheWriteTtl> = ["30m", "12h"];
    const outputCaps = [1, 100, 4_096] as const;
    let checkedCases = 0;

    for (const profile of OPENAI_MODEL_PROFILES) {
      const rates = snapshotOpenAIModelRates(profile);
      const countedInputs = [
        0,
        1,
        1_000,
        5_000,
        271_999,
        272_000,
        272_001,
        Math.min(300_000, profile.contextWindowTokens),
        profile.contextWindowTokens,
      ];

      for (const ttl of ttls) {
        for (const countedInputTokens of countedInputs) {
          for (const maxOutputTokens of outputCaps) {
            const upperBound = calculateOpenAIReservationUpperBound({
              rates,
              countedInputTokens,
              maxOutputTokens,
              worstCaseCacheWriteTtl: ttl,
            });

            const actualInputs = [
              0,
              Math.floor(countedInputTokens / 2),
              Math.max(0, countedInputTokens - 1),
              countedInputTokens,
            ];
            const actualOutputs = [0, Math.floor(maxOutputTokens / 2), maxOutputTokens];

            for (const inputTokens of actualInputs) {
              const half = Math.floor(inputTokens / 2);
              const quarter = Math.floor(inputTokens / 4);
              const writeVariants: ReadonlyArray<{
                readonly cachedInputTokens?: number;
                readonly cacheWriteTokens?: number;
                readonly cacheWrite30mTokens?: number;
                readonly cacheWrite12hTokens?: number;
              }> = [
                // Zero writes, all uncached or all cached
                { cachedInputTokens: 0 },
                { cachedInputTokens: inputTokens },
                // Missing TTL breakdown (unlabelled cache_write_tokens only)
                { cachedInputTokens: 0, cacheWriteTokens: inputTokens },
                { cachedInputTokens: quarter, cacheWriteTokens: half },
                // Partial 30m breakdown (remaining unlabelled)
                {
                  cachedInputTokens: quarter,
                  cacheWriteTokens: half,
                  cacheWrite30mTokens: Math.floor(half / 2),
                },
                // Full 30m breakdown
                {
                  cachedInputTokens: quarter,
                  cacheWriteTokens: half,
                  cacheWrite30mTokens: half,
                  cacheWrite12hTokens: 0,
                },
                // Over-sum upstream counts (cached + writes > input)
                {
                  cachedInputTokens: inputTokens,
                  cacheWriteTokens: inputTokens,
                },
                // 12h partial/full breakdowns when the reservation allows 12h writes
                ...(ttl === "12h"
                  ? [
                      {
                        cachedInputTokens: quarter,
                        cacheWriteTokens: half,
                        cacheWrite12hTokens: Math.floor(half / 2),
                      },
                      {
                        cachedInputTokens: 0,
                        cacheWriteTokens: inputTokens,
                        cacheWrite30mTokens: quarter,
                        cacheWrite12hTokens: inputTokens - quarter,
                      },
                    ]
                  : []),
              ];

              for (const outputTokens of actualOutputs) {
                const reasoningTokens = Math.floor(outputTokens / 2);
                for (const variant of writeVariants) {
                  const normalized = normalizeOpenAIUsageTokens(
                    {
                      inputTokens,
                      outputTokens,
                      reasoningTokens,
                      ...variant,
                    },
                    { unattributedCacheWriteTtl: ttl },
                  );
                  expect(normalized).not.toBeNull();
                  const sdkNormalized = normalizeOpenAISdkResponseUsage(
                    {
                      input_tokens: inputTokens,
                      input_tokens_details: {
                        cached_tokens: variant.cachedInputTokens ?? 0,
                        cache_write_tokens: variant.cacheWriteTokens ?? 0,
                        ...(variant.cacheWrite30mTokens !== undefined ||
                        variant.cacheWrite12hTokens !== undefined
                          ? {
                              cache_write_tokens_details: {
                                ttl_30m_tokens: variant.cacheWrite30mTokens ?? 0,
                                ttl_12h_tokens: variant.cacheWrite12hTokens ?? 0,
                              },
                            }
                          : {}),
                      },
                      output_tokens: outputTokens,
                      output_tokens_details: { reasoning_tokens: reasoningTokens },
                      total_tokens: inputTokens + outputTokens,
                    },
                    { unattributedCacheWriteTtl: ttl },
                  );
                  expect(sdkNormalized).toEqual(normalized);
                  const tokens = normalized!;
                  expect(
                    tokens.uncachedInputTokens +
                      tokens.cachedInputTokens +
                      tokens.cacheWrite30mTokens +
                      tokens.cacheWrite12hTokens,
                  ).toBe(tokens.inputTokens);
                  expect(tokens.cacheWrite30mTokens + tokens.cacheWrite12hTokens).toBe(
                    tokens.cacheWriteTokens,
                  );
                  expect(tokens.reasoningTokens).toBeLessThanOrEqual(tokens.outputTokens);

                  const cost = calculateOpenAIUsageCost(rates, tokens);
                  expect(cost.totalMicroUsd).toBeLessThanOrEqual(upperBound.totalMicroUsd);
                  expect(
                    cost.categoryMicroUsd.input +
                      cost.categoryMicroUsd.cacheRead +
                      cost.categoryMicroUsd.cacheWrite +
                      cost.categoryMicroUsd.output,
                  ).toBe(cost.totalMicroUsd);
                  checkedCases += 1;
                }
              }
            }
          }
        }
      }
    }

    expect(checkedCases).toBeGreaterThan(5_000);
  });
});

describe("UTC monthly billing periods with anchor-day clamping", () => {
  it("clamps anchor day 31 across short non-leap and leap February months and year boundaries", () => {
    const beforeFebEnd = resolveUtcMonthlyBillingPeriod(Date.parse("2026-02-27T23:59:59.999Z"), 31);
    expect(beforeFebEnd.startAt).toBe("2026-01-31T00:00:00.000Z");
    expect(beforeFebEnd.endAt).toBe("2026-02-28T00:00:00.000Z");

    const atFebEnd = resolveUtcMonthlyBillingPeriod(Date.parse("2026-02-28T00:00:00.000Z"), 31);
    expect(atFebEnd.startAt).toBe("2026-02-28T00:00:00.000Z");
    expect(atFebEnd.endAt).toBe("2026-03-31T00:00:00.000Z");

    const leapFeb28 = resolveUtcMonthlyBillingPeriod(Date.parse("2028-02-28T12:00:00.000Z"), 31);
    expect(leapFeb28.startAt).toBe("2028-01-31T00:00:00.000Z");
    expect(leapFeb28.endAt).toBe("2028-02-29T00:00:00.000Z");

    const leapFeb29 = resolveUtcMonthlyBillingPeriod(Date.parse("2028-02-29T00:00:00.000Z"), 31);
    expect(leapFeb29.startAt).toBe("2028-02-29T00:00:00.000Z");
    expect(leapFeb29.endAt).toBe("2028-03-31T00:00:00.000Z");

    const januaryEarly = resolveUtcMonthlyBillingPeriod(Date.parse("2026-01-10T00:00:00.000Z"), 15);
    expect(januaryEarly.startAt).toBe("2025-12-15T00:00:00.000Z");
    expect(januaryEarly.endAt).toBe("2026-01-15T00:00:00.000Z");
  });
});

describe("OpenAI SDK spend-limit classification precedence", () => {
  it.each(OPENAI_DOCUMENTED_SPEND_LIMIT_CODES)(
    "classifies %s ahead of type=insufficient_quota and treats it as proven unsent",
    (code) => {
      const apiError = new APIError(
        429,
        {
          type: "insufficient_quota",
          code,
          message: `raw secret message for ${code}`,
        },
        undefined,
        new Headers(),
      );
      const classified = classifyOpenAISdkError(apiError);
      expect(classified.kind).toBe("spend_limit_reached");
      expect(classified.code).toBe(code);
      expect(classified.detail).not.toContain("raw secret");
      expect(isProvenUnsentOpenAISdkError(classified)).toBe(true);
    },
  );

  it("still classifies generic type=insufficient_quota without a specific spend code as credit_exhausted", () => {
    const apiError = new APIError(
      429,
      {
        type: "insufficient_quota",
        code: null,
        message: "raw quota text",
      },
      undefined,
      new Headers(),
    );
    const classified = classifyOpenAISdkError(apiError);
    expect(classified.kind).toBe("credit_exhausted");
    expect(isProvenUnsentOpenAISdkError(classified)).toBe(true);

    const serverErr = classifyOpenAISdkError(
      new APIError(500, { type: "server_error", message: "boom" }, undefined, new Headers()),
    );
    expect(serverErr.kind).toBe("upstream_error");
    expect(isProvenUnsentOpenAISdkError(serverErr)).toBe(false);
  });
});

describe("OpenAI worst-case cache-write TTL inference", () => {
  it("keeps 30m write premium for explicit 30m caching and raises to 12h for nested 12h breakpoints", () => {
    expect(
      inferOpenAIWorstCaseCacheWriteTtl({
        model: "gpt-6.3-astra",
        input: "hello",
      }),
    ).toBe("30m");

    expect(
      inferOpenAIWorstCaseCacheWriteTtl({
        model: "gpt-6.3-astra",
        input: "hello",
        prompt_cache_options: { mode: "explicit", ttl: "30m" },
      }),
    ).toBe("30m");

    expect(
      inferOpenAIWorstCaseCacheWriteTtl({
        model: "gpt-6.3-astra",
        input: "hello",
        prompt_cache_options: { mode: "explicit" },
      }),
    ).toBe("30m");

    expect(
      inferOpenAIWorstCaseCacheWriteTtl({
        model: "gpt-6.3-astra",
        prompt_cache_options: { mode: "explicit", ttl: "30m" },
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: "cached prefix",
                prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
              },
            ],
          },
        ],
      }),
    ).toBe("12h");

    expect(
      inferOpenAIWorstCaseCacheWriteTtl({
        model: "gpt-6.3-astra",
        prompt_cache_options: { mode: "implicit", ttl: "30m" },
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: "cached prefix",
                prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
              },
            ],
          },
        ],
      }),
    ).toBe("12h");
  });
});
