// @effect-diagnostics globalDate:off
import {
  GEMINI_MICRO_USD_PER_USD,
  ProviderInstanceId,
  type GeminiApiBudgetSettings,
  type GeminiAuthMode,
  type ServerProviderUsageLimits,
} from "@egresscode/contracts";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

const TOKENS_PER_MILLION = 1_000_000n;

export type GeminiRequestId = string;

export const GeminiSupportedModality = Schema.Literals(["text"]);
export type GeminiSupportedModality = typeof GeminiSupportedModality.Type;

export interface GeminiModelPricing {
  /** Global Vertex AI Standard USD per 1M tokens. Output includes thinking tokens. */
  readonly inputUsdPer1M: number;
  readonly cachedInputUsdPer1M: number;
  readonly outputUsdPer1M: number;
}

interface GeminiModelLongContextPricing extends GeminiModelPricing {
  /** Inclusive prompt token threshold; strictly greater input token counts use these rates. */
  readonly inputTokenThreshold: number;
}

export interface GeminiModelProfile {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly endpoint: "global";
  readonly pricingTier: "standard";
  readonly supportedModalities: ReadonlyArray<GeminiSupportedModality>;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly pricing: GeminiModelPricing;
  readonly longContextPricing?: GeminiModelLongContextPricing | undefined;
}

/**
 * Verified global Vertex AI Standard text-only pricing catalog (per cloud.google.com/model-garden/pricing).
 * Unknown models, regional endpoints, non-text modalities, and hosted tools are rejected at reserve time.
 */
export const GEMINI_MODEL_PROFILES: ReadonlyArray<GeminiModelProfile> = [
  {
    id: "gemini-3.1-flash-lite",
    name: "Gemini 3.1 Flash-Lite",
    shortName: "3.1 Flash-Lite",
    endpoint: "global",
    pricingTier: "standard",
    supportedModalities: ["text"],
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 65_536,
    pricing: {
      inputUsdPer1M: 0.25,
      cachedInputUsdPer1M: 0.025,
      outputUsdPer1M: 1.5,
    },
  },
  {
    id: "gemini-3.5-flash",
    name: "Gemini 3.5 Flash",
    shortName: "3.5 Flash",
    endpoint: "global",
    pricingTier: "standard",
    supportedModalities: ["text"],
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 65_536,
    pricing: {
      inputUsdPer1M: 1.5,
      cachedInputUsdPer1M: 0.15,
      outputUsdPer1M: 9,
    },
  },
];

/**
 * Documented Vertex AI express mode text-only pricing catalog for Google Cloud API key mode
 * (per docs.cloud.google.com/gemini/platform/models/start/express-mode and cloud.google.com/model-garden/pricing).
 */
export const GEMINI_EXPRESS_MODEL_PROFILES: ReadonlyArray<GeminiModelProfile> = [
  {
    id: "gemini-3-flash-preview",
    name: "Gemini 3 Flash Preview",
    shortName: "3 Flash Preview",
    endpoint: "global",
    pricingTier: "standard",
    supportedModalities: ["text"],
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 65_536,
    pricing: {
      inputUsdPer1M: 0.5,
      cachedInputUsdPer1M: 0.05,
      outputUsdPer1M: 3,
    },
  },
  {
    id: "gemini-3.1-pro-preview",
    name: "Gemini 3.1 Pro Preview",
    shortName: "3.1 Pro Preview",
    endpoint: "global",
    pricingTier: "standard",
    supportedModalities: ["text"],
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 65_536,
    pricing: {
      inputUsdPer1M: 2,
      cachedInputUsdPer1M: 0.2,
      outputUsdPer1M: 12,
    },
    longContextPricing: {
      inputTokenThreshold: 200_000,
      inputUsdPer1M: 4,
      cachedInputUsdPer1M: 0.4,
      outputUsdPer1M: 18,
    },
  },
];

const GEMINI_MODEL_PROFILE_BY_ID = new Map<string, GeminiModelProfile>(
  GEMINI_MODEL_PROFILES.map((profile) => [profile.id, profile]),
);

const GEMINI_EXPRESS_MODEL_PROFILE_BY_ID = new Map<string, GeminiModelProfile>(
  GEMINI_EXPRESS_MODEL_PROFILES.map((profile) => [profile.id, profile]),
);

export function getGeminiModelProfile(
  modelId: string,
  authMode: GeminiAuthMode = "adc",
): GeminiModelProfile | undefined {
  const catalog =
    authMode === "api-key" ? GEMINI_EXPRESS_MODEL_PROFILE_BY_ID : GEMINI_MODEL_PROFILE_BY_ID;
  return catalog.get(modelId.trim());
}

