import {
  type OrchestrationV2ThreadUsage,
  ProviderOptionSelections,
  UsageProviderKind,
} from "@egresscode/contracts";
import type { UsageSpeed } from "@egresscode/provider-core/server/usage";
import * as Schema from "effect/Schema";

import type { AggregateOptions } from "./usageAggregation.ts";
import { lookupRate, priceUsage } from "./usagePricing.ts";

export type ThreadPricing = Pick<
  AggregateOptions,
  "rates" | "priceOverrides" | "modelAliases" | "rateModel"
>;

export interface ThreadUsageGroup extends OrchestrationV2ThreadUsage {
  readonly model: string | null;
  readonly driver: string | null;
  readonly options: string | null;
  readonly cacheCreationTokens: number;
  readonly cacheRecordedTurns: number;
  readonly zeroCacheTurns: number;
}

const decodeOptions = Schema.decodeUnknownOption(Schema.fromJsonString(ProviderOptionSelections));
const isUsageProvider = Schema.is(UsageProviderKind);

function usageSpeed(options: string | null): UsageSpeed {
  if (options === null) return "standard";
  const decoded = decodeOptions(options);
  if (decoded._tag === "None") return "standard";
  const tier = decoded.value.find((option) => option.id === "serviceTier")?.value;
  if (tier === "ultrafast") return "ultrafast";
  if (tier === "priority" || tier === "fast") return "fast";
  return decoded.value.some(({ id, value }) => id === "fastMode" && value === true)
    ? "fast"
    : "standard";
}

export function summarizeThreadUsage(
  groups: readonly ThreadUsageGroup[],
  pricing: ThreadPricing = { rates: new Map() },
): OrchestrationV2ThreadUsage {
  let turnCount = 0;
  let countedTurns = 0;
  let timedTurns = 0;
  let durationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheRecordedTurns = 0;
  let reasoningTokens = 0;
  let otherTokens = 0;
  let pricedTurns = 0;
  let costAmount = 0;
  let costCurrency: string | null = null;
  let mixedCurrency = false;
  let costEstimated = false;
  let cacheSavingsUsd = 0;
  let cacheSavingsTurns = 0;
  for (const group of groups) {
    turnCount += group.turnCount;
    timedTurns += group.timedTurns;
    durationMs += group.durationMs ?? 0;
    if (group.inputTokens === null || group.outputTokens === null) continue;
    countedTurns += group.countedTurns;
    inputTokens += group.inputTokens;
    outputTokens += group.outputTokens;
    cachedInputTokens += group.cachedInputTokens;
    cacheRecordedTurns += group.cacheRecordedTurns;
    reasoningTokens += group.reasoningTokens;
    otherTokens += group.otherTokens;

    const model =
      group.model === null ? "" : (pricing.modelAliases?.get(group.model) ?? group.model);
    const modelRate = pricing.priceOverrides?.get(model) ?? lookupRate(pricing.rates, model);
    const rateModel =
      model && modelRate === null && isUsageProvider(group.driver)
        ? pricing.rateModel?.(group.driver, model)
        : undefined;
    const hasRate =
      modelRate !== null ||
      (rateModel !== undefined && lookupRate(pricing.rates, rateModel) !== null);
    const price = priceUsage(
      pricing.rates,
      {
        model,
        ...(rateModel === undefined ? {} : { rateModel }),
        aggregate: true,
        speed: usageSpeed(group.options),
        reportedCostUsd: group.costCurrency === "USD" ? group.costAmount : null,
        totals: {
          uncachedInputTokens:
            group.inputTokens - group.cachedInputTokens - group.cacheCreationTokens,
          cachedInputTokens: group.cachedInputTokens,
          cacheCreationTokens: group.cacheCreationTokens,
          outputTokens: group.outputTokens,
          reasoningTokens: group.reasoningTokens,
        },
      },
      pricing.priceOverrides,
    );
    cacheSavingsUsd += price.cacheSavingsUsd;
    cacheSavingsTurns += hasRate ? group.cacheRecordedTurns : group.zeroCacheTurns;

    const currency = group.costCurrency ?? "USD";
    if (currency === "USD" && price.costSource === "unpriced") continue;
    if (costCurrency !== null && currency !== costCurrency) mixedCurrency = true;
    costCurrency = currency;
    pricedTurns += group.countedTurns;
    costAmount += currency === "USD" ? price.costUsd : group.costAmount!;
    costEstimated ||= currency === "USD" && price.costSource === "modelPriced";
  }
  return {
    turnCount,
    countedTurns,
    timedTurns,
    inputTokens: countedTurns === 0 ? null : inputTokens,
    outputTokens: countedTurns === 0 ? null : outputTokens,
    durationMs: timedTurns === 0 ? null : durationMs,
    cachedInputTokens,
    cacheRecordedTurns,
    reasoningTokens,
    otherTokens,
    costAmount: mixedCurrency || pricedTurns === 0 ? null : costAmount,
    costCurrency: mixedCurrency ? null : costCurrency,
    pricedTurns,
    costEstimated,
    cacheSavingsUsd: cacheSavingsTurns === 0 ? null : cacheSavingsUsd,
    cacheSavingsTurns,
  };
}
