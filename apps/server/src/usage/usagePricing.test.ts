import { describe, expect, it } from "@effect/vitest";

import { cursorRateModel } from "@egresscode/provider-cursor/server/accountUsage";
import type { UsageSpeed } from "@egresscode/provider-core/server/usage";
import {
  createOverrideRateTable,
  getRateResolutionDiagnostics,
  isUnlistedUsageRecord,
  lookupRate,
  lookupRateResolution,
  parseRateTable,
  priceUsage,
  RATE_RESOLUTION_CACHE_LIMIT,
  resolveUsageRate,
} from "./usagePricing.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

describe("usage pricing", () => {
  const totals = {
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheCreationTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
  };
  const record = (
    model: string,
    reportedCostUsd: number | null = null,
    speed: UsageSpeed = "standard",
  ) => ({
    model,
    totals,
    reportedCostUsd,
    speed,
  });

  it("uses custom token rates ahead of public and provider-reported costs", () => {
    const table = parseRateTable({ "example-model": rate(1) });
    const overrides = createOverrideRateTable({
      "example-model": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
        cacheReadCostPerMillionTokens: 0.5,
        cacheWriteCostPerMillionTokens: 3,
      },
    });

    for (const reportedCostUsd of [null, 99]) {
      expect(priceUsage(table, record("example-model", reportedCostUsd), overrides)).toMatchObject({
        costUsd: 13.5,
        costSource: "modelPriced",
        cacheSavingsUsd: 1.5,
      });
    }
  });

  it("prices Cursor cache savings at the base model rate", () => {
    const table = parseRateTable({
      "claude-fable-5-1": rate(10e-6, 1e-6),
      "xai/grok-4.7": rate(2e-6, 0.5e-6),
      "openrouter/x-ai/grok-4.7": rate(3e-6, 0.5e-6),
    });
    const cursorRecord = (model: string) => ({
      ...record(model, 0.25),
      rateModel: cursorRateModel(model),
    });

    expect(
      priceUsage(table, cursorRecord("claude-fable-5-1-thinking-high")).cacheSavingsUsd,
    ).toBeCloseTo(9);
    expect(
      priceUsage(table, cursorRecord("cursor-grok-4.7-high-fast")).cacheSavingsUsd,
    ).toBeCloseTo(1.5);
    expect(priceUsage(table, cursorRecord("default")).cacheSavingsUsd).toBe(0);
    expect(priceUsage(table, cursorRecord("grok-4.7-xhigh-fast"))).toMatchObject({
      costUsd: 0.25,
      costSource: "providerReported",
      cacheSavingsUsd: expect.closeTo(1.5),
    });
  });

  it("falls back to the display model when the rate model is unlisted", () => {
    const table = parseRateTable({ "example-model": rate(1e-6, 0.1e-6) });
    const unlisted = { ...record("example-model"), rateModel: "reseller/example-model" };

    expect(priceUsage(table, unlisted)).toEqual(priceUsage(table, record("example-model")));
    expect(priceUsage(table, unlisted).cacheSavingsUsd).toBeCloseTo(0.9);
  });

  it("prices unknown models offline and uses input prices for omitted cache rates", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
    });

    expect(priceUsage(table, record("example-model"), overrides)).toMatchObject({
      costUsd: 14,
      costSource: "modelPriced",
      cacheSavingsUsd: 0,
    });
  });

  it("preserves explicit zero rates and matches only the exact trimmed model ID", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      " vendor/example-model[1m] ": {
        inputCostPerMillionTokens: 0,
        outputCostPerMillionTokens: 0,
      },
    });
    expect(priceUsage(table, record(" vendor/example-model[1m] ", 99), overrides)).toMatchObject({
      costUsd: 0,
      costSource: "modelPriced",
      cacheSavingsUsd: 0,
    });
    for (const model of [
      "example-model[1m]",
      "vendor/example-model",
      "vendor/Example-model[1m]",
      "other/example-model[1m]",
    ]) {
      expect(priceUsage(table, record(model), overrides)).toMatchObject({
        costSource: "unpriced",
        cacheSavingsUsd: 0,
      });
      expect(priceUsage(table, record(model, 99), overrides)).toEqual({
        costUsd: 99,
        costSource: "providerReported",
        categoryCostUsd: {
          input: 24.75,
          cacheRead: 24.75,
          cacheWrite: 24.75,
          output: 24.75,
        },
        categoryCostSource: "tokenWeighted",
        speedPremiumUsd: 0,
        cacheSavingsUsd: 0,
      });
    }
  });

  it("prices fast-mode requests at the model's published fast multiple", () => {
    const table = parseRateTable({
      "claude-opus-5-5": { ...rate(4e-6, 2e-7), provider_specific_entry: { fast: 2, us: 1.1 } },
      "claude-fable-5-1": { ...rate(1e-5, 2.5e-7), provider_specific_entry: { us: 1.1 } },
    });
    const overrides = createOverrideRateTable({
      "claude-opus-5-5": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 20 },
    });
    const cost = (model: string, speed: UsageSpeed, custom?: typeof overrides) =>
      priceUsage(table, record(model, null, speed), custom).costUsd;

    expect(cost("claude-opus-5-5", "fast")).toBeCloseTo(2 * cost("claude-opus-5-5", "standard"));
    expect(priceUsage(table, record("claude-opus-5-5", null, "fast")).cacheSavingsUsd).toBeCloseTo(
      2 * priceUsage(table, record("claude-opus-5-5")).cacheSavingsUsd,
    );
    expect(cost("claude-fable-5-1", "fast")).toBe(cost("claude-fable-5-1", "standard"));
    expect(cost("claude-opus-5-5", "fast", overrides)).toBe(
      cost("claude-opus-5-5", "standard", overrides),
    );
  });

  it("splits cost by category and prices the speed premium", () => {
    const table = parseRateTable({
      "claude-opus-5-5": {
        ...rate(4e-6, 4e-7),
        cache_creation_input_token_cost: 5e-6,
        provider_specific_entry: { fast: 2 },
      },
    });
    const split = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
      input: expect.closeTo(input),
      cacheRead: expect.closeTo(cacheRead),
      cacheWrite: expect.closeTo(cacheWrite),
      output: expect.closeTo(output),
    });

    expect(priceUsage(table, record("claude-opus-5-5", null, "fast"))).toEqual({
      costUsd: expect.closeTo(58.8),
      costSource: "modelPriced",
      categoryCostUsd: split(8, 0.8, 10, 40),
      categoryCostSource: "rateWeighted",
      speedPremiumUsd: expect.closeTo(29.4),
      cacheSavingsUsd: expect.closeTo(7.2),
    });
    expect(priceUsage(table, record("claude-opus-5-5", 29.4, "fast"))).toEqual({
      costUsd: 29.4,
      costSource: "providerReported",
      categoryCostUsd: split(4, 0.4, 5, 20),
      categoryCostSource: "rateWeighted",
      speedPremiumUsd: expect.closeTo(14.7),
      cacheSavingsUsd: expect.closeTo(7.2),
    });
    expect(priceUsage(table, record("unknown-model", 29.4, "fast"))).toMatchObject({
      costUsd: 29.4,
      categoryCostUsd: {
        input: expect.closeTo(7.35),
        cacheRead: expect.closeTo(7.35),
        cacheWrite: expect.closeTo(7.35),
        output: expect.closeTo(7.35),
      },
      categoryCostSource: "tokenWeighted",
      speedPremiumUsd: 0,
      cacheSavingsUsd: 0,
    });
  });

  it("preserves unscaled list-rate cache savings and token-weights reported cost when list total is zero", () => {
    const table = parseRateTable({ "example-model": rate(2e-6, 0) });

    expect(
      priceUsage(table, {
        model: "example-model",
        reportedCostUsd: 5,
        speed: "standard",
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 1_000_000,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
      }),
    ).toEqual({
      costUsd: 5,
      costSource: "providerReported",
      categoryCostUsd: {
        input: 0,
        cacheRead: 5,
        cacheWrite: 0,
        output: 0,
      },
      categoryCostSource: "tokenWeighted",
      speedPremiumUsd: 0,
      cacheSavingsUsd: 2,
    });

    expect(
      priceUsage(table, {
        model: "unknown-model",
        reportedCostUsd: 5,
        speed: "standard",
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
      }),
    ).toEqual({
      costUsd: 5,
      costSource: "providerReported",
      categoryCostUsd: null,
      categoryCostSource: "unavailable",
      speedPremiumUsd: 0,
      cacheSavingsUsd: 0,
    });
  });

  it("prices Codex priority and ultrafast requests at their published tier rates", () => {
    const table = parseRateTable({
      "gpt-6-astra": {
        ...rate(1e-5, 1e-6),
        input_cost_per_token_priority: 2e-5,
        output_cost_per_token_priority: 1e-4,
        cache_read_input_token_cost_priority: 2e-6,
        input_cost_per_token_ultrafast: 6e-5,
        output_cost_per_token_ultrafast: 3e-4,
      },
      "gpt-6-sol": rate(2e-6, 2e-7),
    });
    const cost = (model: string, speed: UsageSpeed) =>
      priceUsage(table, record(model, null, speed)).costUsd;
    const standard = cost("gpt-6-astra", "standard");

    expect(cost("gpt-6-astra", "fast")).toBeCloseTo(2 * standard);
    expect(cost("gpt-6-astra", "ultrafast")).toBeCloseTo(6 * standard);
    expect(priceUsage(table, record("gpt-6-astra", null, "ultrafast")).cacheSavingsUsd).toBeCloseTo(
      6 * priceUsage(table, record("gpt-6-astra")).cacheSavingsUsd,
    );
    expect(cost("gpt-6-sol", "ultrafast")).toBe(cost("gpt-6-sol", "standard"));
  });

  it("prices a request above the model's long-context threshold at its above-tier rates", () => {
    const table = parseRateTable({
      "claude-haiku-5-5": {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 1e-7,
        cache_creation_input_token_cost: 1.25e-6,
        input_cost_per_token_above_100k_tokens: 2e-6,
        output_cost_per_token_above_100k_tokens: 7.5e-6,
        cache_read_input_token_cost_above_100k_tokens: 2e-7,
        cache_creation_input_token_cost_above_100k_tokens: 2.5e-6,
      },
      "gpt-6-sol": {
        ...rate(2e-6, 2e-7),
        input_cost_per_token_priority: 4e-6,
        output_cost_per_token_priority: 2e-5,
        cache_read_input_token_cost_priority: 4e-7,
        input_cost_per_token_above_272k_tokens_priority: 8e-6,
        output_cost_per_token_above_272k_tokens_priority: 3e-5,
        cache_read_input_token_cost_above_272k_tokens_priority: 8e-7,
      },
    });
    const longRequest = (
      model: string,
      speed: UsageSpeed,
      totals: { uncached: number; cacheRead: number; cacheWrite: number; output: number },
    ) => ({
      model,
      speed,
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: totals.uncached,
        cachedInputTokens: totals.cacheRead,
        cacheCreationTokens: totals.cacheWrite,
        outputTokens: totals.output,
        reasoningTokens: 0,
      },
    });

    // The Claude prompt is input + cache read + cache write: 120K, above the 100K tier.
    const claudeLong = priceUsage(
      table,
      longRequest("claude-haiku-5-5", "standard", {
        uncached: 10_000,
        cacheRead: 100_000,
        cacheWrite: 10_000,
        output: 1_000,
      }),
    );
    expect
      .soft(claudeLong.costUsd)
      .toBeCloseTo(10_000 * 2e-6 + 100_000 * 2e-7 + 10_000 * 2.5e-6 + 1_000 * 7.5e-6, 12);
    expect(claudeLong.cacheSavingsUsd).toBeCloseTo(100_000 * (2e-6 - 2e-7), 12);

    const gptLongFast = priceUsage(
      table,
      longRequest("gpt-6-sol", "fast", {
        uncached: 20_000,
        cacheRead: 280_000,
        cacheWrite: 0,
        output: 1_000,
      }),
    );
    expect(gptLongFast.costUsd).toBeCloseTo(20_000 * 8e-6 + 280_000 * 8e-7 + 1_000 * 3e-5, 12);
    expect(gptLongFast.cacheSavingsUsd).toBeCloseTo(280_000 * (8e-6 - 8e-7), 12);
  });

  it("bills the long-context tier only above its threshold, filling missing tier fields from base", () => {
    const table = parseRateTable({
      "gpt-6-sol": {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 2e-7,
        input_cost_per_token_priority: 4e-6,
        output_cost_per_token_priority: 2e-5,
        input_cost_per_token_above_272k_tokens: 4e-6,
      },
    });
    const cost = (prompt: number, speed: UsageSpeed = "standard") =>
      priceUsage(table, {
        model: "gpt-6-sol",
        speed,
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: prompt - 200_000,
          cachedInputTokens: 200_000,
          cacheCreationTokens: 0,
          outputTokens: 1_000,
          reasoningTokens: 0,
        },
      }).costUsd;

    expect(cost(272_000)).toBeCloseTo(72_000 * 2e-6 + 200_000 * 2e-7 + 1_000 * 1e-5, 12);
    // Output keeps the base rate; cache reads keep the base discount relative to input.
    expect(cost(272_001)).toBeCloseTo(72_001 * 4e-6 + 200_000 * 4e-7 + 1_000 * 1e-5, 12);
    // Without a priority long-context rate, priority requests keep the priority rate.
    expect(cost(272_001, "fast")).toBeCloseTo(72_001 * 4e-6 + 200_000 * 4e-7 + 1_000 * 2e-5, 12);
  });

  it("keeps the canonical Fable rate separate from DeepInfra in either order", () => {
    const canonical = ["claude-fable-5", rate(1e-5, 1e-6)] as const;
    const deepInfra = ["deepinfra/anthropic/claude-fable-5", rate(1e-5)] as const;

    for (const entries of [
      [canonical, deepInfra],
      [deepInfra, canonical],
    ]) {
      const table = parseRateTable(Object.fromEntries(entries));

      expect(lookupRate(table, "claude-fable-5")?.cacheReadCostPerToken).toBe(1e-6);
      expect(lookupRate(table, "deepinfra/anthropic/claude-fable-5")?.cacheReadCostPerToken).toBe(
        1e-5,
      );
      expect(lookupRate(table, "other/claude-fable-5")).toBeNull();
    }
  });

  it("prices a bracketed context-tier variant at the base model's rate and keeps mismatched prefixes unpriced", () => {
    const table = parseRateTable({ "claude-fable-5-1": rate(1e-5, 2.5e-7) });

    expect(lookupRate(table, "claude-fable-5-1[1m]")).toEqual(
      lookupRate(table, "claude-fable-5-1"),
    );
    expect(lookupRate(table, "anthropic/Claude-Fable-5-1[1m]")).toEqual(
      lookupRate(table, "claude-fable-5-1"),
    );
    expect(lookupRate(table, "reseller/Claude-Fable-5-1[1m]")).toBeNull();
    expect(lookupRate(table, "openai/Claude-Fable-5-1[1m]")).toBeNull();
  });

  it("supports safe provider prefix aliases and bare/first-party fallbacks without leaking resellers", () => {
    const parsed = parseRateTable({
      "claude-sonnet-4-5": rate(3e-6, 3e-7),
      "opencode_go/glm-5.3": rate(1e-6, 1e-7),
      "xai/grok-4": rate(2e-6, 2e-7),
      "gemini/gemini-2.5-pro": rate(1.25e-6, 1.25e-7),
      "deepinfra/anthropic/claude-sonnet-4-5": rate(4e-6, 4e-6),
    });

    expect(lookupRate(parsed, "anthropic/claude-sonnet-4-5")).toEqual(
      lookupRate(parsed, "claude-sonnet-4-5"),
    );
    expect(lookupRate(parsed, "deepinfra/anthropic/claude-sonnet-4-5")?.inputCostPerToken).toBe(
      4e-6,
    );
    expect(lookupRate(parsed, "openrouter/anthropic/claude-sonnet-4-5")).toBeNull();
    expect(lookupRate(parsed, "opencode-go/glm-5.3")).toEqual(
      lookupRate(parsed, "opencode_go/glm-5.3"),
    );
    expect(lookupRate(parsed, "x-ai/grok-4")).toEqual(lookupRate(parsed, "xai/grok-4"));
    expect(lookupRate(parsed, "google/gemini-2.5-pro")).toEqual(
      lookupRate(parsed, "gemini/gemini-2.5-pro"),
    );
    expect(lookupRate(parsed, "grok-bot-default")).toBeNull();
    expect(lookupRate(parsed, "devin-default")).toBeNull();

    const prefixedOnly = new Map([["openai/gpt-5.4", lookupRate(parsed, "claude-sonnet-4-5")!]]);
    expect(lookupRate(prefixedOnly, "gpt-5.4")).toEqual(prefixedOnly.get("openai/gpt-5.4"));
  });

  it("aligns resolveUsageRate and isUnlistedUsageRecord across rateModel and model fallbacks", () => {
    const table = parseRateTable({ "claude-sonnet-4-5": rate(3e-6, 3e-7) });

    expect(
      resolveUsageRate(table, {
        model: "claude-sonnet-4-5",
        rateModel: "reseller/claude-sonnet-4-5",
      }),
    ).toEqual(lookupRate(table, "claude-sonnet-4-5"));
    expect(
      isUnlistedUsageRecord(table, {
        model: "claude-sonnet-4-5",
        rateModel: "reseller/claude-sonnet-4-5",
      }),
    ).toBe(false);
    expect(isUnlistedUsageRecord(table, { model: "claude-sonnet-4-5" })).toBe(false);
    expect(isUnlistedUsageRecord(table, { model: "swe-2-high" })).toBe(true);
    expect(isUnlistedUsageRecord(table, { model: "swe-2-high", rateModel: "swe-2" })).toBe(true);
    expect(isUnlistedUsageRecord(table, { model: "<synthetic>" })).toBe(false);
  });

  it("restricts qualified bare fallbacks by alias provenance and blocks reseller leaks on lookup and record paths", () => {
    const resellerOnly = parseRateTable({
      "openrouter/anthropic/claude-sonnet-4-5": rate(1e-5, 1e-6),
    });

    expect(
      lookupRate(resellerOnly, "openrouter/anthropic/claude-sonnet-4-5")?.inputCostPerToken,
    ).toBe(1e-5);
    expect(lookupRate(resellerOnly, "claude-sonnet-4-5")?.inputCostPerToken).toBe(1e-5);
    expect(lookupRate(resellerOnly, "anthropic/claude-sonnet-4-5")).toBeNull();
    expect(lookupRate(resellerOnly, "anthropic/claude-sonnet-4-5[1m]")).toBeNull();
    expect(lookupRate(resellerOnly, "anthropic.claude-sonnet-4-5")).toBeNull();

    expect(resolveUsageRate(resellerOnly, { model: "anthropic/claude-sonnet-4-5" })).toBeNull();
    expect(isUnlistedUsageRecord(resellerOnly, { model: "anthropic/claude-sonnet-4-5" })).toBe(
      true,
    );
    expect(priceUsage(resellerOnly, record("anthropic/claude-sonnet-4-5"))).toMatchObject({
      costUsd: 0,
      costSource: "unpriced",
    });

    expect(
      resolveUsageRate(resellerOnly, {
        model: "claude-sonnet-4-5",
        rateModel: "anthropic/claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      isUnlistedUsageRecord(resellerOnly, {
        model: "claude-sonnet-4-5",
        rateModel: "anthropic/claude-sonnet-4-5",
      }),
    ).toBe(true);
    expect(
      priceUsage(resellerOnly, {
        ...record("claude-sonnet-4-5"),
        rateModel: "anthropic/claude-sonnet-4-5",
      }),
    ).toMatchObject({
      costUsd: 0,
      costSource: "unpriced",
    });
    expect(
      resolveUsageRate(resellerOnly, {
        model: "claude-sonnet-4-5",
        rateModel: "reseller/claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(resellerOnly, {
        model: "anthropic/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      isUnlistedUsageRecord(resellerOnly, {
        model: "anthropic/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      }),
    ).toBe(true);
    expect(
      priceUsage(resellerOnly, {
        ...record("anthropic/claude-sonnet-4-5"),
        rateModel: "claude-sonnet-4-5",
      }),
    ).toMatchObject({
      costUsd: 0,
      costSource: "unpriced",
    });
    expect(
      resolveUsageRate(resellerOnly, {
        model: "reseller/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(resellerOnly, {
        model: "openrouter/anthropic/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(1e-5);
    expect(resolveUsageRate(resellerOnly, { model: "claude-sonnet-4-5" })?.inputCostPerToken).toBe(
      1e-5,
    );
    expect(
      resolveUsageRate(resellerOnly, {
        model: "anthropic/claude-sonnet-4-5",
        rateModel: "openrouter/anthropic/claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(1e-5);

    const overrides = createOverrideRateTable({
      "anthropic/claude-sonnet-4-5": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
      },
    });
    expect(
      priceUsage(resellerOnly, record("anthropic/claude-sonnet-4-5"), overrides),
    ).toMatchObject({
      costUsd: 14,
      costSource: "modelPriced",
    });

    const mismatchedMaker = parseRateTable({
      "openai/claude-sonnet-4-5": rate(9e-6, 9e-7),
    });
    expect(lookupRate(mismatchedMaker, "anthropic/claude-sonnet-4-5")).toBeNull();
    expect(
      resolveUsageRate(mismatchedMaker, {
        model: "claude-sonnet-4-5",
        rateModel: "anthropic/claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(mismatchedMaker, {
        model: "anthropic/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      }),
    ).toBeNull();

    const firstPartyOnly = parseRateTable({
      "anthropic/claude-sonnet-4-5": rate(3e-6, 3e-7),
    });
    expect(lookupRate(firstPartyOnly, "anthropic/claude-sonnet-4-5")?.inputCostPerToken).toBe(3e-6);
    expect(
      resolveUsageRate(firstPartyOnly, {
        model: "claude-sonnet-4-5",
        rateModel: "anthropic/claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(3e-6);
    expect(
      resolveUsageRate(firstPartyOnly, {
        model: "anthropic/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(3e-6);
    expect(
      resolveUsageRate(firstPartyOnly, {
        model: "claude-sonnet-4-5",
        rateModel: "reseller/claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(3e-6);
    expect(
      resolveUsageRate(firstPartyOnly, {
        model: "reseller/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(3e-6);
    expect(lookupRate(firstPartyOnly, "openrouter/anthropic/claude-sonnet-4-5")).toBeNull();
    expect(
      resolveUsageRate(firstPartyOnly, {
        model: "claude-sonnet-4-5",
        rateModel: "openai/claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(firstPartyOnly, {
        model: "openai/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      }),
    ).toBeNull();

    const explicitBare = parseRateTable({
      "claude-sonnet-4-5": rate(4e-6, 4e-7),
    });
    expect(
      resolveUsageRate(explicitBare, {
        model: "anthropic/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(4e-6);
    expect(
      resolveUsageRate(explicitBare, {
        model: "reseller/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      })?.inputCostPerToken,
    ).toBe(4e-6);
    expect(
      resolveUsageRate(explicitBare, {
        model: "openai/claude-sonnet-4-5",
        rateModel: "claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(explicitBare, {
        model: "claude-sonnet-4-5",
        rateModel: "openai/claude-sonnet-4-5",
      }),
    ).toBeNull();

    const explicitUnknownMaker = parseRateTable({
      "actual-model": rate(1, 0.25),
    });
    expect(
      resolveUsageRate(explicitUnknownMaker, {
        model: "anthropic/actual-model",
        rateModel: "actual-model",
      })?.inputCostPerToken,
    ).toBe(1);
    expect(
      resolveUsageRate(explicitUnknownMaker, {
        model: "actual-model",
        rateModel: "anthropic/actual-model",
      })?.inputCostPerToken,
    ).toBe(1);
    expect(
      resolveUsageRate(explicitUnknownMaker, {
        model: "openai/actual-model",
        rateModel: "actual-model",
      })?.inputCostPerToken,
    ).toBe(1);

    const resellerUnknownMaker = parseRateTable({
      "openrouter/anthropic/actual-model": rate(1e-5, 1e-6),
    });
    expect(
      resolveUsageRate(resellerUnknownMaker, {
        model: "anthropic/actual-model",
        rateModel: "actual-model",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(resellerUnknownMaker, {
        model: "actual-model",
        rateModel: "anthropic/actual-model",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(resellerUnknownMaker, {
        model: "reseller/actual-model",
        rateModel: "actual-model",
      }),
    ).toBeNull();

    const firstPartyUnknownMaker = parseRateTable({
      "openai/actual-model": rate(9e-6, 9e-7),
    });
    expect(
      resolveUsageRate(firstPartyUnknownMaker, {
        model: "anthropic/actual-model",
        rateModel: "actual-model",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(firstPartyUnknownMaker, {
        model: "actual-model",
        rateModel: "anthropic/actual-model",
      }),
    ).toBeNull();

    const bedrockOnly = parseRateTable({
      "anthropic.claude-mythos-5-2": rate(8e-6, 2e-7),
    });
    expect(lookupRate(bedrockOnly, "claude-mythos-5-2")?.inputCostPerToken).toBe(8e-6);
    expect(lookupRate(bedrockOnly, "anthropic/claude-mythos-5-2")).toBeNull();
    expect(
      resolveUsageRate(bedrockOnly, {
        model: "claude-mythos-5-2",
        rateModel: "anthropic/claude-mythos-5-2",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(bedrockOnly, {
        model: "anthropic/claude-mythos-5-2",
        rateModel: "claude-mythos-5-2",
      }),
    ).toBeNull();
    expect(
      resolveUsageRate(bedrockOnly, {
        model: "anthropic.claude-mythos-5-2",
        rateModel: "claude-mythos-5-2",
      })?.inputCostPerToken,
    ).toBe(8e-6);
  });

  it("conserves token-weighted provider-reported costs across billable channels", () => {
    const table = parseRateTable({});
    const priced = priceUsage(table, {
      model: "swe-2-high",
      reportedCostUsd: 1.5,
      speed: "standard",
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 300,
        cacheCreationTokens: 100,
        outputTokens: 500,
        reasoningTokens: 250,
      },
    });
    expect(priced.costSource).toBe("providerReported");
    expect(priced.categoryCostUsd).toEqual({
      input: expect.closeTo(0.15, 12),
      cacheRead: expect.closeTo(0.45, 12),
      cacheWrite: expect.closeTo(0.15, 12),
      output: expect.closeTo(0.75, 12),
    });
    const sum =
      priced.categoryCostUsd!.input +
      priced.categoryCostUsd!.cacheRead +
      priced.categoryCostUsd!.cacheWrite +
      priced.categoryCostUsd!.output;
    expect(sum).toBeCloseTo(1.5, 12);
  });

  it("adds a bare alias when every qualified entry has the same rate", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("keeps a bare alias when a reseller entry omits the fast tier", () => {
    const table = parseRateTable({
      "provider-a/example-model": {
        ...rate(1),
        input_cost_per_token_priority: 2,
        output_cost_per_token_priority: 10,
        input_cost_per_token_above_272k_tokens: 2,
        input_cost_per_token_above_272k_tokens_priority: 4,
        output_cost_per_token_above_272k_tokens_priority: 20,
      },
      "provider-b/example-model": { ...rate(1), input_cost_per_token_above_272k_tokens: 2 },
      "provider-c/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("leaves an ambiguous bare name unpriced", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(3),
    });

    expect(lookupRate(table, "provider-a/example-model")?.inputCostPerToken).toBe(1);
    expect(lookupRate(table, "provider-b/example-model")?.inputCostPerToken).toBe(3);
    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("prices a bare name at the model maker's rate when a reseller marks it up", () => {
    const reseller = { "kyma/gemini-4-argon": rate(5.4e-6) };
    const makers = {
      "gemini/gemini-4-argon": rate(2e-6, 1e-7),
      "vertex_ai/gemini-4-argon": rate(2e-6, 1e-7),
    };

    for (const document of [
      { ...reseller, ...makers },
      { ...makers, ...reseller },
    ]) {
      const table = parseRateTable(document);
      expect(lookupRate(table, "gemini-4-argon")).toEqual(
        lookupRate(table, "gemini/gemini-4-argon"),
      );
    }
  });

  it("prices a bare name listed only under Bedrock IDs at the base anthropic rate", () => {
    const bedrock = (input: number, output: number, cacheRead: number, cacheCreation: number) => ({
      input_cost_per_token: input,
      output_cost_per_token: output,
      cache_read_input_token_cost: cacheRead,
      cache_creation_input_token_cost: cacheCreation,
    });
    const base = bedrock(8e-6, 4e-5, 2e-7, 1e-5);
    const regional = bedrock(8.8e-6, 4.4e-5, 2.2e-7, 1.1e-5);
    const govCloud = bedrock(9.6e-6, 4.8e-5, 2.4e-7, 1.2e-5);
    const rows = [
      ["anthropic.claude-mythos-5-2", base],
      ["global.anthropic.claude-mythos-5-2", base],
      ["us.anthropic.claude-mythos-5-2", regional],
      ["eu.anthropic.claude-mythos-5-2", regional],
      ["us-gov.anthropic.claude-mythos-5-2", govCloud],
      ["bedrock/us-gov-east-1/anthropic.claude-mythos-5-2", govCloud],
      ["bedrock/us-gov-west-1/anthropic.claude-mythos-5-2", govCloud],
    ] as const;

    for (const entries of [rows, rows.toReversed()]) {
      const table = parseRateTable(Object.fromEntries(entries));
      expect(lookupRate(table, "claude-mythos-5-2")).toMatchObject({
        inputCostPerToken: 8e-6,
        outputCostPerToken: 4e-5,
        cacheReadCostPerToken: 2e-7,
        cacheCreationCostPerToken: 1e-5,
      });
    }
  });

  it("leaves a bare name unpriced when model makers' own entries disagree", () => {
    const table = parseRateTable({
      "openai/example-model": rate(1),
      "xai/example-model": rate(3),
      "kyma/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("preserves explicit local category estimates as modelPriced while allowing user price overrides", () => {
    const emptyTable = parseRateTable({});
    const openAiRecord = {
      model: "gpt-6.3-astra",
      totals: {
        uncachedInputTokens: 1_000,
        cachedInputTokens: 4_000,
        cacheCreationTokens: 7_000,
        outputTokens: 250,
        reasoningTokens: 180,
      },
      reportedCostUsd: null,
      estimatedCategoryCostUsd: {
        input: 0.008,
        cacheRead: 0.0016,
        cacheWrite: 0.11,
        output: 0.01,
      },
      estimatedCacheSavingsUsd: 0.0304,
      speed: "standard" as const,
    };

    const localPriced = priceUsage(emptyTable, openAiRecord);
    expect(localPriced.costSource).toBe("modelPriced");
    expect(localPriced.costUsd).toBeCloseTo(0.1296, 6);
    expect(localPriced.categoryCostUsd).toEqual(openAiRecord.estimatedCategoryCostUsd);
    expect(localPriced.cacheSavingsUsd).toBeCloseTo(0.0304, 6);

    const overrides = createOverrideRateTable({
      "gpt-6.3-astra": {
        inputCostPerMillionTokens: 10,
        outputCostPerMillionTokens: 50,
        cacheReadCostPerMillionTokens: 1,
        cacheWriteCostPerMillionTokens: 20,
      },
    });
    const overridden = priceUsage(emptyTable, openAiRecord, overrides);
    expect(overridden.costSource).toBe("modelPriced");
    expect(overridden.categoryCostSource).toBe("rateWeighted");
    // 1000*10e-6 + 4000*1e-6 + 7000*20e-6 + 250*50e-6 = 0.01 + 0.004 + 0.14 + 0.0125 = 0.1665
    expect(overridden.costUsd).toBeCloseTo(0.1665, 6);
  });

  it("resolves conservative verified provider prefix aliases without guessing tiers or matching resellers", () => {
    const table = parseRateTable({
      "gemini/gemini-2.5-pro": rate(1.25e-6, 1.25e-7),
      "vertex_ai/gemini-2.5-pro": rate(1.5e-6, 1.5e-7),
      "bedrock/anthropic.claude-sonnet-4-5": rate(3.3e-6, 3.3e-7),
      "azure/gpt-5": rate(2e-6, 2e-7),
      "azure_ai/gpt-5": rate(2.2e-6, 2.2e-7),
      "fireworks_ai/accounts/fireworks/models/deepseek-v3": rate(9e-7, 9e-8),
      "together_ai/deepseek-ai/deepseek-r1": rate(3e-6, 3e-7),
    });

    expect(lookupRateResolution(table, "google-gemini/gemini-2.5-pro[1m]")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "gemini/gemini-2.5-pro",
      aliasedPrefix: "gemini",
      rate: { inputCostPerToken: 1.25e-6 },
    });
    expect(lookupRateResolution(table, "google-vertex/gemini-2.5-pro")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "vertex_ai/gemini-2.5-pro",
      aliasedPrefix: "vertex_ai",
      rate: { inputCostPerToken: 1.5e-6 },
    });
    expect(lookupRateResolution(table, "vertex/gemini-2.5-pro")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "vertex_ai/gemini-2.5-pro",
      aliasedPrefix: "vertex_ai",
      rate: { inputCostPerToken: 1.5e-6 },
    });
    expect(lookupRateResolution(table, "amazon-bedrock/anthropic.claude-sonnet-4-5")).toMatchObject(
      {
        match: "prefixAlias",
        matchedKey: "bedrock/anthropic.claude-sonnet-4-5",
        aliasedPrefix: "bedrock",
        rate: { inputCostPerToken: 3.3e-6 },
      },
    );
    expect(lookupRateResolution(table, "aws-bedrock/anthropic.claude-sonnet-4-5")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "bedrock/anthropic.claude-sonnet-4-5",
      aliasedPrefix: "bedrock",
      rate: { inputCostPerToken: 3.3e-6 },
    });
    expect(lookupRateResolution(table, "azure-openai/gpt-5")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "azure/gpt-5",
      aliasedPrefix: "azure",
      rate: { inputCostPerToken: 2e-6 },
    });
    expect(lookupRateResolution(table, "azure-ai/gpt-5")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "azure_ai/gpt-5",
      aliasedPrefix: "azure_ai",
      rate: { inputCostPerToken: 2.2e-6 },
    });
    expect(
      lookupRateResolution(table, "fireworks-ai/accounts/fireworks/models/deepseek-v3"),
    ).toMatchObject({
      match: "prefixAlias",
      matchedKey: "fireworks_ai/accounts/fireworks/models/deepseek-v3",
      aliasedPrefix: "fireworks_ai",
      rate: { inputCostPerToken: 9e-7 },
    });
    expect(lookupRateResolution(table, "togetherai/deepseek-ai/deepseek-r1")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "together_ai/deepseek-ai/deepseek-r1",
      aliasedPrefix: "together_ai",
      rate: { inputCostPerToken: 3e-6 },
    });
    expect(lookupRateResolution(table, "together-ai/deepseek-ai/deepseek-r1")).toMatchObject({
      match: "prefixAlias",
      matchedKey: "together_ai/deepseek-ai/deepseek-r1",
      aliasedPrefix: "together_ai",
      rate: { inputCostPerToken: 3e-6 },
    });

    // Regional Bedrock tiers, mismatched provider families, and arbitrary resellers must not guess.
    expect(lookupRate(table, "amazon-bedrock/us.anthropic.claude-sonnet-4-5")).toBeNull();
    expect(lookupRate(table, "google-vertex/claude-sonnet-4-5")).toBeNull();
    expect(lookupRate(table, "openrouter/gemini/gemini-2.5-pro")).toBeNull();
    expect(lookupRate(table, "custom-reseller/gpt-5")).toBeNull();

    const geminiOnly = parseRateTable({ "gemini/gemini-2.5-pro": rate(1.25e-6, 1.25e-7) });
    expect(lookupRate(geminiOnly, "google-vertex/gemini-2.5-pro")).toBeNull();
    expect(lookupRate(geminiOnly, "vertex/gemini-2.5-pro")).toBeNull();
  });

  it("tracks bounded clean diagnostics on cached rate resolution without leaking secrets or unbounded state", () => {
    const table = parseRateTable({
      "claude-sonnet-4-5": rate(3e-6, 3e-7),
      "gemini/gemini-2.5-pro": rate(1.25e-6, 1.25e-7),
    });

    expect(getRateResolutionDiagnostics(table)).toMatchObject({
      cacheSize: 0,
      maxCacheSize: RATE_RESOLUTION_CACHE_LIMIT,
      cacheHits: 0,
      cacheMisses: 0,
      cacheEvictions: 0,
      recentFallbacks: [],
      recentUnmatched: [],
    });

    expect(lookupRateResolution(table, "claude-sonnet-4-5").match).toBe("exact");
    expect(lookupRateResolution(table, "  CLAUDE-SONNET-4-5 ").match).toBe("exact");
    expect(lookupRateResolution(table, "google/gemini-2.5-pro").match).toBe("prefixAlias");
    expect(lookupRateResolution(table, "anthropic/claude-sonnet-4-5").match).toBe("firstPartyBare");
    expect(lookupRateResolution(table, "<synthetic>").match).toBe("unpriceable");
    expect(
      lookupRateResolution(table, "dirty\n\tmodel sk-secret1234567890abcdef token=abc123").match,
    ).toBe("unmatched");
    expect(lookupRateResolution(table, `oversized-${"x".repeat(300)}`).match).toBe("unmatched");

    const beforeSaturation = getRateResolutionDiagnostics(table);
    expect(beforeSaturation.cacheHits).toBe(1);
    expect(beforeSaturation.cacheMisses).toBe(6);
    expect(beforeSaturation.countsByMatch).toEqual({
      exact: 1,
      prefixAlias: 1,
      firstPartyBare: 1,
      bedrockBase: 0,
      firstPartyPrefix: 0,
      unpriceable: 1,
      unmatched: 2,
    });
    expect(beforeSaturation.recentFallbacks).toEqual([
      {
        model: "google/gemini-2.5-pro",
        match: "prefixAlias",
        matchedKey: "gemini/gemini-2.5-pro",
        aliasedPrefix: "gemini",
      },
      {
        model: "anthropic/claude-sonnet-4-5",
        match: "firstPartyBare",
        matchedKey: "claude-sonnet-4-5",
        aliasedPrefix: null,
      },
    ]);
    const sanitizedDirty = beforeSaturation.recentUnmatched[0] ?? "";
    expect(sanitizedDirty).not.toContain("\n");
    expect(sanitizedDirty).not.toContain("sk-secret1234567890abcdef");
    expect(sanitizedDirty).not.toContain("abc123");
    expect(sanitizedDirty).toContain("[redacted]");
    const sanitizedOversized = beforeSaturation.recentUnmatched[1] ?? "";
    expect(sanitizedOversized.length).toBeLessThanOrEqual(120);

    for (let index = 0; index < RATE_RESOLUTION_CACHE_LIMIT + 40; index += 1) {
      lookupRate(table, `unlisted-model-${index}`);
    }
    const afterSaturation = getRateResolutionDiagnostics(table);
    expect(afterSaturation.cacheSize).toBeLessThanOrEqual(RATE_RESOLUTION_CACHE_LIMIT);
    expect(afterSaturation.cacheEvictions).toBeGreaterThanOrEqual(40);
    expect(afterSaturation.recentUnmatched.length).toBeLessThanOrEqual(32);
  });

  it("sanitizes and caps fallback matchedKey in diagnostics and dedupe keys without altering resolution", () => {
    const sharedTail = "x".repeat(260);
    const oversizedKeyA = `gemini/gemini-2.5-${sharedTail}-a`;
    const oversizedKeyB = `gemini/gemini-2.5-${sharedTail}-b`;
    const dirtyKey = `gemini/gemini-2.5-\n\tkey sk-secret1234567890abcdef token=abc123 ${"y".repeat(120)}`;
    const table = parseRateTable({
      [oversizedKeyA]: rate(1.25e-6, 1.25e-7),
      [oversizedKeyB]: rate(2.5e-6, 2.5e-7),
      [dirtyKey]: rate(3.75e-6, 3.75e-7),
    });

    const resolutionA = lookupRateResolution(table, `google/gemini-2.5-${sharedTail}-a`);
    const resolutionB = lookupRateResolution(table, `google/gemini-2.5-${sharedTail}-b`);
    const resolutionDirty = lookupRateResolution(
      table,
      `google/gemini-2.5-\n\tkey sk-secret1234567890abcdef token=abc123 ${"y".repeat(120)}`,
    );

    expect(resolutionA).toMatchObject({
      match: "prefixAlias",
      matchedKey: oversizedKeyA,
      aliasedPrefix: "gemini",
      rate: { inputCostPerToken: 1.25e-6 },
    });
    expect(resolutionB).toMatchObject({
      match: "prefixAlias",
      matchedKey: oversizedKeyB,
      aliasedPrefix: "gemini",
      rate: { inputCostPerToken: 2.5e-6 },
    });
    expect(resolutionDirty).toMatchObject({
      match: "prefixAlias",
      matchedKey: dirtyKey,
      aliasedPrefix: "gemini",
      rate: { inputCostPerToken: 3.75e-6 },
    });

    const diagnostics = getRateResolutionDiagnostics(table);
    expect(diagnostics.countsByMatch.prefixAlias).toBe(3);
    expect(diagnostics.recentFallbacks).toHaveLength(2);

    const [oversizedSample, dirtySample] = diagnostics.recentFallbacks;
    expect(oversizedSample).toBeDefined();
    expect(oversizedSample!.match).toBe("prefixAlias");
    expect(oversizedSample!.matchedKey.length).toBeLessThanOrEqual(120);
    expect(oversizedSample!.matchedKey.endsWith("...")).toBe(true);
    expect(oversizedSample!.model.length).toBeLessThanOrEqual(120);

    expect(dirtySample).toBeDefined();
    expect(dirtySample!.matchedKey.length).toBeLessThanOrEqual(120);
    expect(dirtySample!.matchedKey.endsWith("...")).toBe(true);
    expect(dirtySample!.matchedKey).not.toContain("\n");
    expect(dirtySample!.matchedKey).not.toContain("\t");
    expect(dirtySample!.matchedKey).not.toContain("sk-secret1234567890abcdef");
    expect(dirtySample!.matchedKey).not.toContain("abc123");
    expect(dirtySample!.matchedKey).toContain("[redacted]");
  });

  it("reports explicit categoryCostSource across rate-weighted, token-weighted, and unavailable paths while preserving reported zeros and overrides", () => {
    const table = parseRateTable({ "claude-sonnet-4-5": rate(3e-6, 3e-7) });
    const overrides = createOverrideRateTable({
      "claude-sonnet-4-5": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
      },
    });
    const zeroTotals = {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };

    const ratePriced = priceUsage(table, record("claude-sonnet-4-5", null));
    expect(ratePriced.costSource).toBe("modelPriced");
    expect(ratePriced.categoryCostSource).toBe("rateWeighted");

    const rawZeroWithRate = priceUsage(table, record("claude-sonnet-4-5", 0));
    expect(rawZeroWithRate.costUsd).toBe(0);
    expect(rawZeroWithRate.costSource).toBe("providerReported");
    expect(rawZeroWithRate.categoryCostSource).toBe("rateWeighted");

    const overrideBeatsZero = priceUsage(table, record("claude-sonnet-4-5", 0), overrides);
    expect(overrideBeatsZero.costUsd).toBe(14);
    expect(overrideBeatsZero.costSource).toBe("modelPriced");
    expect(overrideBeatsZero.categoryCostSource).toBe("rateWeighted");

    const rawZeroUnlisted = priceUsage(table, record("unlisted-model", 0));
    expect(rawZeroUnlisted.costUsd).toBe(0);
    expect(rawZeroUnlisted.costSource).toBe("providerReported");
    expect(rawZeroUnlisted.categoryCostSource).toBe("tokenWeighted");
    expect(rawZeroUnlisted.categoryCostUsd).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    const zeroTokensReported = priceUsage(table, {
      model: "unlisted-model",
      totals: zeroTotals,
      reportedCostUsd: 0,
      speed: "standard",
    });
    expect(zeroTokensReported.costUsd).toBe(0);
    expect(zeroTokensReported.costSource).toBe("providerReported");
    expect(zeroTokensReported.categoryCostUsd).toBeNull();
    expect(zeroTokensReported.categoryCostSource).toBe("unavailable");

    const unpriced = priceUsage(table, record("unlisted-model", null));
    expect(unpriced.costUsd).toBe(0);
    expect(unpriced.costSource).toBe("unpriced");
    expect(unpriced.categoryCostUsd).toBeNull();
    expect(unpriced.categoryCostSource).toBe("unavailable");
  });
});
