// @effect-diagnostics globalDate:off
import { OPENAI_MICRO_USD_PER_USD } from "@egresscode/contracts";
import type { ResponseUsage } from "openai/resources/responses/responses";
import * as Schema from "effect/Schema";

import type { OpenAIModelProfile } from "./catalog.ts";

export { OPENAI_MICRO_USD_PER_USD };

/**
 * Exact BigInt denominator:
 * 1_000_000 (tokens per 1M) * 10_000 (long-context multiplier scale) * 10_000 (cache multiplier scale).
 */
const TOKENS_PER_MILLION = 1_000_000n;
const MULTIPLIER_SCALE = 10_000n;
const COST_DENOMINATOR = TOKENS_PER_MILLION * MULTIPLIER_SCALE * MULTIPLIER_SCALE;

export const OpenAICacheWriteTtl = Schema.Literals(["none", "30m", "12h"]);
export type OpenAICacheWriteTtl = typeof OpenAICacheWriteTtl.Type;

export const OpenAIReservationCacheWriteTtl = Schema.Literals(["30m", "12h"]);
export type OpenAIReservationCacheWriteTtl = typeof OpenAIReservationCacheWriteTtl.Type;

export const OpenAILongContextRateSnapshot = Schema.Struct({
  inputThresholdTokens: Schema.Int.check(Schema.isGreaterThan(0)),
  inputMultiplier: Schema.Finite.check(Schema.isGreaterThan(0)),
  cachedInputMultiplier: Schema.Finite.check(Schema.isGreaterThan(0)),
  outputMultiplier: Schema.Finite.check(Schema.isGreaterThan(0)),
});
export type OpenAILongContextRateSnapshot = typeof OpenAILongContextRateSnapshot.Type;

export const OpenAIRateSnapshot = Schema.Struct({
  modelId: Schema.String,
  pricingTier: Schema.Literal("standard"),
  inputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedInputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  outputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cacheWrite30mMultiplier: Schema.Finite.check(Schema.isGreaterThan(0)),
  cacheWrite12hMultiplier: Schema.Finite.check(Schema.isGreaterThan(0)),
  longContext: Schema.NullOr(OpenAILongContextRateSnapshot),
});
export type OpenAIRateSnapshot = typeof OpenAIRateSnapshot.Type;