const GeminiLongContextRateSnapshot = Schema.Struct({
  inputTokenThreshold: Schema.Int.check(Schema.isGreaterThan(0)),
  inputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedInputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  outputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const GeminiRateSnapshot = Schema.Struct({
  modelId: Schema.String,
  endpoint: Schema.Literal("global"),
  pricingTier: Schema.Literal("standard"),
  inputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedInputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  outputMicroUsdPer1M: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  longContext: Schema.optionalKey(GeminiLongContextRateSnapshot),
});
export type GeminiRateSnapshot = typeof GeminiRateSnapshot.Type;

export const GeminiGateErrorCode = Schema.Literals([
  "budget_unconfigured_zero_cap",
  "spend_limit_exceeded",
  "concurrency_limit_exceeded",
  "context_window_exceeded",
  "unknown_model_pricing",
  "unsupported_endpoint",
  "unsupported_pricing_tier",
  "unsupported_modality",
  "unsupported_tool",
  "stale_policy",
  "invalid_request",
  "duplicate_reservation_conflict",
  "reservation_not_found",
  "accounting_unavailable",
]);
export type GeminiGateErrorCode = typeof GeminiGateErrorCode.Type;

export interface GeminiSpendSnapshot {
  readonly scope: "application";
  readonly checkedAt: string;
  readonly periodStartAt: string;
  readonly periodEndAt: string;
  readonly periodStartMs: number;
  readonly periodEndMs: number;
  readonly anchorDay: number;
  readonly policyFingerprint: string;
  readonly monthlySpendLimitMicroUsd: number;
  readonly settledSpendMicroUsd: number;
  readonly activeReservedMicroUsd: number;
  readonly unresolvedHoldMicroUsd: number;
  readonly totalCommittedMicroUsd: number;
  readonly remainingMicroUsd: number;
  readonly activeConcurrentRequests: number;
  readonly maxConcurrentRequests: number;
  readonly maxOutputTokens: number;
  readonly unresolvedRequestCount: number;
  readonly blockedByZeroCap: boolean;
  readonly isLocalEstimateOnly: true;
}

export class GeminiGateError extends Schema.TaggedError<
  GeminiGateError,
  { readonly brand: unique symbol }
>()("GeminiGateError", {
  code: GeminiGateErrorCode,
  detail: Schema.String,
  snapshot: Schema.optional(Schema.Unknown),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }

  get spendSnapshot(): GeminiSpendSnapshot | undefined {
    return this.snapshot as GeminiSpendSnapshot | undefined;
  }
}

export interface GeminiUsageTokens {
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly candidatesTokens: number;
  readonly thoughtsTokens: number;
  /** Total billed output tokens (candidatesTokens + thoughtsTokens). */
  readonly outputTokens: number;
}

export interface GeminiUsageTokensInput {
  /** Total prompt/input tokens including cachedInputTokens. */
  readonly inputTokens: number;
  /** Cached prompt tokens (subset of inputTokens). */
  readonly cachedInputTokens?: number | undefined;
  /** Non-thinking candidate output tokens (Vertex usageMetadata.candidatesTokenCount). */
  readonly candidatesTokens: number;
  /** Thinking tokens (Vertex usageMetadata.thoughtsTokenCount), billed at the output rate. */
  readonly thoughtsTokens?: number | undefined;
}

export interface GeminiRawModalityTokenCount {
  readonly modality?: string | null | undefined;
  readonly tokenCount?: number | null | undefined;
}

export interface GeminiRawUsageMetadata {
  readonly promptTokenCount?: number | null | undefined;
  readonly cachedContentTokenCount?: number | null | undefined;
  readonly candidatesTokenCount?: number | null | undefined;
  readonly thoughtsTokenCount?: number | null | undefined;
  readonly toolUsePromptTokenCount?: number | null | undefined;
  readonly promptTokensDetails?: ReadonlyArray<GeminiRawModalityTokenCount> | null | undefined;
  readonly candidatesTokensDetails?: ReadonlyArray<GeminiRawModalityTokenCount> | null | undefined;
}

export interface GeminiCategoryCostMicroUsd {
  readonly input: number;
  readonly cacheRead: number;
  readonly output: number;
}

export interface GeminiCostBreakdown {
  readonly totalMicroUsd: number;
  readonly categoryMicroUsd: GeminiCategoryCostMicroUsd;
  readonly cacheSavingsMicroUsd: number;
}

export interface GeminiUtcBillingPeriod {
  readonly anchorDay: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly startAt: string;
  readonly endAt: string;
}

export interface GeminiRequestAttribution {
  readonly gcpProjectId?: string | null | undefined;
  readonly gcpLocation?: string | null | undefined;
  readonly ecProjectId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly agentId?: string | null | undefined;
  readonly parentThreadId?: string | null | undefined;
  readonly runAttemptId?: string | null | undefined;
  readonly logicalStep?: number | null | undefined;
}

export interface GeminiRequestQuote {
  readonly requestId: GeminiRequestId;
  readonly instanceId: ProviderInstanceId;
  readonly authMode?: GeminiAuthMode | undefined;
  readonly modelId: string;
  readonly countedInputTokens: number;
  readonly requestedMaxOutputTokens?: number | undefined;
  /** Vertex endpoint; only "global" is priced and allowed. Defaults to "global". */
  readonly endpoint?: string | undefined;
  /** Vertex pricing tier; only "standard" is priced and allowed. Defaults to "standard". */
  readonly pricingTier?: string | undefined;
  /** Modalities present in the request; only "text" is priced and allowed. */
  readonly modalities?: ReadonlyArray<string> | undefined;
  /** Hosted Vertex/Google tools requested (e.g. google_search, code_execution). Must be empty. */
  readonly hostedTools?: ReadonlyArray<string> | undefined;
  readonly hasHostedTools?: boolean | undefined;
  readonly expectedPolicyFingerprint?: string | undefined;
  readonly attribution?: GeminiRequestAttribution | undefined;
}

export type GeminiReservationStatus = "reserved" | "settled" | "released" | "unresolved_hold";

export interface GeminiReservation {
  readonly requestId: GeminiRequestId;
  readonly reservedUpperBoundMicroUsd: number;
  readonly enforcedMaxOutputTokens: number;
  readonly countedInputTokens: number;
  readonly periodStartAt: string;
  readonly periodEndAt: string;
  readonly periodStartMs: number;
  readonly periodEndMs: number;
  readonly policyFingerprint: string;
  readonly rateSnapshot: GeminiRateSnapshot;
  readonly status: GeminiReservationStatus;
}

export type GeminiUnresolvedHoldReason =
  | "missing_usage"
  | "interrupted"
  | "timeout"
  | "transport_error"
  | "stream_incomplete"
  | "server_restart"
  | "ambiguous_error";

export type GeminiSettlement =
  | {
      readonly kind: "released_unsent";
      readonly reason: string;
      readonly settledAtMs?: number | undefined;
    }
  | {
      readonly kind: "settled";
      readonly responseId: string;
      readonly usage: GeminiUsageTokensInput;
      readonly settledAtMs?: number | undefined;
    }
  | {
      readonly kind: "unresolved_hold";
      readonly reason: GeminiUnresolvedHoldReason;
      readonly responseId?: string | null | undefined;
      readonly observedUsage?: GeminiUsageTokensInput | undefined;
      readonly detail?: string | undefined;
      readonly settledAtMs?: number | undefined;
    };

export interface GeminiBudgetScope {
  readonly scope: "application";
  readonly nowMs?: number | undefined;
}

export interface GeminiAttributionFilter {
  readonly ecProjectId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly parentThreadId?: string | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly sinceMs?: number | undefined;
  readonly untilMs?: number | undefined;
}

export interface GeminiAttributionSummary {
  readonly gcpProjectId: string | null;
  readonly gcpLocation: string | null;
  readonly ecProjectId: string | null;
  readonly threadId: string | null;
  readonly agentId: string | null;
  readonly parentThreadId: string | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly candidatesTokens: number;
  readonly thoughtsTokens: number;
  readonly outputTokens: number;
  readonly settledCostMicroUsd: number;
  readonly activeReservedMicroUsd: number;
  readonly unresolvedHoldMicroUsd: number;
  readonly settledRequestCount: number;
  readonly unresolvedRequestCount: number;
  readonly activeRequestCount: number;
}

export interface GeminiAccountingService {
  readonly reserve: (
    request: GeminiRequestQuote,
  ) => Effect.Effect<GeminiReservation, GeminiGateError>;
  readonly settle: (
    id: GeminiRequestId,
    outcome: GeminiSettlement,
  ) => Effect.Effect<void, GeminiGateError>;
  readonly snapshot: (
    scope?: GeminiBudgetScope,
  ) => Effect.Effect<GeminiSpendSnapshot, GeminiGateError>;
  /** Coalesced stream of committed application-wide spend snapshots. */
  readonly budgetChanges: Stream.Stream<GeminiSpendSnapshot>;
  readonly listAttribution: (
    filter?: GeminiAttributionFilter,
  ) => Effect.Effect<readonly GeminiAttributionSummary[], GeminiGateError>;
}

export class GeminiAccounting extends Context.Service<GeminiAccounting, GeminiAccountingService>()(
  "ec/usage/GeminiAccounting",
) {}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

function toNonNegativeSafeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function safeMicroUsdNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Micro-USD value exceeds MAX_SAFE_INTEGER: ${value.toString()}`);
  }
  return Number(value);
}

export function geminiMicroUsdToUsd(microUsd: number): number {
  return microUsd / GEMINI_MICRO_USD_PER_USD;
}

export function snapshotGeminiModelRates(
  profile: GeminiModelProfile,
  countedInputTokens?: number,
): GeminiRateSnapshot {
  const longContext = profile.longContextPricing;
  const useLongContext =
    longContext !== undefined &&
    countedInputTokens !== undefined &&
    countedInputTokens > longContext.inputTokenThreshold;
  const activePricing = useLongContext ? longContext : profile.pricing;
  return {
    modelId: profile.id,
    endpoint: profile.endpoint,
    pricingTier: profile.pricingTier,
    inputMicroUsdPer1M: Math.round(activePricing.inputUsdPer1M * GEMINI_MICRO_USD_PER_USD),
    cachedInputMicroUsdPer1M: Math.round(
      activePricing.cachedInputUsdPer1M * GEMINI_MICRO_USD_PER_USD,
    ),
    outputMicroUsdPer1M: Math.round(activePricing.outputUsdPer1M * GEMINI_MICRO_USD_PER_USD),
    ...(longContext
      ? {
          longContext: {
            inputTokenThreshold: longContext.inputTokenThreshold,
            inputMicroUsdPer1M: Math.round(longContext.inputUsdPer1M * GEMINI_MICRO_USD_PER_USD),
            cachedInputMicroUsdPer1M: Math.round(
              longContext.cachedInputUsdPer1M * GEMINI_MICRO_USD_PER_USD,
            ),
            outputMicroUsdPer1M: Math.round(longContext.outputUsdPer1M * GEMINI_MICRO_USD_PER_USD),
          },
        }
      : {}),
  };
}

/**
 * Normalize Gemini usage tokens into non-negative disjoint input buckets and combined billed output
 * (candidatesTokens + thoughtsTokens). Returns null when required counts are missing or inconsistent.
 */
export function normalizeGeminiUsageTokens(
  input: GeminiUsageTokensInput | null | undefined,
): GeminiUsageTokens | null {
  if (!input || typeof input !== "object") return null;
  const inputTokens = toNonNegativeSafeInt(input.inputTokens);
  const candidatesTokens = toNonNegativeSafeInt(input.candidatesTokens);
  if (inputTokens === null || candidatesTokens === null) return null;

  const cachedInputTokens =
    input.cachedInputTokens === undefined ? 0 : toNonNegativeSafeInt(input.cachedInputTokens);
  const thoughtsTokens =
    input.thoughtsTokens === undefined ? 0 : toNonNegativeSafeInt(input.thoughtsTokens);
  if (cachedInputTokens === null || thoughtsTokens === null) return null;
  if (cachedInputTokens > inputTokens) return null;

  const outputTokens = candidatesTokens + thoughtsTokens;
  if (!Number.isSafeInteger(outputTokens)) return null;

  return {
    inputTokens,
    uncachedInputTokens: inputTokens - cachedInputTokens,
    cachedInputTokens,
    candidatesTokens,
    thoughtsTokens,
    outputTokens,
  };
}

function hasUnpricedModalityTokens(
  details: ReadonlyArray<GeminiRawModalityTokenCount> | null | undefined,
): boolean {
  if (!details) return false;
  for (const entry of details) {
    const count = entry.tokenCount ?? 0;
    if (count > 0 && entry.modality?.trim().toUpperCase() !== "TEXT") {
      return true;
    }
  }
  return false;
}

/**
 * Parse raw Vertex/Gemini usageMetadata into normalized text-only token counts.
 * Rejects unpriced hosted tool prompt tokens or non-text modalities so callers hold conservatively.
 */
export function normalizeGeminiUsageMetadata(
  metadata: GeminiRawUsageMetadata | null | undefined,
): GeminiUsageTokens | null {
  if (!metadata || typeof metadata !== "object") return null;
  if (metadata.toolUsePromptTokenCount != null && metadata.toolUsePromptTokenCount > 0) {
    return null;
  }
  if (
    hasUnpricedModalityTokens(metadata.promptTokensDetails) ||
    hasUnpricedModalityTokens(metadata.candidatesTokensDetails)
  ) {
    return null;
  }
  if (metadata.promptTokenCount == null || metadata.candidatesTokenCount == null) {
    return null;
  }
  return normalizeGeminiUsageTokens({
    inputTokens: metadata.promptTokenCount,
    cachedInputTokens: metadata.cachedContentTokenCount ?? 0,
    candidatesTokens: metadata.candidatesTokenCount,
    thoughtsTokens: metadata.thoughtsTokenCount ?? 0,
  });
}

function allocateCategoriesToTotal(
  numerators: {
    readonly input: bigint;
    readonly cacheRead: bigint;
    readonly output: bigint;
  },
  totalMicroUsd: bigint,
): GeminiCategoryCostMicroUsd {
  const entries = [
    { key: "input" as const, num: numerators.input },
    { key: "cacheRead" as const, num: numerators.cacheRead },
    { key: "output" as const, num: numerators.output },
  ];

  const floors = { input: 0n, cacheRead: 0n, output: 0n };
  let floorSum = 0n;
  const remainders: Array<{
    readonly key: keyof GeminiCategoryCostMicroUsd;
    readonly rem: bigint;
  }> = [];

  for (const entry of entries) {
    const whole = entry.num / TOKENS_PER_MILLION;
    const rem = entry.num % TOKENS_PER_MILLION;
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
    output: safeMicroUsdNumber(floors.output),
  };
}

/**
 * Derive exact integer micro-USD cost, rounding up once at the total boundary.
 * Output tokens include both candidate and thinking tokens at the output rate.
 */
export function calculateGeminiUsageCost(
  rates: GeminiRateSnapshot,
  tokens: GeminiUsageTokens,
): GeminiCostBreakdown {
  const effectiveLongContext =
    rates.longContext !== undefined && tokens.inputTokens > rates.longContext.inputTokenThreshold
      ? rates.longContext
      : undefined;
  const inputRate = BigInt(
    effectiveLongContext
      ? Math.max(rates.inputMicroUsdPer1M, effectiveLongContext.inputMicroUsdPer1M)
      : rates.inputMicroUsdPer1M,
  );
  const cachedRate = BigInt(
    effectiveLongContext
      ? Math.max(rates.cachedInputMicroUsdPer1M, effectiveLongContext.cachedInputMicroUsdPer1M)
      : rates.cachedInputMicroUsdPer1M,
  );
  const outputRate = BigInt(
    effectiveLongContext
      ? Math.max(rates.outputMicroUsdPer1M, effectiveLongContext.outputMicroUsdPer1M)
      : rates.outputMicroUsdPer1M,
  );

  const inputNum = BigInt(tokens.uncachedInputTokens) * inputRate;
  const cacheReadNum = BigInt(tokens.cachedInputTokens) * cachedRate;
  const outputNum = BigInt(tokens.outputTokens) * outputRate;

  const totalNum = inputNum + cacheReadNum + outputNum;
  const totalMicroUsd = ceilDivBigInt(totalNum, TOKENS_PER_MILLION);

  const fullPriceCachedNum = BigInt(tokens.cachedInputTokens) * inputRate;
  const savingsNum = fullPriceCachedNum > cacheReadNum ? fullPriceCachedNum - cacheReadNum : 0n;
  const cacheSavingsMicroUsd = safeMicroUsdNumber(savingsNum / TOKENS_PER_MILLION);

  return {
    totalMicroUsd: safeMicroUsdNumber(totalMicroUsd),
    categoryMicroUsd: allocateCategoriesToTotal(
      { input: inputNum, cacheRead: cacheReadNum, output: outputNum },
      totalMicroUsd,
    ),
    cacheSavingsMicroUsd,
  };
}

/**
 * Compute worst-case micro-USD upper bound before dispatching a Gemini text request:
 * all counted input at uncached input rate plus enforced max output (covering thoughts) at output rate.
 */
export function calculateGeminiReservationUpperBound(input: {
  readonly rates: GeminiRateSnapshot;
  readonly countedInputTokens: number;
  readonly maxOutputTokens: number;
}): GeminiCostBreakdown {
  const countedInputTokens = toNonNegativeSafeInt(input.countedInputTokens);
  const maxOutputTokens = toNonNegativeSafeInt(input.maxOutputTokens);
  if (countedInputTokens === null || maxOutputTokens === null) {
    throw new RangeError("Reservation token counts must be non-negative safe integers.");
  }
  return calculateGeminiUsageCost(input.rates, {
    inputTokens: countedInputTokens,
    uncachedInputTokens: countedInputTokens,
    cachedInputTokens: 0,
    candidatesTokens: maxOutputTokens,
    thoughtsTokens: 0,
    outputTokens: maxOutputTokens,
  });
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
export function resolveGeminiUtcMonthlyBillingPeriod(
  nowMs: number,
  rawAnchorDay: number,
): GeminiUtcBillingPeriod {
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

export function formatGeminiBudgetPolicyFingerprint(policy: GeminiApiBudgetSettings): string {
  return JSON.stringify([
    policy.monthlySpendLimitMicroUsd,
    policy.billingPeriodAnchorDay,
    policy.maxConcurrentRequests,
    policy.maxOutputTokens,
  ]);
}

function areGeminiSpendSnapshotsEquivalent(
  left: GeminiSpendSnapshot,
  right: GeminiSpendSnapshot,
): boolean {
  return (
    left.scope === right.scope &&
    left.periodStartMs === right.periodStartMs &&
    left.periodEndMs === right.periodEndMs &&
    left.anchorDay === right.anchorDay &&
    left.policyFingerprint === right.policyFingerprint &&
    left.monthlySpendLimitMicroUsd === right.monthlySpendLimitMicroUsd &&
    left.settledSpendMicroUsd === right.settledSpendMicroUsd &&
    left.activeReservedMicroUsd === right.activeReservedMicroUsd &&
    left.unresolvedHoldMicroUsd === right.unresolvedHoldMicroUsd &&
    left.totalCommittedMicroUsd === right.totalCommittedMicroUsd &&
    left.remainingMicroUsd === right.remainingMicroUsd &&
    left.activeConcurrentRequests === right.activeConcurrentRequests &&
    left.maxConcurrentRequests === right.maxConcurrentRequests &&
    left.maxOutputTokens === right.maxOutputTokens &&
    left.unresolvedRequestCount === right.unresolvedRequestCount &&
    left.blockedByZeroCap === right.blockedByZeroCap
  );
}

export function makeGeminiRequestId(input: {
  readonly threadId: string;
  readonly runAttemptId: string;
  readonly logicalStep: number;
}): GeminiRequestId {
  const step = Math.trunc(input.logicalStep);
  if (!Number.isInteger(step) || step < 0) {
    throw new RangeError(`Invalid Gemini logicalStep: ${String(input.logicalStep)}`);
  }
  return `gemini:${input.threadId.trim()}:${input.runAttemptId.trim()}:step:${step}`;
}

/**
 * Convert a local Gemini spend snapshot into sanitized ServerProviderUsageLimits for provider UI.
 */
export function toGeminiServerProviderUsageLimits(
  snapshot: GeminiSpendSnapshot,
): ServerProviderUsageLimits {
  const localBudget = {
    scope: snapshot.scope,
    periodStartAt: snapshot.periodStartAt,
    periodEndAt: snapshot.periodEndAt,
    anchorDay: snapshot.anchorDay,
    monthlySpendLimitMicroUsd: snapshot.monthlySpendLimitMicroUsd,
    settledSpendMicroUsd: snapshot.settledSpendMicroUsd,
    activeReservedMicroUsd: snapshot.activeReservedMicroUsd,
    unresolvedHoldMicroUsd: snapshot.unresolvedHoldMicroUsd,
    totalCommittedMicroUsd: snapshot.totalCommittedMicroUsd,
    remainingMicroUsd: snapshot.remainingMicroUsd,
    activeConcurrentRequests: snapshot.activeConcurrentRequests,
    maxConcurrentRequests: snapshot.maxConcurrentRequests,
    maxOutputTokens: snapshot.maxOutputTokens,
    unresolvedRequestCount: snapshot.unresolvedRequestCount,
    blockedByZeroCap: snapshot.blockedByZeroCap,
    isLocalEstimateOnly: true as const,
  };

  if (snapshot.monthlySpendLimitMicroUsd === 0) {
    return {
      checkedAt: snapshot.checkedAt,
      windows: [],
      zeroSpendCap: true,
      localBudget,
    };
  }

  const rawPercent = (snapshot.totalCommittedMicroUsd / snapshot.monthlySpendLimitMicroUsd) * 100;
  const usedPercent = Math.min(100, Math.max(0, Math.round(rawPercent * 100) / 100));
  return {
    checkedAt: snapshot.checkedAt,
    windows: [
      {
        id: "gemini-local-monthly-spend",
        kind: "monthly",
        label: "Local monthly cap",
        usedPercent,
        resetsAt: snapshot.periodEndAt,
      },
    ],
    localBudget,
  };
}

const decodeRateSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(GeminiRateSnapshot));
const encodeRateSnapshotEffect = Schema.encodeEffect(Schema.fromJsonString(GeminiRateSnapshot));
const isGeminiGateError = Schema.is(GeminiGateError);

interface AggregateRow {
  readonly settled_micro_usd: number;
  readonly active_reserved_micro_usd: number;
  readonly unresolved_hold_micro_usd: number;
  readonly active_slots: number;
  readonly unresolved_count: number;
}

interface ExistingRequestRow {
  readonly request_id: string;
  readonly status: GeminiReservationStatus;
  readonly rate_snapshot_json: string;
  readonly reserved_upper_bound_micro_usd: number;
  readonly response_id: string | null;
}

interface AttributionRow {
  readonly gcp_project_id: string | null;
  readonly gcp_location: string | null;
  readonly ec_project_id: string | null;
  readonly thread_id: string | null;
  readonly agent_id: string | null;
  readonly parent_thread_id: string | null;
  readonly provider_instance_id: string;
  readonly model_id: string;
  readonly input_tokens: number;
  readonly uncached_input_tokens: number;
  readonly cached_input_tokens: number;
  readonly candidates_tokens: number;
  readonly thoughts_tokens: number;
  readonly output_tokens: number;
  readonly settled_cost_micro_usd: number;
  readonly active_reserved_micro_usd: number;
  readonly unresolved_hold_micro_usd: number;
  readonly settled_request_count: number;
  readonly unresolved_request_count: number;
  readonly active_request_count: number;
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildSpendSnapshot(input: {
  readonly nowMs: number;
  readonly policy: GeminiApiBudgetSettings;
  readonly aggregate: AggregateRow;
}): GeminiSpendSnapshot {
  const period = resolveGeminiUtcMonthlyBillingPeriod(
    input.nowMs,
    input.policy.billingPeriodAnchorDay,
  );
  const settledSpendMicroUsd = Number(input.aggregate.settled_micro_usd ?? 0);
  const activeReservedMicroUsd = Number(input.aggregate.active_reserved_micro_usd ?? 0);
  const unresolvedHoldMicroUsd = Number(input.aggregate.unresolved_hold_micro_usd ?? 0);
  const totalCommittedMicroUsd =
    settledSpendMicroUsd + activeReservedMicroUsd + unresolvedHoldMicroUsd;
  const remainingMicroUsd = Math.max(
    0,
    input.policy.monthlySpendLimitMicroUsd - totalCommittedMicroUsd,
  );

  return {
    scope: "application",
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(input.nowMs)),
    periodStartAt: period.startAt,
    periodEndAt: period.endAt,
    periodStartMs: period.startMs,
    periodEndMs: period.endMs,
    anchorDay: period.anchorDay,
    policyFingerprint: formatGeminiBudgetPolicyFingerprint(input.policy),
    monthlySpendLimitMicroUsd: input.policy.monthlySpendLimitMicroUsd,
    settledSpendMicroUsd,
    activeReservedMicroUsd,
    unresolvedHoldMicroUsd,
    totalCommittedMicroUsd,
    remainingMicroUsd,
    activeConcurrentRequests: Number(input.aggregate.active_slots ?? 0),
    maxConcurrentRequests: input.policy.maxConcurrentRequests,
    maxOutputTokens: input.policy.maxOutputTokens,
    unresolvedRequestCount: Number(input.aggregate.unresolved_count ?? 0),
    blockedByZeroCap: input.policy.monthlySpendLimitMicroUsd === 0,
    isLocalEstimateOnly: true,
  };
}

function mapAccountingError(detail: string, cause: unknown): GeminiGateError {
  if (isGeminiGateError(cause)) return cause;
  return new GeminiGateError({
    code: "accounting_unavailable",
    detail,
    cause,
  });
}

let bootSequence = 0;

export interface MakeGeminiAccountingOptions {
  /** Override boot identity in tests to simulate a server restart against the same database. */
  readonly bootId?: string | undefined;
}

// Single owning EC server process with one memoized GeminiAccounting layer per SQLite DB:
// cross-boot orphan recovery converts foreign owner_boot_id rows to unresolved_hold.
const make = Effect.fn("GeminiAccounting.make")(function* (options?: MakeGeminiAccountingOptions) {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = Option.getOrUndefined(yield* Effect.serviceOption(SecureRandom.SecureRandom));
  const bootNowMs = yield* Clock.currentTimeMillis;
  const bootId =
    options?.bootId?.trim() ||
    (random ? yield* random.uuidV4() : `gemini-boot:${bootNowMs}:${++bootSequence}`);
  const pendingSettlements = new Map<GeminiRequestId, GeminiSettlement>();

  interface BudgetSubscriber {
    readonly queue: Queue.Queue<GeminiSpendSnapshot>;
    lastDelivered: GeminiSpendSnapshot | undefined;
  }
  interface PublishedBudgetState {
    readonly snapshot: GeminiSpendSnapshot;
    readonly seq: number;
    readonly periodEndMs: number;
  }

  const serviceScope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope));
  const subscribers = new Set<BudgetSubscriber>();
  const lifecycleSemaphore = yield* Semaphore.make(1);
  const triggerQueue = yield* Queue.sliding<void>(1);
  const MAX_ROLLOVER_SLEEP_MS = 2_000_000_000;
  const PUBLISH_RETRY_INITIAL_BACKOFF_MS = 1_000;
  const PUBLISH_RETRY_MAX_BACKOFF_MS = 30_000;
  let commitSeq = 0;
  let publisherScope: Scope.Closeable | null = null;
  let lastPublished: PublishedBudgetState | undefined;
  let lastPolicyFingerprint: string | undefined;
  let consecutiveReadFailures = 0;
  let serviceClosed = false;

  const signalCommittedChange = Effect.sync(() => {
    commitSeq += 1;
    if (!serviceClosed && subscribers.size > 0) {
      Queue.offerUnsafe(triggerQueue, undefined);
    }
  });

  const recoverOrphanedReservationsInTx = Effect.fn("GeminiAccounting.recoverOrphans")(function* (
    nowMs: number,
    periodEndMs: number,
  ) {
    yield* sql`
      UPDATE gemini_api_accounting_requests
      SET
        status = 'unresolved_hold',
        slot_active = 0,
        hold_micro_usd = reserved_upper_bound_micro_usd,
        hold_until_ms = CASE
          WHEN hold_until_ms < ${periodEndMs} THEN ${periodEndMs}
          ELSE hold_until_ms
        END,
        settlement_reason = 'server_restart',
        settlement_detail = 'In-flight request converted to conservative hold after server restart.',
        settled_at_ms = COALESCE(settled_at_ms, ${nowMs}),
        updated_at_ms = ${nowMs}
      WHERE scope = 'application'
        AND status = 'reserved'
        AND owner_boot_id != ${bootId}
    `;
  });

  // Normal holds expire at reservation period_end_ms; orphan recovery extends hold_until_ms to cover the active period.
  const queryAggregateInPeriod = (
    periodStartMs: number,
    periodEndMs: number,
    readOnly: boolean,
  ) => {
    const query = sql<AggregateRow>`
      SELECT
        COALESCE(SUM(CASE
          WHEN status = 'settled'
            AND reserved_at_ms < ${periodEndMs}
            AND (reserved_at_ms >= ${periodStartMs} OR period_end_ms > ${periodStartMs})
          THEN actual_cost_micro_usd
          ELSE 0
        END), 0) AS settled_micro_usd,
        COALESCE(SUM(CASE
          WHEN status = 'reserved' AND owner_boot_id = ${bootId}
          THEN reserved_upper_bound_micro_usd
          ELSE 0
        END), 0) AS active_reserved_micro_usd,
        COALESCE(SUM(CASE
          WHEN (
            status = 'unresolved_hold'
            AND reserved_at_ms < ${periodEndMs}
            AND (reserved_at_ms >= ${periodStartMs} OR hold_until_ms > ${periodStartMs})
          ) THEN hold_micro_usd
          WHEN status = 'reserved' AND owner_boot_id != ${bootId}
          THEN reserved_upper_bound_micro_usd
          ELSE 0
        END), 0) AS unresolved_hold_micro_usd,
        COALESCE(SUM(CASE
          WHEN slot_active = 1 AND owner_boot_id = ${bootId}
          THEN 1
          ELSE 0
        END), 0) AS active_slots,
        COALESCE(SUM(CASE
          WHEN (
            status = 'unresolved_hold'
            AND reserved_at_ms < ${periodEndMs}
            AND (reserved_at_ms >= ${periodStartMs} OR hold_until_ms > ${periodStartMs})
          ) OR (status = 'reserved' AND owner_boot_id != ${bootId})
          THEN 1
          ELSE 0
        END), 0) AS unresolved_count
      FROM gemini_api_accounting_requests
      WHERE scope = 'application'
    `;
    return readOnly ? query.pipe(NodeSqliteClient.readOnly) : query;
  };

  // Convert prior process's in-flight reservations to conservative holds on startup so slots never wedge.
  yield* Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const settings = yield* serverSettings.getSettings;
    const period = resolveGeminiUtcMonthlyBillingPeriod(
      nowMs,
      settings.geminiApiBudget.billingPeriodAnchorDay,
    );
    yield* sql.withTransaction(recoverOrphanedReservationsInTx(nowMs, period.endMs));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Gemini accounting startup recovery skipped", { cause }),
    ),
  );

  const applySettlementInTx = Effect.fn("GeminiAccounting.applySettlementInTx")(function* (
    requestId: GeminiRequestId,
    outcome: GeminiSettlement,
    nowMs: number,
  ) {
    const settledAtMs = outcome.settledAtMs ?? nowMs;
    const [existing] = yield* sql<ExistingRequestRow>`
      SELECT
        request_id,
        status,
        rate_snapshot_json,
        reserved_upper_bound_micro_usd,
        response_id
      FROM gemini_api_accounting_requests
      WHERE request_id = ${requestId}
    `;
    if (!existing) {
      return yield* new GeminiGateError({
        code: "reservation_not_found",
        detail: `Gemini accounting reservation '${requestId}' was not found.`,
      });
    }

    // Settled and released-unsent states are terminal; repeated settles are idempotent no-ops.
    if (existing.status === "settled" || existing.status === "released") {
      return false;
    }

    // Never discard an unresolved hold via released_unsent; repeated holds are idempotent.
    if (existing.status === "unresolved_hold" && outcome.kind !== "settled") {
      return false;
    }

    if (outcome.kind === "released_unsent") {
      yield* sql`
        UPDATE gemini_api_accounting_requests
        SET
          status = 'released',
          slot_active = 0,
          hold_micro_usd = 0,
          actual_cost_micro_usd = 0,
          settlement_reason = ${outcome.reason},
          settlement_detail = NULL,
          settled_at_ms = ${settledAtMs},
          updated_at_ms = ${nowMs}
        WHERE request_id = ${requestId}
      `;
      return true;
    }

    const rateSnapshot = decodeRateSnapshot(existing.rate_snapshot_json);

    if (outcome.kind === "unresolved_hold") {
      const observedNormalized = outcome.observedUsage
        ? normalizeGeminiUsageTokens(outcome.observedUsage)
        : null;
      const observedCost = observedNormalized
        ? calculateGeminiUsageCost(rateSnapshot, observedNormalized).totalMicroUsd
        : 0;
      const holdMicroUsd = Math.max(existing.reserved_upper_bound_micro_usd, observedCost);
      const responseId = normalizeOptionalId(outcome.responseId) ?? existing.response_id;

      yield* sql`
        UPDATE gemini_api_accounting_requests
        SET
          status = 'unresolved_hold',
          slot_active = 0,
          hold_micro_usd = ${holdMicroUsd},
          response_id = ${responseId},
          settlement_reason = ${outcome.reason},
          settlement_detail = ${outcome.detail ?? null},
          settled_at_ms = ${settledAtMs},
          updated_at_ms = ${nowMs}
        WHERE request_id = ${requestId}
      `;
      return true;
    }

    const responseId = outcome.responseId.trim();
    const normalizedTokens = normalizeGeminiUsageTokens(outcome.usage);
    if (responseId.length === 0 || normalizedTokens === null) {
      // Fall back to a conservative hold instead of losing spend when settlement input is invalid.
      yield* sql`
        UPDATE gemini_api_accounting_requests
        SET
          status = 'unresolved_hold',
          slot_active = 0,
          hold_micro_usd = reserved_upper_bound_micro_usd,
          response_id = ${normalizeOptionalId(responseId) ?? existing.response_id},
          settlement_reason = 'missing_usage',
          settlement_detail = 'Settlement payload lacked a valid response ID or token usage counts.',
          settled_at_ms = ${settledAtMs},
          updated_at_ms = ${nowMs}
        WHERE request_id = ${requestId}
      `;
      return true;
    }

    const [duplicateResponse] = yield* sql<{ readonly request_id: string }>`
      SELECT request_id
      FROM gemini_api_accounting_requests
      WHERE status = 'settled'
        AND response_id = ${responseId}
        AND request_id != ${requestId}
    `;
    if (duplicateResponse) {
      return yield* new GeminiGateError({
        code: "duplicate_reservation_conflict",
        detail: `Gemini response '${responseId}' is already settled under '${duplicateResponse.request_id}'.`,
      });
    }

    const cost = calculateGeminiUsageCost(rateSnapshot, normalizedTokens);

    yield* sql`
      UPDATE gemini_api_accounting_requests
      SET
        status = 'settled',
        slot_active = 0,
        hold_micro_usd = 0,
        actual_cost_micro_usd = ${cost.totalMicroUsd},
        input_cost_micro_usd = ${cost.categoryMicroUsd.input},
        cache_read_cost_micro_usd = ${cost.categoryMicroUsd.cacheRead},
        output_cost_micro_usd = ${cost.categoryMicroUsd.output},
        cache_savings_micro_usd = ${cost.cacheSavingsMicroUsd},
        response_id = ${responseId},
        input_tokens = ${normalizedTokens.inputTokens},
        uncached_input_tokens = ${normalizedTokens.uncachedInputTokens},
        cached_input_tokens = ${normalizedTokens.cachedInputTokens},
        output_tokens = ${normalizedTokens.outputTokens},
        candidates_tokens = ${normalizedTokens.candidatesTokens},
        thoughts_tokens = ${normalizedTokens.thoughtsTokens},
        settlement_reason = 'settled',
        settlement_detail = NULL,
        settled_at_ms = ${settledAtMs},
        updated_at_ms = ${nowMs}
      WHERE request_id = ${requestId}
    `;
    return true;
  });

  const flushPendingSettlements = Effect.fn("GeminiAccounting.flushPendingSettlements")(function* (
    skipRequestId?: GeminiRequestId,
  ) {
    if (pendingSettlements.size === 0) return;
    const entries = Array.from(pendingSettlements.entries()).filter(
      ([pendingId]) => pendingId !== skipRequestId,
    );
    if (entries.length === 0) return;

    const flushed: Array<GeminiRequestId> = [];
    let anyChanged = false;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        for (const [pendingId, pendingOutcome] of entries) {
          const changed = yield* applySettlementInTx(pendingId, pendingOutcome, nowMs).pipe(
            Effect.catchIf(
              (err) => isGeminiGateError(err) && err.code === "reservation_not_found",
              () => Effect.succeed(false),
            ),
          );
          if (changed) {
            anyChanged = true;
          }
          flushed.push(pendingId);
        }
      }),
    );
    for (const pendingId of flushed) {
      pendingSettlements.delete(pendingId);
    }
    if (anyChanged) {
      yield* signalCommittedChange;
    }
  });

  const reserve: GeminiAccountingService["reserve"] = Effect.fn("GeminiAccounting.reserve")(
    function* (request: GeminiRequestQuote) {
      const requestId = request.requestId.trim();
      if (requestId.length === 0) {
        return yield* new GeminiGateError({
          code: "invalid_request",
          detail: "Gemini accounting reservation requires a non-empty requestId.",
        });
      }
      const authMode: GeminiAuthMode = request.authMode ?? "adc";
      const modelId = request.modelId.trim();
      const profile = getGeminiModelProfile(modelId, authMode);
      if (!profile) {
        return yield* new GeminiGateError({
          code: "unknown_model_pricing",
          detail:
            authMode === "api-key"
              ? `Gemini model '${modelId || "<missing>"}' is not in the supported Vertex AI express mode pricing catalog.`
              : `Gemini model '${modelId || "<missing>"}' is not in the verified global Vertex Standard pricing catalog.`,
        });
      }

      const rawEndpoint = request.endpoint ?? request.attribution?.gcpLocation ?? "global";
      const normalizedEndpoint = rawEndpoint.trim();
      if (normalizedEndpoint !== "global") {
        return yield* new GeminiGateError({
          code: "unsupported_endpoint",
          detail: `Gemini endpoint '${normalizedEndpoint || "<empty>"}' is not supported; only global Vertex Standard pricing is allowed.`,
        });
      }

      const rawPricingTier = request.pricingTier ?? "standard";
      const normalizedPricingTier = rawPricingTier.trim();
      if (normalizedPricingTier !== "standard") {
        return yield* new GeminiGateError({
          code: "unsupported_pricing_tier",
          detail: `Gemini pricing tier '${normalizedPricingTier || "<empty>"}' is not supported; only Standard pricing is allowed.`,
        });
      }

      if (request.modalities !== undefined) {
        for (const modality of request.modalities) {
          if (typeof modality !== "string" || modality.trim() !== "text") {
            return yield* new GeminiGateError({
              code: "unsupported_modality",
              detail: `Gemini modality '${String(modality)}' is not supported; only text requests are priced.`,
            });
          }
        }
      }

      if (
        request.hasHostedTools === true ||
        (request.hostedTools !== undefined && request.hostedTools.length > 0)
      ) {
        const listed = request.hostedTools?.join(", ") || "hosted tools";
        return yield* new GeminiGateError({
          code: "unsupported_tool",
          detail: `Gemini hosted tools (${listed}) are not supported by local spend gating.`,
        });
      }

      if (!Number.isSafeInteger(request.countedInputTokens) || request.countedInputTokens < 0) {
        return yield* new GeminiGateError({
          code: "invalid_request",
          detail: "countedInputTokens must be a non-negative integer.",
        });
      }
      if (request.countedInputTokens > profile.contextWindowTokens) {
        return yield* new GeminiGateError({
          code: "context_window_exceeded",
          detail: `Counted input tokens (${request.countedInputTokens}) exceed ${profile.id}'s context window (${profile.contextWindowTokens}).`,
        });
      }
      if (
        request.requestedMaxOutputTokens !== undefined &&
        (!Number.isSafeInteger(request.requestedMaxOutputTokens) ||
          request.requestedMaxOutputTokens < 1)
      ) {
        return yield* new GeminiGateError({
          code: "invalid_request",
          detail: "requestedMaxOutputTokens must be a positive integer.",
        });
      }

      // Resolve catalog rates server-side using counted input tokens so tiered models never underprice.
      const rateSnapshot = snapshotGeminiModelRates(profile, request.countedInputTokens);
      const rateSnapshotJson = yield* encodeRateSnapshotEffect(rateSnapshot).pipe(
        Effect.mapError(
          (cause) =>
            new GeminiGateError({
              code: "invalid_request",
              detail: "Invalid Gemini model rate snapshot.",
              cause,
            }),
        ),
      );

      yield* flushPendingSettlements().pipe(
        Effect.mapError((cause) =>
          mapAccountingError(
            "Could not flush pending Gemini API settlements before reserve.",
            cause,
          ),
        ),
      );

      return yield* serverSettings
        .withSettingsSnapshot((settings) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const nowMs = yield* Clock.currentTimeMillis;
              const policy = settings.geminiApiBudget;
              const policyFingerprint = formatGeminiBudgetPolicyFingerprint(policy);
              const period = resolveGeminiUtcMonthlyBillingPeriod(
                nowMs,
                policy.billingPeriodAnchorDay,
              );

              yield* recoverOrphanedReservationsInTx(nowMs, period.endMs);

              const [existing] = yield* sql<{ readonly request_id: string }>`
                SELECT request_id
                FROM gemini_api_accounting_requests
                WHERE request_id = ${requestId}
              `;
              if (existing) {
                return yield* new GeminiGateError({
                  code: "duplicate_reservation_conflict",
                  detail: `Gemini accounting reservation '${requestId}' already exists.`,
                });
              }

              const [aggregateRow] = yield* queryAggregateInPeriod(
                period.startMs,
                period.endMs,
                false,
              );
              const currentSnapshot = buildSpendSnapshot({
                nowMs,
                policy,
                aggregate: aggregateRow ?? {
                  settled_micro_usd: 0,
                  active_reserved_micro_usd: 0,
                  unresolved_hold_micro_usd: 0,
                  active_slots: 0,
                  unresolved_count: 0,
                },
              });

              if (
                request.expectedPolicyFingerprint !== undefined &&
                request.expectedPolicyFingerprint !== policyFingerprint
              ) {
                return yield* new GeminiGateError({
                  code: "stale_policy",
                  detail:
                    "Gemini API budget settings changed before dispatch. Refresh policy and retry.",
                  snapshot: currentSnapshot,
                });
              }

              if (policy.monthlySpendLimitMicroUsd === 0) {
                return yield* new GeminiGateError({
                  code: "budget_unconfigured_zero_cap",
                  detail:
                    "Gemini API spending is blocked because the local monthly spend cap is $0.00. Configure a positive cap in Settings before generating.",
                  snapshot: currentSnapshot,
                });
              }

              if (currentSnapshot.activeConcurrentRequests >= policy.maxConcurrentRequests) {
                return yield* new GeminiGateError({
                  code: "concurrency_limit_exceeded",
                  detail: `Gemini API concurrency limit reached (${currentSnapshot.activeConcurrentRequests}/${policy.maxConcurrentRequests} active requests).`,
                  snapshot: currentSnapshot,
                });
              }

              const enforcedMaxOutputTokens = Math.min(
                request.requestedMaxOutputTokens ?? policy.maxOutputTokens,
                policy.maxOutputTokens,
                profile.maxOutputTokens,
              );

              const upperBound = calculateGeminiReservationUpperBound({
                rates: rateSnapshot,
                countedInputTokens: request.countedInputTokens,
                maxOutputTokens: enforcedMaxOutputTokens,
              });

              if (
                currentSnapshot.totalCommittedMicroUsd + upperBound.totalMicroUsd >
                policy.monthlySpendLimitMicroUsd
              ) {
                return yield* new GeminiGateError({
                  code: "spend_limit_exceeded",
                  detail: `Gemini API local spend cap would be exceeded: committed ${geminiMicroUsdToUsd(currentSnapshot.totalCommittedMicroUsd).toFixed(6)} USD + reserved ${geminiMicroUsdToUsd(upperBound.totalMicroUsd).toFixed(6)} USD > limit ${geminiMicroUsdToUsd(policy.monthlySpendLimitMicroUsd).toFixed(6)} USD.`,
                  snapshot: currentSnapshot,
                });
              }

              const attr = request.attribution;
              const logicalStep =
                typeof attr?.logicalStep === "number" &&
                Number.isInteger(attr.logicalStep) &&
                attr.logicalStep >= 0
                  ? attr.logicalStep
                  : null;

              yield* sql`
                INSERT INTO gemini_api_accounting_requests (
                  request_id,
                  scope,
                  status,
                  slot_active,
                  owner_boot_id,
                  provider_instance_id,
                  model_id,
                  gcp_project_id,
                  gcp_location,
                  ec_project_id,
                  thread_id,
                  agent_id,
                  parent_thread_id,
                  run_attempt_id,
                  logical_step,
                  policy_fingerprint,
                  policy_limit_micro_usd,
                  policy_max_concurrency,
                  enforced_max_output_tokens,
                  anchor_day,
                  period_start_ms,
                  period_end_ms,
                  hold_until_ms,
                  counted_input_tokens,
                  rate_snapshot_json,
                  reserved_upper_bound_micro_usd,
                  reserved_at_ms,
                  updated_at_ms
                ) VALUES (
                  ${requestId},
                  'application',
                  'reserved',
                  1,
                  ${bootId},
                  ${request.instanceId},
                  ${profile.id},
                  ${normalizeOptionalId(attr?.gcpProjectId)},
                  ${normalizedEndpoint},
                  ${normalizeOptionalId(attr?.ecProjectId)},
                  ${normalizeOptionalId(attr?.threadId)},
                  ${normalizeOptionalId(attr?.agentId)},
                  ${normalizeOptionalId(attr?.parentThreadId)},
                  ${normalizeOptionalId(attr?.runAttemptId)},
                  ${logicalStep},
                  ${policyFingerprint},
                  ${policy.monthlySpendLimitMicroUsd},
                  ${policy.maxConcurrentRequests},
                  ${enforcedMaxOutputTokens},
                  ${period.anchorDay},
                  ${period.startMs},
                  ${period.endMs},
                  ${period.endMs},
                  ${request.countedInputTokens},
                  ${rateSnapshotJson},
                  ${upperBound.totalMicroUsd},
                  ${nowMs},
                  ${nowMs}
                )
              `;

              return {
                requestId,
                reservedUpperBoundMicroUsd: upperBound.totalMicroUsd,
                enforcedMaxOutputTokens,
                countedInputTokens: request.countedInputTokens,
                periodStartAt: period.startAt,
                periodEndAt: period.endAt,
                periodStartMs: period.startMs,
                periodEndMs: period.endMs,
                policyFingerprint,
                rateSnapshot,
                status: "reserved",
              } satisfies GeminiReservation;
            }),
          ),
        )
        .pipe(
          Effect.tap(() => signalCommittedChange),
          Effect.mapError((cause) =>
            mapAccountingError("Could not reserve Gemini API spend and concurrency slot.", cause),
          ),
        );
    },
  );

  const settle: GeminiAccountingService["settle"] = Effect.fn("GeminiAccounting.settle")(function* (
    id: GeminiRequestId,
    outcome: GeminiSettlement,
  ) {
    const requestId = id.trim();
    if (requestId.length === 0) {
      return yield* new GeminiGateError({
        code: "invalid_request",
        detail: "Gemini accounting settlement requires a non-empty requestId.",
      });
    }

    const changed = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          return yield* applySettlementInTx(requestId, outcome, nowMs);
        }),
      )
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            pendingSettlements.delete(requestId);
          }),
        ),
        Effect.tapError((cause) =>
          Effect.sync(() => {
            if (isGeminiGateError(cause) && cause.code !== "accounting_unavailable") {
              return;
            }
            const fallbackOutcome: GeminiSettlement =
              outcome.kind === "settled"
                ? {
                    kind: "unresolved_hold",
                    reason: "ambiguous_error",
                    responseId: outcome.responseId,
                    observedUsage: outcome.usage,
                    detail:
                      "Primary settlement failed transiently; held conservatively until storage recovered.",
                    settledAtMs: outcome.settledAtMs,
                  }
                : outcome;
            const prior = pendingSettlements.get(requestId);
            if (
              !prior ||
              prior.kind === "released_unsent" ||
              fallbackOutcome.kind !== "released_unsent"
            ) {
              pendingSettlements.set(requestId, fallbackOutcome);
            }
          }),
        ),
        Effect.mapError((cause) =>
          mapAccountingError("Could not settle Gemini API accounting reservation.", cause),
        ),
      );

    if (changed) {
      yield* signalCommittedChange;
    }

    if (pendingSettlements.size > 0) {
      yield* flushPendingSettlements(requestId).pipe(Effect.ignore);
    }
  });

  const snapshot: GeminiAccountingService["snapshot"] = Effect.fn("GeminiAccounting.snapshot")(
    function* (scope?: GeminiBudgetScope) {
      if (pendingSettlements.size > 0) {
        yield* flushPendingSettlements().pipe(Effect.ignore);
      }
      return yield* Effect.gen(function* () {
        const nowMs = scope?.nowMs ?? (yield* Clock.currentTimeMillis);
        const settings = yield* serverSettings.getSettings;
        const policy = settings.geminiApiBudget;
        const period = resolveGeminiUtcMonthlyBillingPeriod(nowMs, policy.billingPeriodAnchorDay);
        const [aggregateRow] = yield* queryAggregateInPeriod(period.startMs, period.endMs, true);
        return buildSpendSnapshot({
          nowMs,
          policy,
          aggregate: aggregateRow ?? {
            settled_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unresolved_hold_micro_usd: 0,
            active_slots: 0,
            unresolved_count: 0,
          },
        });
      }).pipe(
        Effect.mapError((cause) =>
          mapAccountingError("Could not read Gemini API spend snapshot.", cause),
        ),
      );
    },
  );

  const listAttribution: GeminiAccountingService["listAttribution"] = Effect.fn(
    "GeminiAccounting.listAttribution",
  )(function* (filter?: GeminiAttributionFilter) {
    const ecProjectId = filter?.ecProjectId ?? null;
    const threadId = filter?.threadId ?? null;
    const agentId = filter?.agentId ?? null;
    const parentThreadId = filter?.parentThreadId ?? null;
    const providerInstanceId = filter?.providerInstanceId ?? null;
    const sinceMs = filter?.sinceMs ?? null;
    const untilMs = filter?.untilMs ?? null;

    const rows = yield* sql<AttributionRow>`
      SELECT
        gcp_project_id,
        gcp_location,
        ec_project_id,
        thread_id,
        agent_id,
        parent_thread_id,
        provider_instance_id,
        model_id,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN input_tokens ELSE 0 END), 0) AS input_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN uncached_input_tokens ELSE 0 END), 0) AS uncached_input_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN cached_input_tokens ELSE 0 END), 0) AS cached_input_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN candidates_tokens ELSE 0 END), 0) AS candidates_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN thoughts_tokens ELSE 0 END), 0) AS thoughts_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN output_tokens ELSE 0 END), 0) AS output_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN actual_cost_micro_usd ELSE 0 END), 0) AS settled_cost_micro_usd,
        COALESCE(SUM(CASE WHEN status = 'reserved' AND owner_boot_id = ${bootId} THEN reserved_upper_bound_micro_usd ELSE 0 END), 0) AS active_reserved_micro_usd,
        COALESCE(SUM(CASE
          WHEN status = 'unresolved_hold' THEN hold_micro_usd
          WHEN status = 'reserved' AND owner_boot_id != ${bootId} THEN reserved_upper_bound_micro_usd
          ELSE 0
        END), 0) AS unresolved_hold_micro_usd,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN 1 ELSE 0 END), 0) AS settled_request_count,
        COALESCE(SUM(CASE
          WHEN status = 'unresolved_hold' OR (status = 'reserved' AND owner_boot_id != ${bootId})
          THEN 1
          ELSE 0
        END), 0) AS unresolved_request_count,
        COALESCE(SUM(CASE WHEN status = 'reserved' AND owner_boot_id = ${bootId} THEN 1 ELSE 0 END), 0) AS active_request_count
      FROM gemini_api_accounting_requests
      WHERE scope = 'application'
        AND status != 'released'
        AND (${ecProjectId} IS NULL OR ec_project_id = ${ecProjectId})
        AND (${threadId} IS NULL OR thread_id = ${threadId})
        AND (${agentId} IS NULL OR agent_id = ${agentId})
        AND (${parentThreadId} IS NULL OR parent_thread_id = ${parentThreadId})
        AND (${providerInstanceId} IS NULL OR provider_instance_id = ${providerInstanceId})
        AND (${sinceMs} IS NULL OR reserved_at_ms >= ${sinceMs})
        AND (${untilMs} IS NULL OR reserved_at_ms < ${untilMs})
      GROUP BY
        gcp_project_id,
        gcp_location,
        ec_project_id,
        thread_id,
        agent_id,
        parent_thread_id,
        provider_instance_id,
        model_id
      ORDER BY
        ec_project_id ASC,
        thread_id ASC,
        agent_id ASC,
        provider_instance_id ASC,
        model_id ASC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        mapAccountingError("Could not read Gemini API attribution summary.", cause),
      ),
    );

    return rows.map((row): GeminiAttributionSummary => ({
      gcpProjectId: row.gcp_project_id,
      gcpLocation: row.gcp_location,
      ecProjectId: row.ec_project_id,
      threadId: row.thread_id,
      agentId: row.agent_id,
      parentThreadId: row.parent_thread_id,
      providerInstanceId: ProviderInstanceId.make(row.provider_instance_id),
      modelId: row.model_id,
      inputTokens: Number(row.input_tokens),
      uncachedInputTokens: Number(row.uncached_input_tokens),
      cachedInputTokens: Number(row.cached_input_tokens),
      candidatesTokens: Number(row.candidates_tokens),
      thoughtsTokens: Number(row.thoughts_tokens),
      outputTokens: Number(row.output_tokens),
      settledCostMicroUsd: Number(row.settled_cost_micro_usd),
      activeReservedMicroUsd: Number(row.active_reserved_micro_usd),
      unresolvedHoldMicroUsd: Number(row.unresolved_hold_micro_usd),
      settledRequestCount: Number(row.settled_request_count),
      unresolvedRequestCount: Number(row.unresolved_request_count),
      activeRequestCount: Number(row.active_request_count),
    }));
  });

  const readSnapshotForPublish = snapshot();

  const hasUnseededSubscriber = () => {
    for (const subscriber of subscribers) {
      if (subscriber.lastDelivered === undefined) {
        return true;
      }
    }
    return false;
  };

  const retryBackoffMs = () =>
    Math.min(
      PUBLISH_RETRY_MAX_BACKOFF_MS,
      PUBLISH_RETRY_INITIAL_BACKOFF_MS *
        2 ** Math.min(Math.max(0, consecutiveReadFailures - 1), 10),
    );

  const deliverToSubscribers = (next: GeminiSpendSnapshot, readSeq: number) => {
    lastPublished = {
      snapshot: next,
      seq: readSeq,
      periodEndMs: next.periodEndMs,
    };
    lastPolicyFingerprint = next.policyFingerprint;
    consecutiveReadFailures = 0;
    for (const subscriber of subscribers) {
      if (
        subscriber.lastDelivered === undefined ||
        !areGeminiSpendSnapshotsEquivalent(subscriber.lastDelivered, next)
      ) {
        subscriber.lastDelivered = next;
        Queue.offerUnsafe(subscriber.queue, next);
      }
    }
  };

  const publishLatest = Effect.gen(function* () {
    const seqBeforeRead = commitSeq;
    return yield* readSnapshotForPublish.pipe(
      Effect.tap((next) =>
        Effect.sync(() => {
          deliverToSubscribers(next, seqBeforeRead);
        }),
      ),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          consecutiveReadFailures += 1;
        }).pipe(
          Effect.andThen(
            Effect.logWarning("Gemini accounting budget publish read failed", { cause }),
          ),
          Effect.as(false),
        ),
      ),
    );
  });

  const stopPublisherLocked = Effect.gen(function* () {
    const scope = publisherScope;
    publisherScope = null;
    lastPublished = undefined;
    lastPolicyFingerprint = undefined;
    consecutiveReadFailures = 0;
    yield* Queue.clear(triggerQueue).pipe(Effect.ignore);
    if (scope !== null) {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const startPublisherLocked = Effect.gen(function* () {
    if (serviceClosed || publisherScope !== null || subscribers.size === 0) {
      return;
    }
    const scope = yield* Scope.make();
    publisherScope = scope;

    // Subscribe to settings changes before initial publish so policy edits during attach are buffered.
    const settingsChanges = yield* serverSettings.subscribeChanges.pipe(Scope.provide(scope));
    yield* publishLatest;

    // Watch Gemini budget policy changes only; unrelated server settings edits do not read SQLite.
    yield* settingsChanges.pipe(
      Stream.runForEach((nextSettings) =>
        Effect.sync(() => {
          const nextFingerprint = formatGeminiBudgetPolicyFingerprint(nextSettings.geminiApiBudget);
          if (lastPolicyFingerprint === undefined || nextFingerprint !== lastPolicyFingerprint) {
            lastPolicyFingerprint = nextFingerprint;
            commitSeq += 1;
            if (!serviceClosed && subscribers.size > 0) {
              Queue.offerUnsafe(triggerQueue, undefined);
            }
          }
        }),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope, { startImmediately: true }),
    );

    // Coalesced commit, UTC rollover, and bounded interruptible retry loop while subscribers exist.
    yield* Effect.gen(function* () {
      while (true) {
        const nowMs = yield* Clock.currentTimeMillis;
        const needsImmediatePublish =
          consecutiveReadFailures === 0 &&
          (lastPublished === undefined ||
            lastPublished.seq < commitSeq ||
            nowMs >= lastPublished.periodEndMs ||
            hasUnseededSubscriber());

        if (!needsImmediatePublish) {
          if (consecutiveReadFailures > 0) {
            const backoffMs = retryBackoffMs();
            yield* Effect.raceFirst(
              Queue.take(triggerQueue).pipe(Effect.asVoid),
              Effect.sleep(Duration.millis(backoffMs)),
            );
          } else if (lastPublished === undefined) {
            yield* Queue.take(triggerQueue);
          } else {
            const remainingMs = lastPublished.periodEndMs - nowMs;
            if (remainingMs > 0) {
              const sleepMs = Math.min(remainingMs, MAX_ROLLOVER_SLEEP_MS);
              const wokenByTrigger = yield* Effect.raceFirst(
                Queue.take(triggerQueue).pipe(Effect.as(true)),
                Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as(false)),
              );
              if (!wokenByTrigger) {
                const afterSleepMs = yield* Clock.currentTimeMillis;
                if (afterSleepMs < lastPublished.periodEndMs) {
                  continue;
                }
              }
            }
          }
        }

        const checkMs = yield* Clock.currentTimeMillis;
        const shouldRead =
          consecutiveReadFailures > 0 ||
          lastPublished === undefined ||
          lastPublished.seq < commitSeq ||
          checkMs >= lastPublished.periodEndMs ||
          hasUnseededSubscriber();
        if (!shouldRead) {
          continue;
        }

        yield* Queue.clear(triggerQueue).pipe(Effect.ignore);
        yield* publishLatest;
      }
    }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope, { startImmediately: true }));
  });

  if (serviceScope !== undefined) {
    yield* Scope.addFinalizer(
      serviceScope,
      lifecycleSemaphore.withPermits(1)(
        Effect.gen(function* () {
          serviceClosed = true;
          const activeSubscribers = Array.from(subscribers);
          subscribers.clear();
          yield* stopPublisherLocked;
          for (const subscriber of activeSubscribers) {
            yield* Queue.shutdown(subscriber.queue).pipe(Effect.ignore);
          }
        }),
      ),
    );
  }

  const budgetChanges: Stream.Stream<GeminiSpendSnapshot> = Stream.unwrap(
    Effect.acquireRelease(
      Effect.gen(function* () {
        const queue = yield* Queue.sliding<GeminiSpendSnapshot>(1);
        const subscriber: BudgetSubscriber = {
          queue,
          lastDelivered: undefined,
        };
        yield* lifecycleSemaphore.withPermits(1)(
          Effect.gen(function* () {
            if (serviceClosed) {
              yield* Queue.shutdown(queue);
              return;
            }
            const nowMs = yield* Clock.currentTimeMillis;
            subscribers.add(subscriber);
            if (publisherScope === null) {
              yield* startPublisherLocked;
            } else if (
              lastPublished !== undefined &&
              lastPublished.seq === commitSeq &&
              consecutiveReadFailures === 0 &&
              nowMs < lastPublished.periodEndMs
            ) {
              subscriber.lastDelivered = lastPublished.snapshot;
              Queue.offerUnsafe(subscriber.queue, lastPublished.snapshot);
            } else {
              Queue.offerUnsafe(triggerQueue, undefined);
            }
          }),
        );
        return subscriber;
      }),
      (subscriber) =>
        Effect.gen(function* () {
          subscribers.delete(subscriber);
          yield* Queue.shutdown(subscriber.queue).pipe(Effect.ignore);
          yield* lifecycleSemaphore.withPermits(1)(
            Effect.gen(function* () {
              if (subscribers.size === 0) {
                yield* stopPublisherLocked;
              }
            }),
          );
        }),
    ).pipe(Effect.map((subscriber) => Stream.fromQueue(subscriber.queue))),
  );

  return GeminiAccounting.of({
    reserve,
    settle,
    snapshot,
    budgetChanges,
    listAttribution,
  });
});

export const layerLive = Layer.effect(GeminiAccounting, make());

export const layerWithOptions = (options?: MakeGeminiAccountingOptions) =>
  Layer.effect(GeminiAccounting, make(options));
