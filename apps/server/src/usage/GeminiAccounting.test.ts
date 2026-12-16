import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerSettings as ServerSettingsContract,
} from "@egresscode/contracts";
import { OpenAIAccounting, getOpenAIModelProfile } from "@egresscode/provider-openai/server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OpenAIAccountingServer from "./OpenAIAccounting.ts";
import {
  calculateGeminiReservationUpperBound,
  calculateGeminiUsageCost,
  formatGeminiBudgetPolicyFingerprint,
  GEMINI_EXPRESS_MODEL_PROFILES,
  GEMINI_MODEL_PROFILES,
  GeminiAccounting,
  getGeminiModelProfile,
  layerWithOptions,
  makeGeminiRequestId,
  normalizeGeminiUsageMetadata,
  normalizeGeminiUsageTokens,
  resolveGeminiUtcMonthlyBillingPeriod,
  snapshotGeminiModelRates,
  toGeminiServerProviderUsageLimits,
  type GeminiSpendSnapshot,
} from "./GeminiAccounting.ts";

const INSTANCE_A = ProviderInstanceId.make("gemini");
const INSTANCE_B = ProviderInstanceId.make("gemini_team_b");
const OPENAI_INSTANCE = ProviderInstanceId.make("openai");

const flashLite = getGeminiModelProfile("gemini-3.1-flash-lite")!;
const flashLiteRates = snapshotGeminiModelRates(flashLite);
const flash35 = getGeminiModelProfile("gemini-3.5-flash")!;
const flash35Rates = snapshotGeminiModelRates(flash35);

function makeAccountingLayer(
  settingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0],
  bootId?: string,
) {
  const base = Layer.mergeAll(Sqlite.layerMemory, ServerSettings.layerTest(settingsOverrides));
  return layerWithOptions(bootId ? { bootId } : undefined).pipe(Layer.provideMerge(base));
}

function makeReactiveSettingsLayer(
  overrides: {
    readonly openaiApiBudget?: Partial<ServerSettingsContract["openaiApiBudget"]> | undefined;
    readonly geminiApiBudget?: Partial<ServerSettingsContract["geminiApiBudget"]> | undefined;
  } = {},
) {
  return Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const initial: ServerSettingsContract = {
        ...DEFAULT_SERVER_SETTINGS,
        openaiApiBudget: {
          ...DEFAULT_SERVER_SETTINGS.openaiApiBudget,
          ...overrides.openaiApiBudget,
        },
        geminiApiBudget: {
          ...DEFAULT_SERVER_SETTINGS.geminiApiBudget,
          ...overrides.geminiApiBudget,
        },
      };
      const ref = yield* Ref.make(initial);
      const sem = yield* Semaphore.make(1);
      const pubsub = yield* PubSub.unbounded<ServerSettingsContract>();

      return {
        managedPolicy: undefined,
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(ref),
        updateSettings: (patch) =>
          sem.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(ref);
              const next: ServerSettingsContract = {
                ...current,
                ...(patch.openaiApiBudget
                  ? {
                      openaiApiBudget: {
                        ...current.openaiApiBudget,
                        ...patch.openaiApiBudget,
                      },
                    }
                  : {}),
                ...(patch.geminiApiBudget
                  ? {
                      geminiApiBudget: {
                        ...current.geminiApiBudget,
                        ...patch.geminiApiBudget,
                      },
                    }
                  : {}),
              };
              yield* Ref.set(ref, next);
              yield* PubSub.publish(pubsub, next);
              return next;
            }),
          ),
        updateProviderInstance: () => Ref.get(ref),
        withSettingsSnapshot: (use) => sem.withPermits(1)(Ref.get(ref).pipe(Effect.flatMap(use))),
        streamChanges: Stream.fromPubSub(pubsub),
        subscribeChanges: PubSub.subscribe(pubsub).pipe(
          Effect.map((sub) => Stream.fromSubscription(sub)),
        ),
      } satisfies ServerSettings.ServerSettingsService["Service"];
    }),
  );
}