export interface OpenAIUsageTokens {
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheWrite30mTokens: number;
  readonly cacheWrite12hTokens: number;
  /** Output tokens already include reasoningTokens; never add reasoningTokens again. */
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

export interface OpenAIUsageTokensInput {
  readonly inputTokens: number;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly cacheWrite30mTokens?: number | undefined;
  readonly cacheWrite12hTokens?: number | undefined;
  readonly outputTokens: number;
  readonly reasoningTokens?: number | undefined;
}

export interface OpenAIUsageNormalizationOptions {
  readonly unattributedCacheWriteTtl?: OpenAIReservationCacheWriteTtl | undefined;
}

export type OpenAIUsageSource = OpenAIUsageTokensInput | ResponseUsage;

export interface OpenAICategoryCostMicroUsd {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface OpenAICostBreakdown {
  readonly isLongContext: boolean;
  readonly totalMicroUsd: number;
  readonly categoryMicroUsd: OpenAICategoryCostMicroUsd;
  readonly cacheSavingsMicroUsd: number;
}

export interface OpenAIUtcBillingPeriod {
  readonly anchorDay: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly startAt: string;
  readonly endAt: string;
}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

function scaleMultiplier(value: number): bigint {
  return BigInt(Math.round(value * Number(MULTIPLIER_SCALE)));
}

function toNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  if (!Number.isInteger(value)) return null;
  return value;
}

function optionalNonNegativeInt(value: unknown): number {
  const parsed = toNonNegativeInt(value);
  return parsed ?? 0;
}

function safeMicroUsdNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Micro-USD value exceeds MAX_SAFE_INTEGER: ${value.toString()}`);
  }
  return Number(value);
}

export function microUsdToUsd(microUsd: number): number {
  return microUsd / OPENAI_MICRO_USD_PER_USD;
}

export function usdToMicroUsdCeil(usd: number): number {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new RangeError(`Invalid USD amount: ${String(usd)}`);
  }
  return Math.ceil(usd * OPENAI_MICRO_USD_PER_USD);
}

export function snapshotOpenAIModelRates(profile: OpenAIModelProfile): OpenAIRateSnapshot {
  return {
    modelId: profile.id,
    pricingTier: "standard",
    inputMicroUsdPer1M: Math.round(profile.pricing.inputUsdPer1M * OPENAI_MICRO_USD_PER_USD),
    cachedInputMicroUsdPer1M: Math.round(
      profile.pricing.cachedInputUsdPer1M * OPENAI_MICRO_USD_PER_USD,
    ),
    outputMicroUsdPer1M: Math.round(profile.pricing.outputUsdPer1M * OPENAI_MICRO_USD_PER_USD),
    cacheWrite30mMultiplier: profile.pricing.cacheWriteMultipliers.ttl30m,
    cacheWrite12hMultiplier: profile.pricing.cacheWriteMultipliers.ttl12h,
    longContext: profile.pricing.longContext ? { ...profile.pricing.longContext } : null,
  };
}

/**
 * Map a request or persisted cache-write TTL onto the fallback bucket for unlabelled writes.
 * Only an explicit "30m" maximum allocates unlabelled writes at 30m; otherwise fall back to 12h.
 */
export function resolveUnattributedCacheWriteTtl(
  ttl: OpenAICacheWriteTtl | null | undefined,
): OpenAIReservationCacheWriteTtl {
  return ttl === "30m" ? "30m" : "12h";
}

/**
 * Normalize token counts into non-negative disjoint input buckets (uncached + cached + writes = input)
 * and output (already including reasoning). Explicit 30m/12h writes are preserved; unlabelled writes
 * use unattributedCacheWriteTtl (defaulting conservatively to 12h when omitted).
 */
export function normalizeOpenAIUsageTokens(
  input: OpenAIUsageTokensInput,
  options?: OpenAIUsageNormalizationOptions,
): OpenAIUsageTokens | null {
  const inputTokens = toNonNegativeInt(input.inputTokens);
  const outputTokens = toNonNegativeInt(input.outputTokens);
  if (inputTokens === null || outputTokens === null) return null;

  const rawCached = optionalNonNegativeInt(input.cachedInputTokens);
  const rawWrite30m = optionalNonNegativeInt(input.cacheWrite30mTokens);
  const rawWrite12h = optionalNonNegativeInt(input.cacheWrite12hTokens);
  const rawWriteTotal = Math.max(
    optionalNonNegativeInt(input.cacheWriteTokens),
    rawWrite30m + rawWrite12h,
  );

  // Preserve higher-priced explicit cache writes before cached reads if upstream sums exceed input.
  const unattributedTtl = resolveUnattributedCacheWriteTtl(options?.unattributedCacheWriteTtl);
  const boundedWriteTotal = Math.min(rawWriteTotal, inputTokens);
  const write12hFromDetails = Math.min(rawWrite12h, boundedWriteTotal);
  const write30mFromDetails = Math.min(rawWrite30m, boundedWriteTotal - write12hFromDetails);
  const unattributedWrites = boundedWriteTotal - write12hFromDetails - write30mFromDetails;
  const write30m = write30mFromDetails + (unattributedTtl === "30m" ? unattributedWrites : 0);
  const write12h = write12hFromDetails + (unattributedTtl === "12h" ? unattributedWrites : 0);

  const boundedCached = Math.min(rawCached, inputTokens - boundedWriteTotal);
  const uncachedInputTokens = inputTokens - boundedWriteTotal - boundedCached;
  const reasoningTokens = Math.min(optionalNonNegativeInt(input.reasoningTokens), outputTokens);

  return {
    inputTokens,
    uncachedInputTokens,
    cachedInputTokens: boundedCached,
    cacheWriteTokens: boundedWriteTotal,
    cacheWrite30mTokens: write30m,
    cacheWrite12hTokens: write12h,
    outputTokens,
    reasoningTokens,
  };
}

/**
 * Parse official OpenAI Responses SDK usage into normalized token counts.
 * Returns null when required input_tokens or output_tokens fields are absent or invalid.
 */
export function normalizeOpenAISdkResponseUsage(
  usage: ResponseUsage | null | undefined,
  options?: OpenAIUsageNormalizationOptions,
): OpenAIUsageTokens | null {
  if (!usage || typeof usage !== "object") return null;
  return normalizeOpenAIUsageTokens(
    {
      inputTokens: usage.input_tokens,
      cachedInputTokens: usage.input_tokens_details?.cached_tokens,
      cacheWriteTokens: usage.input_tokens_details?.cache_write_tokens,
      cacheWrite30mTokens: usage.input_tokens_details?.cache_write_tokens_details?.ttl_30m_tokens,
      cacheWrite12hTokens: usage.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens,
      outputTokens: usage.output_tokens,
      reasoningTokens: usage.output_tokens_details?.reasoning_tokens,
    },
    options,
  );
}

/**
 * Normalize either raw OpenAI SDK ResponseUsage or camelCase OpenAIUsageTokensInput
 * through one shared TTL-aware normalization path.
 */
export function normalizeOpenAIUsage(
  usage: OpenAIUsageSource | null | undefined,
  options?: OpenAIUsageNormalizationOptions,
): OpenAIUsageTokens | null {
  if (!usage || typeof usage !== "object") return null;
  if ("inputTokens" in usage) {
    return normalizeOpenAIUsageTokens(usage, options);
  }
  return normalizeOpenAISdkResponseUsage(usage, options);
}

function allocateCategoriesToTotal(
  numerators: {
    readonly input: bigint;
    readonly cacheRead: bigint;
    readonly cacheWrite: bigint;
    readonly output: bigint;
  },
  totalMicroUsd: bigint,
): OpenAICategoryCostMicroUsd {
  const entries = [
    { key: "input" as const, num: numerators.input },
    { key: "cacheRead" as const, num: numerators.cacheRead },
    { key: "cacheWrite" as const, num: numerators.cacheWrite },
    { key: "output" as const, num: numerators.output },
  ];

  const floors = { input: 0n, cacheRead: 0n, cacheWrite: 0n, output: 0n };
  let floorSum = 0n;
  const remainders: Array<{
    readonly key: keyof OpenAICategoryCostMicroUsd;
    readonly rem: bigint;
  }> = [];

  for (const entry of entries) {
    const whole = entry.num / COST_DENOMINATOR;
    const rem = entry.num % COST_DENOMINATOR;
    floors[entry.key] = whole;
    floorSum += whole;
    if (rem > 0n) {
      remainders.push({ key: entry.key, rem });
    }
  }

  let deficit = totalMicroUsd - floorSum;
  remainders.sort((left, right) => (right.rem > left.rem ? 1 : right.rem < left.rem ? -1 : 0));
  for (const item of remainders) {
    if (deficit <= 0n) break;
    floors[item.key] += 1n;
    deficit -= 1n;
  }

  return {
    input: safeMicroUsdNumber(floors.input),
    cacheRead: safeMicroUsdNumber(floors.cacheRead),
    cacheWrite: safeMicroUsdNumber(floors.cacheWrite),
    output: safeMicroUsdNumber(floors.output),
  };
}

/**
 * Derive exact integer micro-USD cost by category once, rounding up at the total boundary.
 * Reasoning tokens are part of outputTokens and are never billed a second time.
 */
export function calculateOpenAIUsageCost(
  rates: OpenAIRateSnapshot,
  tokens: OpenAIUsageTokens,
): OpenAICostBreakdown {
  const isLongContext =
    rates.longContext !== null && tokens.inputTokens > rates.longContext.inputThresholdTokens;

  const lcInput =
    isLongContext && rates.longContext !== null
      ? scaleMultiplier(rates.longContext.inputMultiplier)
      : MULTIPLIER_SCALE;
  const lcCached =
    isLongContext && rates.longContext !== null
      ? scaleMultiplier(rates.longContext.cachedInputMultiplier)
      : MULTIPLIER_SCALE;
  const lcOutput =
    isLongContext && rates.longContext !== null
      ? scaleMultiplier(rates.longContext.outputMultiplier)
      : MULTIPLIER_SCALE;

  const inputRate = BigInt(rates.inputMicroUsdPer1M);
  const cachedRate = BigInt(rates.cachedInputMicroUsdPer1M);
  const outputRate = BigInt(rates.outputMicroUsdPer1M);
  const write30mMul = scaleMultiplier(rates.cacheWrite30mMultiplier);
  const write12hMul = scaleMultiplier(rates.cacheWrite12hMultiplier);

  const inputNum = BigInt(tokens.uncachedInputTokens) * inputRate * lcInput * MULTIPLIER_SCALE;
  const cacheReadNum = BigInt(tokens.cachedInputTokens) * cachedRate * lcCached * MULTIPLIER_SCALE;
  const cacheWrite30mNum = BigInt(tokens.cacheWrite30mTokens) * inputRate * lcInput * write30mMul;
  const cacheWrite12hNum = BigInt(tokens.cacheWrite12hTokens) * inputRate * lcInput * write12hMul;
  const cacheWriteNum = cacheWrite30mNum + cacheWrite12hNum;
  const outputNum = BigInt(tokens.outputTokens) * outputRate * lcOutput * MULTIPLIER_SCALE;

  const totalNum = inputNum + cacheReadNum + cacheWriteNum + outputNum;
  const totalMicroUsd = ceilDivBigInt(totalNum, COST_DENOMINATOR);

  const fullPriceCachedNum =
    BigInt(tokens.cachedInputTokens) * inputRate * lcInput * MULTIPLIER_SCALE;
  const savingsNum = fullPriceCachedNum > cacheReadNum ? fullPriceCachedNum - cacheReadNum : 0n;
  const cacheSavingsMicroUsd = safeMicroUsdNumber(savingsNum / COST_DENOMINATOR);

  return {
    isLongContext,
    totalMicroUsd: safeMicroUsdNumber(totalMicroUsd),
    categoryMicroUsd: allocateCategoriesToTotal(
      {
        input: inputNum,
        cacheRead: cacheReadNum,
        cacheWrite: cacheWriteNum,
        output: outputNum,
      },
      totalMicroUsd,
    ),
    cacheSavingsMicroUsd,
  };
}

/**
 * Compute a worst-case micro-USD upper bound before dispatching a generation request.
 * Assumes inputTokens.count matches billed input, maxOutputTokens caps output, and cache writes stay
 * within worstCaseCacheWriteTtl; higher upstream counts or explicit 12h writes are still billed in full.
 */
export function calculateOpenAIReservationUpperBound(input: {
  readonly rates: OpenAIRateSnapshot;
  readonly countedInputTokens: number;
  readonly maxOutputTokens: number;
  readonly worstCaseCacheWriteTtl?: OpenAICacheWriteTtl | undefined;
}): OpenAICostBreakdown {
  const countedInputTokens = toNonNegativeInt(input.countedInputTokens);
  const maxOutputTokens = toNonNegativeInt(input.maxOutputTokens);
  if (countedInputTokens === null || maxOutputTokens === null) {
    throw new RangeError("Reservation token counts must be non-negative integers.");
  }
  const ttl = input.worstCaseCacheWriteTtl ?? "30m";
  const tokens: OpenAIUsageTokens = {
    inputTokens: countedInputTokens,
    uncachedInputTokens: ttl === "none" ? countedInputTokens : 0,
    cachedInputTokens: 0,
    cacheWriteTokens: ttl === "none" ? 0 : countedInputTokens,
    cacheWrite30mTokens: ttl === "30m" ? countedInputTokens : 0,
    cacheWrite12hTokens: ttl === "12h" ? countedInputTokens : 0,
    outputTokens: maxOutputTokens,
    reasoningTokens: 0,
  };
  return calculateOpenAIUsageCost(input.rates, tokens);
}

function daysInUtcMonth(year: number, monthZeroBased: number): number {
  return new Date(Date.UTC(year, monthZeroBased + 1, 0)).getUTCDate();
}

function clampedUtcAnchorMs(year: number, monthZeroBased: number, anchorDay: number): number {
  const clampedDay = Math.min(anchorDay, daysInUtcMonth(year, monthZeroBased));
  return Date.UTC(year, monthZeroBased, clampedDay, 0, 0, 0, 0);
}

/**
 * Resolve the active UTC monthly billing period [startMs, endMs) for anchorDay in 1..31,
 * clamping anchor days beyond the end of shorter months (e.g. 31 -> Feb 28 / Feb 29).
 */
export function resolveUtcMonthlyBillingPeriod(
  nowMs: number,
  rawAnchorDay: number,
): OpenAIUtcBillingPeriod {
  const anchorDay = Math.min(31, Math.max(1, Math.trunc(rawAnchorDay)));
  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();

  const currentMonthAnchor = clampedUtcAnchorMs(year, month, anchorDay);
  let startMs: number;
  let endMs: number;
  if (nowMs >= currentMonthAnchor) {
    startMs = currentMonthAnchor;
    const nextYear = month === 11 ? year + 1 : year;
    const nextMonth = month === 11 ? 0 : month + 1;
    endMs = clampedUtcAnchorMs(nextYear, nextMonth, anchorDay);
  } else {
    const prevYear = month === 0 ? year - 1 : year;
    const prevMonth = month === 0 ? 11 : month - 1;
    startMs = clampedUtcAnchorMs(prevYear, prevMonth, anchorDay);
    endMs = currentMonthAnchor;
  }

  return {
    anchorDay,
    startMs,
    endMs,
    startAt: new Date(startMs).toISOString(),
    endAt: new Date(endMs).toISOString(),
  };
}