describe("GeminiAccounting pricing, catalog, and billing periods", () => {
  it("exposes verified global Vertex standard rates for Gemini 3.1 Flash-Lite and 3.5 Flash", () => {
    assert.deepStrictEqual(
      GEMINI_MODEL_PROFILES.map((profile) => profile.id),
      ["gemini-3.1-flash-lite", "gemini-3.5-flash"],
    );
    assert.strictEqual(flashLiteRates.inputMicroUsdPer1M, 250_000);
    assert.strictEqual(flashLiteRates.cachedInputMicroUsdPer1M, 25_000);
    assert.strictEqual(flashLiteRates.outputMicroUsdPer1M, 1_500_000);

    assert.strictEqual(flash35Rates.inputMicroUsdPer1M, 1_500_000);
    assert.strictEqual(flash35Rates.cachedInputMicroUsdPer1M, 150_000);
    assert.strictEqual(flash35Rates.outputMicroUsdPer1M, 9_000_000);
    assert.strictEqual(getGeminiModelProfile("gemini-unknown-preview"), undefined);

    // 1,000 input + 100 max output on 3.1 Flash-Lite: 250 + 150 = 400 micro-USD.
    const flashLiteBound = calculateGeminiReservationUpperBound({
      rates: flashLiteRates,
      countedInputTokens: 1_000,
      maxOutputTokens: 100,
    });
    assert.strictEqual(flashLiteBound.totalMicroUsd, 400);
    assert.deepStrictEqual(flashLiteBound.categoryMicroUsd, {
      input: 250,
      cacheRead: 0,
      output: 150,
    });

    // 1,000 input + 100 max output on 3.5 Flash: 1,500 + 900 = 2,400 micro-USD.
    const flash35Bound = calculateGeminiReservationUpperBound({
      rates: flash35Rates,
      countedInputTokens: 1_000,
      maxOutputTokens: 100,
    });
    assert.strictEqual(flash35Bound.totalMicroUsd, 2_400);

    // Final usage with cached input and thoughts tokens:
    // 1,000 total input (800 cached, 200 uncached) + 40 candidates + 60 thoughts (= 100 billed output)
    // On 3.1 Flash-Lite: 200*0.25 + 800*0.025 + 100*1.50 = 50 + 20 + 150 = 220 micro-USD.
    const normalized = normalizeGeminiUsageTokens({
      inputTokens: 1_000,
      cachedInputTokens: 800,
      candidatesTokens: 40,
      thoughtsTokens: 60,
    })!;
    assert.strictEqual(normalized.uncachedInputTokens, 200);
    assert.strictEqual(normalized.outputTokens, 100);
    const cost = calculateGeminiUsageCost(flashLiteRates, normalized);
    assert.strictEqual(cost.totalMicroUsd, 220);
    assert.deepStrictEqual(cost.categoryMicroUsd, {
      input: 50,
      cacheRead: 20,
      output: 150,
    });
    // Savings on 800 cached tokens: 800 * (0.25 - 0.025) = 180 micro-USD.
    assert.strictEqual(cost.cacheSavingsMicroUsd, 180);

    // Fractional cost rounds up once at the total boundary.
    const tiny = calculateGeminiUsageCost(
      flashLiteRates,
      normalizeGeminiUsageTokens({ inputTokens: 1, candidatesTokens: 0 })!,
    );
    assert.strictEqual(tiny.totalMicroUsd, 1);
    assert.strictEqual(
      tiny.categoryMicroUsd.input + tiny.categoryMicroUsd.cacheRead + tiny.categoryMicroUsd.output,
      1,
    );
  });

  it("normalizes raw usageMetadata and rejects unpriced hosted tool or non-text modality counts", () => {
    const valid = normalizeGeminiUsageMetadata({
      promptTokenCount: 500,
      cachedContentTokenCount: 200,
      candidatesTokenCount: 80,
      thoughtsTokenCount: 120,
      promptTokensDetails: [{ modality: "TEXT", tokenCount: 500 }],
      candidatesTokensDetails: [{ modality: "TEXT", tokenCount: 80 }],
    });
    assert.deepStrictEqual(valid, {
      inputTokens: 500,
      uncachedInputTokens: 300,
      cachedInputTokens: 200,
      candidatesTokens: 80,
      thoughtsTokens: 120,
      outputTokens: 200,
    });

    assert.isNull(
      normalizeGeminiUsageMetadata({
        promptTokenCount: 500,
        candidatesTokenCount: 80,
        toolUsePromptTokenCount: 50,
      }),
    );
    assert.isNull(
      normalizeGeminiUsageMetadata({
        promptTokenCount: 500,
        candidatesTokenCount: 80,
        promptTokensDetails: [{ modality: "IMAGE", tokenCount: 258 }],
      }),
    );
    assert.isNull(
      normalizeGeminiUsageTokens({
        inputTokens: 100,
        cachedInputTokens: 101,
        candidatesTokens: 10,
      }),
    );
  });

  it("clamps UTC monthly billing period anchor days across short and leap-year months", () => {
    // Anchor day 31 on Feb 15, 2026 (non-leap): Jan 31 -> Feb 28.
    const feb2026 = resolveGeminiUtcMonthlyBillingPeriod(
      Date.parse("2026-02-15T12:00:00.000Z"),
      31,
    );
    assert.strictEqual(feb2026.startAt, "2026-01-31T00:00:00.000Z");
    assert.strictEqual(feb2026.endAt, "2026-02-28T00:00:00.000Z");

    // Anchor day 31 on Feb 28, 2026: rolls into Feb 28 -> Mar 31.
    const feb28_2026 = resolveGeminiUtcMonthlyBillingPeriod(
      Date.parse("2026-02-28T00:00:00.000Z"),
      31,
    );
    assert.strictEqual(feb28_2026.startAt, "2026-02-28T00:00:00.000Z");
    assert.strictEqual(feb28_2026.endAt, "2026-03-31T00:00:00.000Z");

    // Anchor day 31 on Feb 28, 2028 (leap year): still in Jan 31 -> Feb 29.
    const feb28_2028 = resolveGeminiUtcMonthlyBillingPeriod(
      Date.parse("2028-02-28T23:59:59.000Z"),
      31,
    );
    assert.strictEqual(feb28_2028.startAt, "2028-01-31T00:00:00.000Z");
    assert.strictEqual(feb28_2028.endAt, "2028-02-29T00:00:00.000Z");

    assert.strictEqual(
      makeGeminiRequestId({ threadId: "t1", runAttemptId: "r1", logicalStep: 2 }),
      "gemini:t1:r1:step:2",
    );
  });
});

describe("GeminiAccounting durable reservation ledger", () => {
  it.effect("blocks reservations by default under the $0 monthly cap and exposes UI snapshot", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
      const accounting = yield* GeminiAccounting;

      const snap = yield* accounting.snapshot({ scope: "application" });
      assert.strictEqual(snap.monthlySpendLimitMicroUsd, 0);
      assert.strictEqual(snap.blockedByZeroCap, true);
      assert.strictEqual(snap.remainingMicroUsd, 0);
      assert.strictEqual(snap.isLocalEstimateOnly, true);

      const limits = toGeminiServerProviderUsageLimits(snap);
      assert.strictEqual(limits.zeroSpendCap, true);
      assert.deepStrictEqual(limits.windows, []);
      assert.strictEqual(limits.localBudget?.blockedByZeroCap, true);
      assert.strictEqual(limits.localBudget?.isLocalEstimateOnly, true);

      const error = yield* Effect.flip(
        accounting.reserve({
          requestId: "gem-zero-cap-1",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 100,
        }),
      );
      assert.strictEqual(error.code, "budget_unconfigured_zero_cap");
      assert.strictEqual(error.spendSnapshot?.blockedByZeroCap, true);
    }).pipe(Effect.provide(makeAccountingLayer())),
  );

  it.effect(
    "rejects unknown models, regional endpoints, non-standard tiers, unpriced modalities, and hosted tools",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const accounting = yield* GeminiAccounting;

        const unknownModel = yield* Effect.flip(
          accounting.reserve({
            requestId: "rej-1",
            instanceId: INSTANCE_A,
            modelId: "gemini-2.5-pro",
            countedInputTokens: 100,
          }),
        );
        assert.strictEqual(unknownModel.code, "unknown_model_pricing");

        const regionalEndpoint = yield* Effect.flip(
          accounting.reserve({
            requestId: "rej-2",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 100,
            endpoint: "us-central1",
          }),
        );
        assert.strictEqual(regionalEndpoint.code, "unsupported_endpoint");

        const regionalAttr = yield* Effect.flip(
          accounting.reserve({
            requestId: "rej-2b",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 100,
            attribution: { gcpLocation: "europe-west4" },
          }),
        );
        assert.strictEqual(regionalAttr.code, "unsupported_endpoint");

        const nonStandardTier = yield* Effect.flip(
          accounting.reserve({
            requestId: "rej-3",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 100,
            pricingTier: "priority",
          }),
        );
        assert.strictEqual(nonStandardTier.code, "unsupported_pricing_tier");

        const unpricedModality = yield* Effect.flip(
          accounting.reserve({
            requestId: "rej-4",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 100,
            modalities: ["text", "audio"],
          }),
        );
        assert.strictEqual(unpricedModality.code, "unsupported_modality");

        const hostedTool = yield* Effect.flip(
          accounting.reserve({
            requestId: "rej-5",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 100,
            hostedTools: ["google_search"],
          }),
        );
        assert.strictEqual(hostedTool.code, "unsupported_tool");

        const contextExceeded = yield* Effect.flip(
          accounting.reserve({
            requestId: "rej-6",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: flashLite.contextWindowTokens + 1,
          }),
        );
        assert.strictEqual(contextExceeded.code, "context_window_exceeded");
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            geminiApiBudget: {
              monthlySpendLimitMicroUsd: 1_000_000,
              maxConcurrentRequests: 2,
              maxOutputTokens: 1_024,
            },
          }),
        ),
      ),
  );

  it.effect(
    "enforces output ceiling, reserves atomically across concurrent callers, and never overspends cap",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const accounting = yield* GeminiAccounting;

        // Budget is 4,800 micro-USD, maxConcurrentRequests = 4, policy maxOutputTokens = 100.
        // Each gemini-3.5-flash request with 1,000 input + 100 enforced output costs 2,400 micro-USD.
        // Out of 5 concurrent requests across two instances, exactly 2 can fit under 4,800 micro-USD.
        const results = yield* Effect.forEach(
          [1, 2, 3, 4, 5],
          (index) =>
            accounting
              .reserve({
                requestId: `gem-concurrent-${index}`,
                instanceId: index % 2 === 0 ? INSTANCE_B : INSTANCE_A,
                modelId: flash35.id,
                countedInputTokens: 1_000,
                requestedMaxOutputTokens: 80_000,
              })
              .pipe(
                Effect.match({
                  onSuccess: (value) => ({ ok: true as const, value }),
                  onFailure: (error) => ({ ok: false as const, error }),
                }),
              ),
          { concurrency: "unbounded" },
        );

        const reserved = results.filter((entry) => entry.ok).map((entry) => entry.value);
        const failed = results.filter((entry) => !entry.ok).map((entry) => entry.error);

        assert.strictEqual(reserved.length, 2);
        assert.strictEqual(failed.length, 3);
        for (const item of reserved) {
          assert.strictEqual(item.enforcedMaxOutputTokens, 100);
          assert.strictEqual(item.reservedUpperBoundMicroUsd, 2_400);
        }
        for (const err of failed) {
          assert.strictEqual(err.code, "spend_limit_exceeded");
        }

        const snap = yield* accounting.snapshot();
        assert.strictEqual(snap.activeReservedMicroUsd, 4_800);
        assert.strictEqual(snap.totalCommittedMicroUsd, 4_800);
        assert.strictEqual(snap.remainingMicroUsd, 0);
        assert.strictEqual(snap.activeConcurrentRequests, 2);

        const limits = toGeminiServerProviderUsageLimits(snap);
        assert.strictEqual(limits.windows.length, 1);
        assert.strictEqual(limits.windows[0]?.id, "gemini-local-monthly-spend");
        assert.strictEqual(limits.windows[0]?.usedPercent, 100);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            geminiApiBudget: {
              monthlySpendLimitMicroUsd: 4_800,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 4,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  it.effect(
    "settles final usage including thoughts and cached input once, releases unsent, and guards stale policy",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const accounting = yield* GeminiAccounting;
        const settings = yield* ServerSettings.ServerSettingsService;

        // 1. Reserve & settle with cached input + thoughts tokens.
        const first = yield* accounting.reserve({
          requestId: "gem-settle-1",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          attribution: {
            gcpProjectId: "ec-gcp-proj",
            gcpLocation: "global",
            ecProjectId: "proj-1",
            threadId: "thread-1",
            agentId: "agent-1",
            logicalStep: 0,
          },
        });
        assert.strictEqual(first.reservedUpperBoundMicroUsd, 400);

        // Concurrency limit is 1: a second concurrent reserve is rejected until settled/released.
        const concurrencyBlocked = yield* Effect.flip(
          accounting.reserve({
            requestId: "gem-blocked-slot",
            instanceId: INSTANCE_B,
            modelId: flashLite.id,
            countedInputTokens: 100,
          }),
        );
        assert.strictEqual(concurrencyBlocked.code, "concurrency_limit_exceeded");

        // Settle with 1,000 input (800 cached), 40 candidates, 60 thoughts -> 220 micro-USD.
        yield* accounting.settle("gem-settle-1", {
          kind: "settled",
          responseId: "gem-resp-1",
          usage: {
            inputTokens: 1_000,
            cachedInputTokens: 800,
            candidatesTokens: 40,
            thoughtsTokens: 60,
          },
        });

        // Repeating settle with different usage or release is an idempotent no-op.
        yield* accounting.settle("gem-settle-1", {
          kind: "settled",
          responseId: "gem-resp-1-retry",
          usage: {
            inputTokens: 10_000,
            candidatesTokens: 5_000,
          },
        });
        yield* accounting.settle("gem-settle-1", {
          kind: "released_unsent",
          reason: "too_late",
        });

        const afterSettle = yield* accounting.snapshot();
        assert.strictEqual(afterSettle.settledSpendMicroUsd, 220);
        assert.strictEqual(afterSettle.activeReservedMicroUsd, 0);
        assert.strictEqual(afterSettle.activeConcurrentRequests, 0);
        assert.strictEqual(afterSettle.remainingMicroUsd, 9_780);

        const attribution = yield* accounting.listAttribution({ threadId: "thread-1" });
        assert.strictEqual(attribution.length, 1);
        assert.strictEqual(attribution[0]?.gcpProjectId, "ec-gcp-proj");
        assert.strictEqual(attribution[0]?.gcpLocation, "global");
        assert.strictEqual(attribution[0]?.candidatesTokens, 40);
        assert.strictEqual(attribution[0]?.thoughtsTokens, 60);
        assert.strictEqual(attribution[0]?.outputTokens, 100);
        assert.strictEqual(attribution[0]?.settledCostMicroUsd, 220);

        // 2. Duplicate responseId across another request is rejected.
        yield* accounting.reserve({
          requestId: "gem-dup-resp",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 100,
          requestedMaxOutputTokens: 50,
        });
        const dupRespError = yield* Effect.flip(
          accounting.settle("gem-dup-resp", {
            kind: "settled",
            responseId: "gem-resp-1",
            usage: { inputTokens: 100, candidatesTokens: 10 },
          }),
        );
        assert.strictEqual(dupRespError.code, "duplicate_reservation_conflict");

        // 3. Release unsent restores full headroom and slot.
        yield* accounting.settle("gem-dup-resp", {
          kind: "released_unsent",
          reason: "validation_failed_before_send",
        });
        const afterRelease = yield* accounting.snapshot();
        assert.strictEqual(afterRelease.settledSpendMicroUsd, 220);
        assert.strictEqual(afterRelease.activeReservedMicroUsd, 0);
        assert.strictEqual(afterRelease.activeConcurrentRequests, 0);

        // 4. Stale policy fingerprint rejected after settings change.
        const staleFingerprint = formatGeminiBudgetPolicyFingerprint(
          (yield* settings.getSettings).geminiApiBudget,
        );
        yield* settings.updateSettings({ geminiApiBudget: { maxOutputTokens: 256 } });
        const staleErr = yield* Effect.flip(
          accounting.reserve({
            requestId: "gem-stale",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 100,
            expectedPolicyFingerprint: staleFingerprint,
          }),
        );
        assert.strictEqual(staleErr.code, "stale_policy");
        assert.strictEqual(staleErr.spendSnapshot?.maxOutputTokens, 256);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            geminiApiBudget: {
              monthlySpendLimitMicroUsd: 10_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 1,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  it.effect(
    "holds conservatively on uncertain usage or invalid settlement payload and reconciles if final usage arrives",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const accounting = yield* GeminiAccounting;

        // Interruption with higher observed usage holds max(reservedUpperBound, observedCost).
        const res1 = yield* accounting.reserve({
          requestId: "gem-hold-1",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100, // 400 micro-USD upper bound
        });
        assert.strictEqual(res1.reservedUpperBoundMicroUsd, 400);

        yield* accounting.settle("gem-hold-1", {
          kind: "unresolved_hold",
          reason: "stream_incomplete",
          observedUsage: {
            inputTokens: 1_000,
            candidatesTokens: 100,
            thoughtsTokens: 200, // 250 + 450 = 700 micro-USD > 400 upper bound
          },
        });

        // released_unsent cannot discard an unresolved_hold.
        yield* accounting.settle("gem-hold-1", {
          kind: "released_unsent",
          reason: "attempted_discard",
        });

        const heldSnap = yield* accounting.snapshot();
        assert.strictEqual(heldSnap.unresolvedHoldMicroUsd, 700);
        assert.strictEqual(heldSnap.unresolvedRequestCount, 1);
        assert.strictEqual(heldSnap.activeConcurrentRequests, 0);

        // Final authoritative settlement replaces the hold cleanly.
        yield* accounting.settle("gem-hold-1", {
          kind: "settled",
          responseId: "gem-resp-reconciled",
          usage: {
            inputTokens: 1_000,
            candidatesTokens: 50,
            thoughtsTokens: 50, // 250 + 150 = 400 micro-USD
          },
        });
        const reconciledSnap = yield* accounting.snapshot();
        assert.strictEqual(reconciledSnap.unresolvedHoldMicroUsd, 0);
        assert.strictEqual(reconciledSnap.unresolvedRequestCount, 0);
        assert.strictEqual(reconciledSnap.settledSpendMicroUsd, 400);

        // Invalid settlement payload (blank responseId) converts to conservative hold instead of dropping spend.
        yield* accounting.reserve({
          requestId: "gem-bad-settle",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
        });
        yield* accounting.settle("gem-bad-settle", {
          kind: "settled",
          responseId: "   ",
          usage: { inputTokens: 1_000, candidatesTokens: 10 },
        });
        const fallbackSnap = yield* accounting.snapshot();
        assert.strictEqual(fallbackSnap.unresolvedHoldMicroUsd, 400);
        assert.strictEqual(fallbackSnap.unresolvedRequestCount, 1);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            geminiApiBudget: {
              monthlySpendLimitMicroUsd: 10_000,
              maxConcurrentRequests: 2,
              maxOutputTokens: 1_000,
            },
          }),
        ),
      ),
  );

  it.effect(
    "converts orphaned in-flight reservations to conservative holds across server restart",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const settingsLayer = ServerSettings.layerTest({
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 1_000,
            maxConcurrentRequests: 1,
            maxOutputTokens: 100,
          },
        });
        const sharedBase = Layer.mergeAll(Layer.succeed(SqlClient.SqlClient, sql), settingsLayer);

        // Boot 1 reserves 400 micro-USD and crashes before settling.
        yield* Effect.gen(function* () {
          const boot1 = yield* GeminiAccounting;
          yield* boot1.reserve({
            requestId: "gem-inflight-before-crash",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
          });
          const beforeRestart = yield* boot1.snapshot();
          assert.strictEqual(beforeRestart.activeConcurrentRequests, 1);
          assert.strictEqual(beforeRestart.activeReservedMicroUsd, 400);
        }).pipe(
          Effect.provide(layerWithOptions({ bootId: "boot-1" }).pipe(Layer.provide(sharedBase))),
        );

        // Boot 2 starts on the same SQLite DB: orphan becomes unresolved_hold and concurrency slot is freed.
        yield* Effect.gen(function* () {
          const boot2 = yield* GeminiAccounting;
          const afterRestart = yield* boot2.snapshot();
          assert.strictEqual(afterRestart.activeConcurrentRequests, 0);
          assert.strictEqual(afterRestart.activeReservedMicroUsd, 0);
          assert.strictEqual(afterRestart.unresolvedHoldMicroUsd, 400);
          assert.strictEqual(afterRestart.unresolvedRequestCount, 1);
          assert.strictEqual(afterRestart.remainingMicroUsd, 600);

          // New request fits in remaining 600 micro-USD because slot was freed.
          const next = yield* boot2.reserve({
            requestId: "gem-after-restart",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
          });
          assert.strictEqual(next.reservedUpperBoundMicroUsd, 400);
        }).pipe(
          Effect.provide(layerWithOptions({ bootId: "boot-2" }).pipe(Layer.provide(sharedBase))),
        );
      }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect(
    "resets spend on UTC monthly period rollover and emits reactive budgetChanges without reacting to OpenAI edits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-31T23:59:58.000Z"));
        const accounting = yield* GeminiAccounting;
        const settings = yield* ServerSettings.ServerSettingsService;

        // Spend full 400 micro-USD cap in December 2026.
        yield* accounting.reserve({
          requestId: "gem-dec-1",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
        });
        yield* accounting.settle("gem-dec-1", {
          kind: "settled",
          responseId: "gem-resp-dec-1",
          usage: { inputTokens: 1_000, candidatesTokens: 100 },
        });

        const blockedInDec = yield* Effect.flip(
          accounting.reserve({
            requestId: "gem-dec-2",
            instanceId: INSTANCE_A,
            modelId: flashLite.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
          }),
        );
        assert.strictEqual(blockedInDec.code, "spend_limit_exceeded");

        const snapshots = yield* Queue.unbounded<GeminiSpendSnapshot>();
        const subscriberFiber = yield* accounting.budgetChanges.pipe(
          Stream.runForEach((snap) => Queue.offer(snapshots, snap)),
          Effect.forkScoped({ startImmediately: true }),
        );

        const initial = yield* Queue.take(snapshots);
        assert.strictEqual(initial.settledSpendMicroUsd, 400);
        assert.strictEqual(initial.remainingMicroUsd, 0);
        assert.strictEqual(initial.periodStartAt, "2026-12-01T00:00:00.000Z");

        // Updating openaiApiBudget does not alter Gemini policy or emit a Gemini change.
        yield* settings.updateSettings({
          openaiApiBudget: { monthlySpendLimitMicroUsd: 50_000 },
        });

        // Advance clock past UTC midnight into January 2027.
        yield* TestClock.adjust("3 seconds");
        const rolledOver = yield* Queue.take(snapshots);
        assert.strictEqual(rolledOver.periodStartAt, "2027-01-01T00:00:00.000Z");
        assert.strictEqual(rolledOver.settledSpendMicroUsd, 0);
        assert.strictEqual(rolledOver.remainingMicroUsd, 400);

        // New reservation succeeds in January 2027.
        const janRes = yield* accounting.reserve({
          requestId: "gem-jan-1",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
        });
        assert.strictEqual(janRes.periodStartAt, "2027-01-01T00:00:00.000Z");

        yield* Fiber.interrupt(subscriberFiber);
      }).pipe(
        Effect.provide(
          layerWithOptions({ bootId: "rollover-boot" }).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Sqlite.layerMemory,
                makeReactiveSettingsLayer({
                  geminiApiBudget: {
                    monthlySpendLimitMicroUsd: 400,
                    billingPeriodAnchorDay: 1,
                    maxConcurrentRequests: 1,
                    maxOutputTokens: 100,
                  },
                }),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "keeps Gemini and OpenAI budgets, concurrency slots, and ledgers completely independent",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const gemini = yield* GeminiAccounting;
        const openai = yield* OpenAIAccounting;
        const astra = getOpenAIModelProfile("gpt-6.3-astra")!;

        // Reserve on OpenAI (fills OpenAI's 1 slot and 3,500 micro-USD budget).
        yield* openai.reserve({
          requestId: "shared-id-test",
          instanceId: OPENAI_INSTANCE,
          modelId: astra.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
        });

        // Gemini's own budget and slot remain untouched, and even the same requestId is isolated.
        const gemSnapBefore = yield* gemini.snapshot();
        assert.strictEqual(gemSnapBefore.activeConcurrentRequests, 0);
        assert.strictEqual(gemSnapBefore.totalCommittedMicroUsd, 0);
        assert.strictEqual(gemSnapBefore.monthlySpendLimitMicroUsd, 400);

        const gemRes = yield* gemini.reserve({
          requestId: "shared-id-test",
          instanceId: INSTANCE_A,
          modelId: flashLite.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
        });
        assert.strictEqual(gemRes.reservedUpperBoundMicroUsd, 400);

        // Settling Gemini does not affect OpenAI's active reservation.
        yield* gemini.settle("shared-id-test", {
          kind: "settled",
          responseId: "gem-iso-resp",
          usage: { inputTokens: 1_000, candidatesTokens: 100 },
        });

        const openaiSnap = yield* openai.snapshot();
        const geminiSnap = yield* gemini.snapshot();
        assert.strictEqual(openaiSnap.activeConcurrentRequests, 1);
        assert.strictEqual(openaiSnap.settledSpendMicroUsd, 0);
        assert.strictEqual(geminiSnap.activeConcurrentRequests, 0);
        assert.strictEqual(geminiSnap.settledSpendMicroUsd, 400);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerWithOptions({ bootId: "iso-gemini" }),
            OpenAIAccountingServer.layerWithOptions({ bootId: "iso-openai" }),
          ).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Sqlite.layerMemory,
                ServerSettings.layerTest({
                  openaiApiBudget: {
                    monthlySpendLimitMicroUsd: 100_000,
                    maxConcurrentRequests: 1,
                    maxOutputTokens: 100,
                  },
                  geminiApiBudget: {
                    monthlySpendLimitMicroUsd: 400,
                    maxConcurrentRequests: 1,
                    maxOutputTokens: 100,
                  },
                }),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "enforces separate Express key-mode catalog and tiered gemini-3.1-pro-preview rates at and above 200,000 input tokens",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const accounting = yield* GeminiAccounting;

        assert.deepStrictEqual(
          GEMINI_EXPRESS_MODEL_PROFILES.map((profile) => profile.id),
          ["gemini-3-flash-preview", "gemini-3.1-pro-preview"],
        );

        const expressFlash = getGeminiModelProfile("gemini-3-flash-preview", "api-key")!;
        const expressPro = getGeminiModelProfile("gemini-3.1-pro-preview", "api-key")!;
        assert.strictEqual(expressFlash.contextWindowTokens, 1_048_576);
        assert.strictEqual(expressFlash.maxOutputTokens, 65_536);
        assert.strictEqual(expressPro.contextWindowTokens, 1_048_576);
        assert.strictEqual(expressPro.maxOutputTokens, 65_536);

        // Mode-specific catalog isolation: ADC models rejected in key mode and Express models rejected in ADC mode.
        assert.strictEqual(getGeminiModelProfile("gemini-3.1-flash-lite", "api-key"), undefined);
        assert.strictEqual(getGeminiModelProfile("gemini-3.5-flash", "api-key"), undefined);
        assert.strictEqual(getGeminiModelProfile("gemini-3-flash-preview", "adc"), undefined);
        assert.strictEqual(getGeminiModelProfile("gemini-3.1-pro-preview", "adc"), undefined);

        const wrongModeKey = yield* Effect.flip(
          accounting.reserve({
            requestId: "express-reject-adc-model",
            instanceId: INSTANCE_A,
            authMode: "api-key",
            modelId: "gemini-3.1-flash-lite",
            countedInputTokens: 100,
          }),
        );
        assert.strictEqual(wrongModeKey.code, "unknown_model_pricing");

        const wrongModeAdc = yield* Effect.flip(
          accounting.reserve({
            requestId: "adc-reject-express-model",
            instanceId: INSTANCE_A,
            authMode: "adc",
            modelId: "gemini-3-flash-preview",
            countedInputTokens: 100,
          }),
        );
        assert.strictEqual(wrongModeAdc.code, "unknown_model_pricing");

        // gemini-3-flash-preview rates: $0.50 / $0.05 / $3.00 per 1M tokens.
        const expressFlashRates = snapshotGeminiModelRates(expressFlash, 1_000);
        assert.strictEqual(expressFlashRates.inputMicroUsdPer1M, 500_000);
        assert.strictEqual(expressFlashRates.cachedInputMicroUsdPer1M, 50_000);
        assert.strictEqual(expressFlashRates.outputMicroUsdPer1M, 3_000_000);

        // gemini-3.1-pro-preview at exactly 200,000 input tokens: $2.00 / $0.20 / $12.00 per 1M.
        const proAtThresholdRates = snapshotGeminiModelRates(expressPro, 200_000);
        assert.strictEqual(proAtThresholdRates.inputMicroUsdPer1M, 2_000_000);
        assert.strictEqual(proAtThresholdRates.cachedInputMicroUsdPer1M, 200_000);
        assert.strictEqual(proAtThresholdRates.outputMicroUsdPer1M, 12_000_000);

        // gemini-3.1-pro-preview at 200,001 input tokens: $4.00 / $0.40 / $18.00 per 1M.
        const proAboveThresholdRates = snapshotGeminiModelRates(expressPro, 200_001);
        assert.strictEqual(proAboveThresholdRates.inputMicroUsdPer1M, 4_000_000);
        assert.strictEqual(proAboveThresholdRates.cachedInputMicroUsdPer1M, 400_000);
        assert.strictEqual(proAboveThresholdRates.outputMicroUsdPer1M, 18_000_000);

        // Budget is $0.50 (500,000 micro-USD):
        // - 200,000 input + 1,000 output at <=200k tier = 400,000 + 12,000 = 412,000 micro-USD (fits).
        // - 200,001 input + 1,000 output at >200k tier = 800,004 + 18,000 = 818,004 micro-USD (blocked!).
        const blockedAboveThreshold = yield* Effect.flip(
          accounting.reserve({
            requestId: "pro-above-200k-blocked",
            instanceId: INSTANCE_A,
            authMode: "api-key",
            modelId: expressPro.id,
            countedInputTokens: 200_001,
            requestedMaxOutputTokens: 1_000,
          }),
        );
        assert.strictEqual(blockedAboveThreshold.code, "spend_limit_exceeded");

        const resAt200k = yield* accounting.reserve({
          requestId: "pro-at-200k",
          instanceId: INSTANCE_A,
          authMode: "api-key",
          modelId: expressPro.id,
          countedInputTokens: 200_000,
          requestedMaxOutputTokens: 1_000,
        });
        assert.strictEqual(resAt200k.reservedUpperBoundMicroUsd, 412_000);

        // Settle at 200,000 input (100k cached, 100k uncached) + 500 candidates + 500 thoughts:
        // 100k*$2 + 100k*$0.20 + 1k*$12 = 200,000 + 20,000 + 12,000 = 232,000 micro-USD.
        yield* accounting.settle("pro-at-200k", {
          kind: "settled",
          responseId: "resp-pro-200k",
          usage: {
            inputTokens: 200_000,
            cachedInputTokens: 100_000,
            candidatesTokens: 500,
            thoughtsTokens: 500,
          },
        });
        const snapAfterAt200k = yield* accounting.snapshot();
        assert.strictEqual(snapAfterAt200k.settledSpendMicroUsd, 232_000);

        // No underpricing: if a reservation counted <=200k actually settles with >200k input tokens,
        // the recorded longContext tier ($4/$0.40/$18) applies at settlement.
        yield* accounting.reserve({
          requestId: "pro-drift-above-200k",
          instanceId: INSTANCE_A,
          authMode: "api-key",
          modelId: expressPro.id,
          countedInputTokens: 100_000, // 200,000 + 12,000 = 212,000 fits remaining 268,000
          requestedMaxOutputTokens: 1_000,
        });
        yield* accounting.settle("pro-drift-above-200k", {
          kind: "settled",
          responseId: "resp-pro-drift-200001",
          usage: {
            inputTokens: 200_001,
            cachedInputTokens: 100_000,
            candidatesTokens: 500,
            thoughtsTokens: 500,
          },
        });
        // 100,001*$4 + 100,000*$0.40 + 1,000*$18 = 400,004 + 40,000 + 18,000 = 458,004 micro-USD.
        const snapAfterDrift = yield* accounting.snapshot();
        assert.strictEqual(snapAfterDrift.settledSpendMicroUsd, 232_000 + 458_004);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            geminiApiBudget: {
              monthlySpendLimitMicroUsd: 500_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 1_000,
            },
          }),
        ),
      ),
  );
});
