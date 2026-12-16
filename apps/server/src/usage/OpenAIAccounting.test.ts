import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings as ServerSettingsContract,
} from "@egresscode/contracts";
import {
  calculateOpenAIReservationUpperBound,
  classifyOpenAISdkError,
  createOpenAIClient,
  executeGatedOpenAIResponse,
  formatOpenAIBudgetPolicyFingerprint,
  getOpenAIModelProfile,
  listOpenAIProjectModels,
  makeOpenAIDriver,
  makeOpenAIRequestId,
  normalizeOpenAIUsageTokens,
  OPENAI_DOCUMENTED_SPEND_LIMIT_CODES,
  OpenAIAccounting,
  OpenAIGateError,
  OpenAISdkError,
  OpenAISdkTestTransport,
  snapshotOpenAIModelRates,
  toServerProviderUsageLimits,
  withGatedOpenAIGeneration,
  type OpenAIAccountingService,
  type OpenAISpendSnapshot,
} from "@egresscode/provider-openai/server";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OpenAIAccountingServer from "./OpenAIAccounting.ts";
import { makeGrantFeed } from "./OpenAIGrant.ts";

const isOpenAIGateError = Schema.is(OpenAIGateError);
const isOpenAISdkError = Schema.is(OpenAISdkError);

const INSTANCE_A = ProviderInstanceId.make("openai");
const INSTANCE_B = ProviderInstanceId.make("openai_team_b");

const astraProfile = getOpenAIModelProfile("gpt-6.3-astra")!;
const astraRates = snapshotOpenAIModelRates(astraProfile);
const solProfile = getOpenAIModelProfile("gpt-6.2-sol")!;
const solRates = snapshotOpenAIModelRates(solProfile);
const lunaProfile = getOpenAIModelProfile("gpt-6-luna")!;

function makeAccountingLayer(
  settingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0],
  bootId?: string,
) {
  const base = Layer.mergeAll(Sqlite.layerMemory, ServerSettings.layerTest(settingsOverrides));
  return OpenAIAccountingServer.layerWithOptions(bootId ? { bootId } : undefined).pipe(
    Layer.provideMerge(base),
  );
}

function makeLoopbackFetchTransport(
  handler: (req: {
    readonly url: string;
    readonly method: string;
    readonly body: Record<string, unknown> | null;
  }) =>
    | Promise<{ readonly status: number; readonly body: unknown }>
    | {
        readonly status: number;
        readonly body: unknown;
      },
) {
  const calls: Array<{
    readonly url: string;
    readonly method: string;
    readonly body: Record<string, unknown> | null;
  }> = [];

  const customFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string" && init.body.length > 0) {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    const record = { url, method, body };
    calls.push(record);
    const reply = await handler(record);
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    calls,
    transport: {
      baseURL: "http://127.0.0.1:18080/v1",
      fetch: customFetch,
      timeoutMs: 5_000,
    },
  };
}

describe("OpenAIAccounting durable spend and concurrency gate", () => {
  it.effect(
    "refreshes the grant source and blocks absent, malformed, paid, stale and depleted grants before dispatch",
    () =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem;
        const path = yield* files.makeTempFileScoped();
        const grantFeed = yield* makeGrantFeed(path);
        const asOfMs = Date.parse("2026-12-15T10:00:00Z");
        yield* TestClock.setTime(asOfMs);
        const grant = {
          balanceMicroUsd: 25_000,
          organizationId: "org-example",
          asOfMs,
          expiresAtMs: asOfMs + 3_600_000,
          noPaidBilling: true,
        };
        const accounting = yield* OpenAIAccountingServer.make({ grantFeed });
        const quote = {
          requestId: "feed-guard",
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          attribution: { openaiOrganizationId: grant.organizationId },
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
        };
        const { calls, transport } = makeLoopbackFetchTransport(() => ({ status: 500, body: {} }));
        const client = yield* createOpenAIClient({
          apiKey: "sk-test-feed",
          target: { organizationId: grant.organizationId },
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));
        for (const payload of [
          "",
          "{",
          JSON.stringify({ ...grant, noPaidBilling: false }),
          JSON.stringify({ ...grant, balanceMicroUsd: 0 }),
          JSON.stringify({ ...grant, asOfMs: asOfMs + 1 }),
        ]) {
          yield* files.writeFileString(path, payload);
          assert.isTrue(yield* Effect.isFailure(accounting.reserve(quote)));
          const error = yield* Effect.flip(
            executeGatedOpenAIResponse({
              ...quote,
              client,
              accounting,
              params: { model: astraProfile.id, input: "private", max_output_tokens: 100 },
            }),
          );
          assert.strictEqual(error.code, "spend_limit_exceeded");
        }
        assert.strictEqual(calls.length, 0);
        yield* files.writeFileString(path, JSON.stringify(grant));
        const otherClient = yield* createOpenAIClient({
          apiKey: "sk-test-other",
          target: { organizationId: "org-other" },
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));
        const mismatch = yield* Effect.flip(
          executeGatedOpenAIResponse({
            ...quote,
            client: otherClient,
            accounting,
            params: { model: astraProfile.id, input: "private", max_output_tokens: 100 },
          }),
        );
        assert.strictEqual(mismatch.code, "spend_limit_exceeded");
        assert.strictEqual(calls.length, 0);
        yield* accounting.reserve(quote);
        assert.strictEqual((yield* accounting.snapshot()).grant?.remainingMicroUsd, 11_000);
        yield* accounting.settle(quote.requestId, { kind: "released_unsent", reason: "cancelled" });
        yield* TestClock.adjust("15 minutes");
        assert.strictEqual((yield* accounting.snapshot()).grant?.status, "stale");
        assert.isTrue(
          yield* Effect.isFailure(accounting.reserve({ ...quote, requestId: "stale-feed" })),
        );
        yield* files.writeFileString(
          path,
          JSON.stringify({ ...grant, asOfMs: asOfMs + 900_000, balanceMicroUsd: 12_000 }),
        );
        assert.strictEqual((yield* accounting.snapshot()).grant?.remainingMicroUsd, 12_000);
        assert.isTrue(
          yield* Effect.isFailure(accounting.reserve({ ...quote, requestId: "too-much" })),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Sqlite.layerMemory,
            ServerSettings.layerTest({
              openaiApiBudget: {
                monthlySpendLimitMicroUsd: 1_000_000,
                maxConcurrentRequests: 1,
                billingPeriodAnchorDay: 1,
                maxOutputTokens: 100,
                promotionalOnly: true,
              },
            }),
          ),
        ),
      ),
  );

  it.effect(
    "enforces the confirmed grant across a monthly rollover, an ambiguous hold and grant expiry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-31T23:59:59Z"));
        const accounting = yield* OpenAIAccounting;
        const quote = {
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          attribution: { openaiOrganizationId: "org-grant" },
        };
        const refused = yield* Effect.flip(
          accounting.reserve({
            ...quote,
            requestId: "wrong",
            attribution: { openaiOrganizationId: "org-other" },
          }),
        );
        assert.strictEqual(refused.code, "spend_limit_exceeded");
        yield* accounting.reserve({ ...quote, requestId: "one" });
        assert.strictEqual((yield* accounting.snapshot()).grant?.remainingMicroUsd, 0);
        yield* accounting.settle("one", { kind: "unresolved_hold", reason: "interrupted" });
        yield* TestClock.adjust("2 seconds");
        assert.strictEqual((yield* accounting.snapshot()).grant?.remainingMicroUsd, 0);
        assert.isTrue(yield* Effect.isFailure(accounting.reserve({ ...quote, requestId: "two" })));
        yield* accounting.settle("one", {
          kind: "settled",
          responseId: "done",
          usage: { inputTokens: 125, outputTokens: 0 },
        });
        assert.strictEqual((yield* accounting.snapshot()).grant?.remainingMicroUsd, 13_000);
        yield* TestClock.adjust("2 hours");
        assert.strictEqual((yield* accounting.snapshot()).grant?.status, "expired");
        assert.isTrue(
          yield* Effect.isFailure(
            accounting.reserve({ ...quote, requestId: "three", countedInputTokens: 1 }),
          ),
        );
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 1_000_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 100,
              promotionalOnly: true,
              promotionalGrant: {
                organizationId: "org-grant",
                balanceMicroUsd: 14_000,
                asOfMs: Date.parse("2026-12-31T23:00:00Z"),
                expiresAtMs: Date.parse("2027-01-01T01:00:00Z"),
                noPaidBilling: true,
              },
            },
          }),
        ),
      ),
  );

  it.effect(
    "blocks generation by default under $0 cap while keeping model-list verification available",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        const initial = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(initial.monthlySpendLimitMicroUsd, 0);
        assert.strictEqual(initial.blockedByZeroCap, true);
        assert.strictEqual(initial.isLocalEstimateOnly, true);

        const limits = toServerProviderUsageLimits(initial);
        assert.strictEqual(limits.zeroSpendCap, true);
        assert.deepStrictEqual(limits.windows, []);
        assert.strictEqual(limits.localBudget?.blockedByZeroCap, true);
        assert.strictEqual(limits.localBudget?.isLocalEstimateOnly, true);

        const { calls, transport } = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/models")) {
            return {
              status: 200,
              body: {
                object: "list",
                data: [{ id: "gpt-6.2-sol", created: 1_700_000_000, owned_by: "openai" }],
              },
            };
          }
          if (url.endsWith("/responses/input_tokens")) {
            return { status: 200, body: { object: "response.input_tokens", input_tokens: 100 } };
          }
          return { status: 500, body: { error: { message: "should never reach /responses" } } };
        });

        const models = yield* listOpenAIProjectModels({
          apiKey: "sk-test-zero-cap",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));
        assert.strictEqual(models.length, 1);
        assert.strictEqual(models[0]?.id, "gpt-6.2-sol");

        const client = yield* createOpenAIClient({
          apiKey: "sk-test-zero-cap",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        const genExit = yield* Effect.exit(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: makeOpenAIRequestId({
              threadId: "thread-zero",
              runAttemptId: "att-1",
              logicalStep: 0,
            }),
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "hello",
            },
          }),
        );

        assert.isTrue(Exit.isFailure(genExit));
        const err = Exit.isFailure(genExit) ? genExit.cause : null;
        assert.isNotNull(err);
        const failErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: makeOpenAIRequestId({
              threadId: "thread-zero",
              runAttemptId: "att-2",
              logicalStep: 0,
            }),
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "hello",
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(failErr));
        if (isOpenAIGateError(failErr)) {
          assert.strictEqual(failErr.code, "budget_unconfigured_zero_cap");
          assert.strictEqual(failErr.spendSnapshot?.blockedByZeroCap, true);
        }

        // Neither input token counting nor generation may be sent under $0 cap.
        assert.isFalse(calls.some((call) => call.url.endsWith("/responses/input_tokens")));
        assert.isFalse(calls.some((call) => call.url.endsWith("/responses")));
      }).pipe(Effect.provide(makeAccountingLayer())),
  );

  it.effect(
    "gates official SDK inputTokens.count + responses.create with hard max_output_tokens under a <=$0.05 cap",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        const { calls, transport } = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return {
              status: 200,
              body: { object: "response.input_tokens", input_tokens: 1_000 },
            };
          }
          if (url.endsWith("/responses")) {
            return {
              status: 200,
              body: {
                id: "resp_small_live_1",
                object: "response",
                status: "completed",
                model: "gpt-6.2-sol",
                output: [],
                usage: {
                  input_tokens: 1_000,
                  input_tokens_details: {
                    cached_tokens: 400,
                    cache_write_tokens: 200,
                    cache_write_tokens_details: {
                      ttl_30m_tokens: 200,
                      ttl_12h_tokens: 0,
                    },
                  },
                  output_tokens: 50,
                  output_tokens_details: { reasoning_tokens: 20 },
                  total_tokens: 1_050,
                },
              },
            };
          }
          return { status: 404, body: { error: { message: "unexpected" } } };
        });

        const client = yield* createOpenAIClient({
          apiKey: "sk-test-live-budget",
          target: { organizationId: "org-test", projectId: "proj_test" },
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        const { response, reservation, settled } = yield* executeGatedOpenAIResponse({
          client,
          accounting,
          requestId: makeOpenAIRequestId({
            threadId: "thread-live",
            runAttemptId: "att-1",
            logicalStep: 0,
          }),
          instanceId: INSTANCE_A,
          params: {
            model: "gpt-6.2-sol",
            instructions: "Be concise.",
            input: "Check status",
            tools: [
              {
                type: "function",
                name: "read_file",
                description: "Read a file",
                parameters: { type: "object", properties: { path: { type: "string" } } },
                strict: false,
              },
            ],
            // Exceeds policy.maxOutputTokens (128); wrapper must hard-clamp to 128.
            max_output_tokens: 16_000,
          },
          attribution: {
            ecProjectId: "ec-proj-1",
            threadId: "thread-live",
            agentId: "agent-lead",
            runAttemptId: "att-1",
            logicalStep: 0,
            openaiOrganizationId: "org-test",
            openaiProjectId: "proj_test",
          },
        });

        assert.strictEqual(settled, true);
        assert.strictEqual(response.id, "resp_small_live_1");
        assert.strictEqual(reservation.enforcedMaxOutputTokens, 128);

        const countCall = calls.find((call) => call.url.endsWith("/responses/input_tokens"));
        const createCall = calls.find((call) => call.url.endsWith("/responses"));
        assert.isDefined(countCall);
        assert.isDefined(createCall);
        assert.strictEqual(countCall?.body?.["instructions"], "Be concise.");
        assert.isArray(countCall?.body?.["tools"]);
        assert.strictEqual(createCall?.body?.["max_output_tokens"], 128);
        assert.strictEqual(createCall?.body?.["service_tier"], "default");

        // Actual cost on gpt-6.2-sol (input=2, cached=0.1, 30m=2.5, output=10 micro-USD/tok):
        // uncached 400*2=800 + cached 400*0.1=40 + 30m 200*2.5=500 + output 50*10=500 = 1,840 micro-USD.
        const snap = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(snap.monthlySpendLimitMicroUsd, 50_000);
        assert.strictEqual(snap.settledSpendMicroUsd, 1_840);
        assert.strictEqual(snap.activeReservedMicroUsd, 0);
        assert.strictEqual(snap.activeConcurrentRequests, 0);
        assert.strictEqual(snap.remainingMicroUsd, 50_000 - 1_840);

        const limits = toServerProviderUsageLimits(snap);
        assert.strictEqual(limits.zeroSpendCap, undefined);
        assert.strictEqual(limits.windows.length, 1);
        assert.strictEqual(limits.windows[0]?.kind, "monthly");
        assert.strictEqual(limits.localBudget?.settledSpendMicroUsd, 1_840);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 50_000, // $0.05
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 128,
            },
          }),
        ),
      ),
  );

  it.effect(
    "enforces exact micro-USD cap boundaries and rejects overcommit by 1 micro-USD before generation",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        // Exact quote for gpt-6.3-astra: 1000 input (30m -> 10,000) + 100 output (4,000) = 14,000 micro-USD.
        const exactUpper = calculateOpenAIReservationUpperBound({
          rates: astraRates,
          countedInputTokens: 1_000,
          maxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        }).totalMicroUsd;
        assert.strictEqual(exactUpper, 14_000);

        // Cap is exactly 14,000 micro-USD -> exact boundary succeeds.
        const res = yield* accounting.reserve({
          requestId: "req-exact-boundary",
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        assert.strictEqual(res.reservedUpperBoundMicroUsd, 14_000);

        // Settle for exactly 1,000 micro-USD (remaining = 13,000).
        yield* accounting.settle(res.requestId, {
          kind: "settled",
          responseId: "resp_exact_1",
          usage: normalizeOpenAIUsageTokens({ inputTokens: 125, outputTokens: 0 })!,
        });

        // On gpt-6-luna (0.1/1M input * 1.25 30m = 0.125 micro-USD/tok, 0.5/1M output):
        // 103,937 input (12,992.125) + 16 output (8) = 13,000.125 -> ceil 13,001 (> 13,000 by 1 micro-USD).
        const overErr = yield* Effect.flip(
          accounting.reserve({
            requestId: "req-over-by-1-valid",
            instanceId: INSTANCE_A,
            modelId: lunaProfile.id,
            countedInputTokens: 103_937,
            requestedMaxOutputTokens: 16,
            worstCaseCacheWriteTtl: "30m",
          }),
        );
        assert.strictEqual(overErr.code, "spend_limit_exceeded");

        // 103,936 input (12,992) + 16 output (8) = 13,000 micro-USD === exact remaining cap -> succeeds!
        const exactSecond = yield* accounting.reserve({
          requestId: "req-exact-second",
          instanceId: INSTANCE_A,
          modelId: lunaProfile.id,
          countedInputTokens: 103_936,
          requestedMaxOutputTokens: 16,
          worstCaseCacheWriteTtl: "30m",
        });
        assert.strictEqual(exactSecond.reservedUpperBoundMicroUsd, 13_000);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 14_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 200,
            },
          }),
        ),
      ),
  );

  it.effect(
    "serializes concurrent races across two projects, two instances, and delegated children for one remaining slot and cap",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;
        const settings = yield* ServerSettings.ServerSettingsService;

        // First: race 4 callers (2 EC projects, 2 OpenAI instances, parent + delegated child) for 1 concurrency slot.
        const racers = [
          {
            requestId: "race-slot-proj-a-parent",
            instanceId: INSTANCE_A,
            ecProjectId: "proj-a",
            threadId: "thread-a",
            agentId: "agent-parent",
            parentThreadId: null,
          },
          {
            requestId: "race-slot-proj-a-child",
            instanceId: INSTANCE_A,
            ecProjectId: "proj-a",
            threadId: "thread-a-child",
            agentId: "agent-child",
            parentThreadId: "thread-a",
          },
          {
            requestId: "race-slot-proj-b-inst-b",
            instanceId: INSTANCE_B,
            ecProjectId: "proj-b",
            threadId: "thread-b",
            agentId: "agent-b",
            parentThreadId: null,
          },
          {
            requestId: "race-slot-proj-b-child",
            instanceId: INSTANCE_B,
            ecProjectId: "proj-b",
            threadId: "thread-b-child",
            agentId: "agent-b-child",
            parentThreadId: "thread-b",
          },
        ] as const;

        const slotResults = yield* Effect.forEach(
          racers,
          (racer) =>
            Effect.exit(
              accounting.reserve({
                requestId: racer.requestId,
                instanceId: racer.instanceId,
                modelId: solProfile.id,
                countedInputTokens: 100,
                requestedMaxOutputTokens: 64,
                worstCaseCacheWriteTtl: "30m",
                attribution: {
                  ecProjectId: racer.ecProjectId,
                  threadId: racer.threadId,
                  agentId: racer.agentId,
                  parentThreadId: racer.parentThreadId,
                },
              }),
            ),
          { concurrency: "unbounded" },
        );

        const slotWinners = slotResults.filter(Exit.isSuccess);
        const slotLosers = slotResults.filter(Exit.isFailure);
        assert.strictEqual(slotWinners.length, 1);
        assert.strictEqual(slotLosers.length, 3);
        for (const loser of slotLosers) {
          const failure = Cause.findErrorOption(loser.cause);
          assert.isTrue(failure._tag === "Some" && isOpenAIGateError(failure.value));
          if (failure._tag === "Some" && isOpenAIGateError(failure.value)) {
            assert.strictEqual(failure.value.code, "concurrency_limit_exceeded");
          }
        }

        // Release winner cleanly.
        yield* accounting.settle(slotWinners[0]!.value.requestId, {
          kind: "released_unsent",
          reason: "test_cleanup",
        });

        // Second: increase concurrency to 4, set cap to exactly 1 request's upper bound, and race all 4 for 1 cap slice!
        const singleUpperBound = calculateOpenAIReservationUpperBound({
          rates: solRates,
          countedInputTokens: 1_000,
          maxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        }).totalMicroUsd;

        yield* settings.updateSettings({
          openaiApiBudget: {
            monthlySpendLimitMicroUsd: singleUpperBound,
            maxConcurrentRequests: 4,
            maxOutputTokens: 100,
          },
        });

        const capResults = yield* Effect.forEach(
          racers,
          (racer) =>
            Effect.exit(
              accounting.reserve({
                requestId: `cap-${racer.requestId}`,
                instanceId: racer.instanceId,
                modelId: solProfile.id,
                countedInputTokens: 1_000,
                requestedMaxOutputTokens: 100,
                worstCaseCacheWriteTtl: "30m",
                attribution: {
                  ecProjectId: racer.ecProjectId,
                  threadId: racer.threadId,
                  agentId: racer.agentId,
                  parentThreadId: racer.parentThreadId,
                },
              }),
            ),
          { concurrency: "unbounded" },
        );

        const capWinners = capResults.filter(Exit.isSuccess);
        const capLosers = capResults.filter(Exit.isFailure);
        assert.strictEqual(capWinners.length, 1);
        assert.strictEqual(capLosers.length, 3);
        for (const loser of capLosers) {
          const failure = Cause.findErrorOption(loser.cause);
          assert.isTrue(failure._tag === "Some" && isOpenAIGateError(failure.value));
          if (failure._tag === "Some" && isOpenAIGateError(failure.value)) {
            assert.strictEqual(failure.value.code, "spend_limit_exceeded");
          }
        }
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 500_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 1,
              maxOutputTokens: 128,
            },
          }),
        ),
      ),
  );

  it.effect(
    "tracks multi-step tool continuations per agent, rejects duplicate requestIds, enforces stale policy, and settles idempotently",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;
        const settings = yield* ServerSettings.ServerSettingsService;

        const step0Id = makeOpenAIRequestId({
          threadId: "thread-tools",
          runAttemptId: "attempt-1",
          logicalStep: 0,
        });
        const step1Id = makeOpenAIRequestId({
          threadId: "thread-tools",
          runAttemptId: "attempt-1",
          logicalStep: 1,
        });

        const res0 = yield* accounting.reserve({
          requestId: step0Id,
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          countedInputTokens: 12_000,
          requestedMaxOutputTokens: 250,
          worstCaseCacheWriteTtl: "12h",
          attribution: {
            ecProjectId: "proj-tools",
            threadId: "thread-tools",
            agentId: "agent-coder",
            parentThreadId: "thread-lead",
            runAttemptId: "attempt-1",
            logicalStep: 0,
          },
        });

        // Duplicate reserve for the same logical step must fail closed to prevent duplicate resend.
        const dupErr = yield* Effect.flip(
          accounting.reserve({
            requestId: step0Id,
            instanceId: INSTANCE_A,
            modelId: astraProfile.id,
            countedInputTokens: 12_000,
            requestedMaxOutputTokens: 250,
            worstCaseCacheWriteTtl: "12h",
          }),
        );
        assert.strictEqual(dupErr.code, "duplicate_reservation_conflict");

        // Settle step 0 with the exact Astra reference vector (129,600 micro-USD).
        const step0Settlement = {
          kind: "settled" as const,
          responseId: "resp_step_0",
          usage: normalizeOpenAIUsageTokens({
            inputTokens: 12_000,
            cachedInputTokens: 4_000,
            cacheWriteTokens: 7_000,
            cacheWrite30mTokens: 3_000,
            cacheWrite12hTokens: 4_000,
            outputTokens: 250,
            reasoningTokens: 180,
          })!,
        };
        yield* accounting.settle(res0.requestId, step0Settlement);
        // Repeated settle is idempotent and must not double-count.
        yield* accounting.settle(res0.requestId, step0Settlement);

        // Stale policy fingerprint rejected when policy changed.
        const staleFingerprint = formatOpenAIBudgetPolicyFingerprint(
          (yield* settings.getSettings).openaiApiBudget,
        );
        yield* settings.updateSettings({
          openaiApiBudget: { maxOutputTokens: 512 },
        });
        const staleErr = yield* Effect.flip(
          accounting.reserve({
            requestId: step1Id,
            instanceId: INSTANCE_A,
            modelId: astraProfile.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
            expectedPolicyFingerprint: staleFingerprint,
          }),
        );
        assert.strictEqual(staleErr.code, "stale_policy");

        // Step 1 (tool continuation) reserves with fresh policy and settles.
        const res1 = yield* accounting.reserve({
          requestId: step1Id,
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
          attribution: {
            ecProjectId: "proj-tools",
            threadId: "thread-tools",
            agentId: "agent-coder",
            parentThreadId: "thread-lead",
            runAttemptId: "attempt-1",
            logicalStep: 1,
          },
        });
        yield* accounting.settle(res1.requestId, {
          kind: "settled",
          responseId: "resp_step_1",
          usage: normalizeOpenAIUsageTokens({
            inputTokens: 1_000,
            cachedInputTokens: 500,
            outputTokens: 50,
            reasoningTokens: 10,
          })!,
        });

        const attr = yield* accounting.listAttribution({ threadId: "thread-tools" });
        assert.strictEqual(attr.length, 1);
        assert.strictEqual(attr[0]?.ecProjectId, "proj-tools");
        assert.strictEqual(attr[0]?.agentId, "agent-coder");
        assert.strictEqual(attr[0]?.parentThreadId, "thread-lead");
        assert.strictEqual(attr[0]?.inputTokens, 13_000);
        assert.strictEqual(attr[0]?.cachedInputTokens, 4_500);
        assert.strictEqual(attr[0]?.cacheWriteTokens, 7_000);
        assert.strictEqual(attr[0]?.outputTokens, 300);
        assert.strictEqual(attr[0]?.reasoningTokens, 190);
        assert.strictEqual(attr[0]?.settledRequestCount, 2);
        // Step 0 = 129,600; Step 1 = 500*8 + 500*0.4 + 50*40 = 4,000 + 200 + 2,000 = 6,200; total = 135,800.
        assert.strictEqual(attr[0]?.settledCostMicroUsd, 135_800);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 5_000_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 1_024,
            },
          }),
        ),
      ),
  );

  it.effect(
    "holds conservative spend without wedging slots on missing usage, post-dispatch interruption, 5xx, and releases proven-unsent spend-limit errors",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        // 1. Proven-unsent documented spend limit code ahead of insufficient_quota releases both slot and spend.
        for (const [index, code] of OPENAI_DOCUMENTED_SPEND_LIMIT_CODES.entries()) {
          const { transport } = makeLoopbackFetchTransport(({ url }) => {
            if (url.endsWith("/responses/input_tokens")) {
              return { status: 200, body: { object: "response.input_tokens", input_tokens: 100 } };
            }
            return {
              status: 429,
              body: {
                error: {
                  type: "insufficient_quota",
                  code,
                  message: `raw-secret-${code}`,
                },
              },
            };
          });

          const client = yield* createOpenAIClient({
            apiKey: "sk-test-codes",
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

          const err = yield* Effect.flip(
            executeGatedOpenAIResponse({
              client,
              accounting,
              requestId: `req-spend-code-${index}`,
              instanceId: INSTANCE_A,
              params: { model: "gpt-6.2-sol", input: "hi", max_output_tokens: 64 },
            }),
          );
          assert.isTrue(isOpenAISdkError(err));
          if (isOpenAISdkError(err)) {
            assert.strictEqual(err.kind, "spend_limit_reached");
            assert.strictEqual(err.code, code);
          }
        }
        const afterUnsent = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(afterUnsent.totalCommittedMicroUsd, 0);
        assert.strictEqual(afterUnsent.activeConcurrentRequests, 0);

        // 2. Missing usage response retains conservative upper-bound hold and frees concurrency slot.
        const missingUsageTransport = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return { status: 200, body: { object: "response.input_tokens", input_tokens: 100 } };
          }
          return {
            status: 200,
            body: { id: "resp_no_usage", object: "response", status: "completed", output: [] },
          };
        }).transport;
        const missingUsageClient = yield* createOpenAIClient({
          apiKey: "sk-test-missing-usage",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, missingUsageTransport));

        const missingOutcome = yield* executeGatedOpenAIResponse({
          client: missingUsageClient,
          accounting,
          requestId: "req-missing-usage",
          instanceId: INSTANCE_A,
          params: { model: "gpt-6.2-sol", input: "hi", max_output_tokens: 64 },
        });
        assert.strictEqual(missingOutcome.settled, false);

        const afterMissing = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(afterMissing.activeConcurrentRequests, 0);
        assert.strictEqual(afterMissing.unresolvedRequestCount, 1);
        assert.strictEqual(
          afterMissing.unresolvedHoldMicroUsd,
          missingOutcome.reservation.reservedUpperBoundMicroUsd,
        );

        // 3. Post-dispatch fiber interruption retains conservative hold and frees concurrency slot.
        const countOnlyTransport = makeLoopbackFetchTransport(() => ({
          status: 200,
          body: { object: "response.input_tokens", input_tokens: 100 },
        })).transport;
        const interruptClient = yield* createOpenAIClient({
          apiKey: "sk-test-interrupt",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, countOnlyTransport));

        const started = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          withGatedOpenAIGeneration({
            client: interruptClient,
            accounting,
            requestId: "req-interrupted",
            instanceId: INSTANCE_A,
            params: { model: "gpt-6.2-sol", input: "hi", max_output_tokens: 64 },
            dispatch: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        );
        yield* Deferred.await(started);
        const midFlight = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(midFlight.activeConcurrentRequests, 1);

        yield* Fiber.interrupt(fiber);
        const afterInterrupt = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(afterInterrupt.activeConcurrentRequests, 0);
        assert.strictEqual(afterInterrupt.unresolvedRequestCount, 2);
        assert.strictEqual(
          afterInterrupt.unresolvedHoldMicroUsd,
          missingOutcome.reservation.reservedUpperBoundMicroUsd * 2,
        );

        // 4. Ambiguous 500 upstream error retains conservative hold and frees concurrency slot.
        const err500Transport = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return { status: 200, body: { object: "response.input_tokens", input_tokens: 100 } };
          }
          return { status: 500, body: { error: { type: "server_error", message: "boom" } } };
        }).transport;
        const err500Client = yield* createOpenAIClient({
          apiKey: "sk-test-500",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, err500Transport));

        const err500 = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client: err500Client,
            accounting,
            requestId: "req-500-ambiguous",
            instanceId: INSTANCE_A,
            params: { model: "gpt-6.2-sol", input: "hi", max_output_tokens: 64 },
          }),
        );
        assert.isTrue(isOpenAISdkError(err500));
        if (isOpenAISdkError(err500)) {
          assert.strictEqual(err500.kind, "upstream_error");
        }

        const after500 = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(after500.activeConcurrentRequests, 0);
        assert.strictEqual(after500.unresolvedRequestCount, 3);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 1_000_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 1,
              maxOutputTokens: 128,
            },
          }),
        ),
      ),
  );

  it.effect(
    "recovers in-flight reservations across server restarts as unresolved holds without wedging concurrency slots",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const settings = yield* ServerSettings.ServerSettingsService;

        // Boot 1 reserves the single concurrency slot and "crashes" without settling.
        const boot1 = yield* OpenAIAccountingServer.make({ bootId: "boot-1" });
        const crashedRes = yield* boot1.reserve({
          requestId: "req-in-flight-at-crash",
          instanceId: INSTANCE_A,
          modelId: solProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });

        const beforeCrash = yield* boot1.snapshot({ scope: "application" });
        assert.strictEqual(beforeCrash.activeConcurrentRequests, 1);
        assert.strictEqual(
          beforeCrash.activeReservedMicroUsd,
          crashedRes.reservedUpperBoundMicroUsd,
        );

        // Boot 2 starts against the SAME SQLite database.
        const boot2 = yield* OpenAIAccountingServer.make({ bootId: "boot-2" });
        const afterRestart = yield* boot2.snapshot({ scope: "application" });
        assert.strictEqual(afterRestart.activeConcurrentRequests, 0);
        assert.strictEqual(afterRestart.activeReservedMicroUsd, 0);
        assert.strictEqual(afterRestart.unresolvedRequestCount, 1);
        assert.strictEqual(
          afterRestart.unresolvedHoldMicroUsd,
          crashedRes.reservedUpperBoundMicroUsd,
        );

        // The concurrency slot is NOT wedged: a new request fits in the remaining cap.
        const afterRestartRes = yield* boot2.reserve({
          requestId: "req-after-restart",
          instanceId: INSTANCE_B,
          modelId: solProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        assert.strictEqual(afterRestartRes.status, "reserved");

        // Trying to spend the held budget fails: cap is 2x upper bound, so a 3rd request is rejected.
        yield* boot2.settle(afterRestartRes.requestId, {
          kind: "unresolved_hold",
          reason: "timeout",
        });
        const thirdErr = yield* Effect.flip(
          boot2.reserve({
            requestId: "req-blocked-by-restart-hold",
            instanceId: INSTANCE_A,
            modelId: solProfile.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
            worstCaseCacheWriteTtl: "30m",
          }),
        );
        assert.strictEqual(thirdErr.code, "spend_limit_exceeded");

        // Confirm DB row carries server_restart reason and slot_active = 0.
        const [row] = yield* sql<{
          readonly status: string;
          readonly slot_active: number;
          readonly settlement_reason: string | null;
        }>`
          SELECT status, slot_active, settlement_reason
          FROM openai_api_accounting_requests
          WHERE request_id = 'req-in-flight-at-crash'
        `;
        assert.deepStrictEqual(row, {
          status: "unresolved_hold",
          slot_active: 0,
          settlement_reason: "server_restart",
        });
        assert.isDefined(settings);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Sqlite.layerMemory,
            ServerSettings.layerTest({
              openaiApiBudget: {
                // Exactly 2x (1000*2.5 + 100*10 = 3,500) = 7,000 micro-USD.
                monthlySpendLimitMicroUsd: 7_000,
                billingPeriodAnchorDay: 1,
                maxConcurrentRequests: 1,
                maxOutputTokens: 100,
              },
            }),
          ),
        ),
      ),
  );

  it.effect(
    "preserves historical period attribution and old unresolved holds across anchor-day changes and rolls over cleanly across UTC months",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-02-20T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;
        const settings = yield* ServerSettings.ServerSettingsService;
        const sql = yield* SqlClient.SqlClient;

        // Anchor day 31 in Feb 2026 -> period [2026-01-31T00:00:00Z, 2026-02-28T00:00:00Z).
        const settledRes = yield* accounting.reserve({
          requestId: "req-feb-settled",
          instanceId: INSTANCE_A,
          modelId: solProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        assert.strictEqual(settledRes.periodStartAt, "2026-01-31T00:00:00.000Z");
        assert.strictEqual(settledRes.periodEndAt, "2026-02-28T00:00:00.000Z");
        yield* accounting.settle(settledRes.requestId, {
          kind: "settled",
          responseId: "resp_feb_1",
          usage: normalizeOpenAIUsageTokens({ inputTokens: 1_000, outputTokens: 100 })!,
        });

        const holdRes = yield* accounting.reserve({
          requestId: "req-feb-hold",
          instanceId: INSTANCE_A,
          modelId: solProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        yield* accounting.settle(holdRes.requestId, {
          kind: "unresolved_hold",
          reason: "interrupted",
        });

        // Move to Feb 25 and shift anchor day forward from 31 -> 24 (new period [Feb 24, Mar 24)).
        // The Feb 20 hold's original period ended Feb 28 (> Feb 24), so it MUST still count!
        yield* TestClock.adjust(Duration.days(5));
        yield* settings.updateSettings({
          openaiApiBudget: { billingPeriodAnchorDay: 24 },
        });

        const afterAnchorChange = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(afterAnchorChange.periodStartAt, "2026-02-24T00:00:00.000Z");
        assert.strictEqual(afterAnchorChange.periodEndAt, "2026-03-24T00:00:00.000Z");
        // Feb 20 settled spend (1000*2 + 100*10 = 3,000) belongs to [Jan 31, Feb 28) which overlaps [Feb 24, Mar 24).
        assert.strictEqual(afterAnchorChange.settledSpendMicroUsd, 3_000);
        assert.strictEqual(
          afterAnchorChange.unresolvedHoldMicroUsd,
          holdRes.reservedUpperBoundMicroUsd,
        );
        assert.strictEqual(
          afterAnchorChange.totalCommittedMicroUsd,
          3_000 + holdRes.reservedUpperBoundMicroUsd,
        );
        assert.strictEqual(afterAnchorChange.unresolvedRequestCount, 1);

        // Historical row keeps its original period attribution unchanged.
        const [histRow] = yield* sql<{
          readonly period_start_ms: number;
          readonly period_end_ms: number;
        }>`
          SELECT period_start_ms, period_end_ms
          FROM openai_api_accounting_requests
          WHERE request_id = 'req-feb-settled'
        `;
        assert.strictEqual(
          DateTime.formatIso(DateTime.makeUnsafe(histRow!.period_start_ms)),
          "2026-01-31T00:00:00.000Z",
        );
        assert.strictEqual(
          DateTime.formatIso(DateTime.makeUnsafe(histRow!.period_end_ms)),
          "2026-02-28T00:00:00.000Z",
        );

        // Advance into the next UTC period [Mar 24, Apr 24): old Feb hold (hold_until Feb 28 <= Mar 24) rolls off.
        yield* TestClock.setTime(Date.parse("2026-03-25T00:00:00.000Z"));
        const nextPeriod = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(nextPeriod.periodStartAt, "2026-03-24T00:00:00.000Z");
        assert.strictEqual(nextPeriod.periodEndAt, "2026-04-24T00:00:00.000Z");
        assert.strictEqual(nextPeriod.totalCommittedMicroUsd, 0);
        assert.strictEqual(nextPeriod.unresolvedRequestCount, 0);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 100_000,
              billingPeriodAnchorDay: 31,
              maxConcurrentRequests: 2,
              maxOutputTokens: 200,
            },
          }),
        ),
      ),
  );

  it.effect(
    "reserves explicit 30m write premium and nested 12h breakpoint premium before generation",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        const { calls, transport } = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return { status: 200, body: { object: "response.input_tokens", input_tokens: 5_000 } };
          }
          return { status: 500, body: { error: { message: "should never reach /responses" } } };
        });

        const client = yield* createOpenAIClient({
          apiKey: "sk-test-cache-ttl",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        // 5,000 counted input + 100 output on gpt-6.3-astra:
        //   none = 44,000; 30m = 54,000; 12h = 104,000. Actual 4,000 12h writes costs 92,000.
        // Cap is 95,000: MUST reject because nested 12h breakpoint requires 104,000.
        const nested12hErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-nested-12h-under-explicit-30m",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.3-astra",
              max_output_tokens: 100,
              prompt_cache_options: { mode: "explicit", ttl: "30m" },
              input: [
                {
                  role: "user",
                  content: [
                    {
                      type: "input_text",
                      text: "large cached prefix",
                      prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
                    },
                  ],
                },
              ],
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(nested12hErr));
        if (isOpenAIGateError(nested12hErr)) {
          assert.strictEqual(nested12hErr.code, "spend_limit_exceeded");
        }
        assert.isFalse(calls.some((call) => call.url.endsWith("/responses")));

        // Explicit 30m request (without 12h breakpoint) MUST reserve 54,000 (not 44,000).
        const { reservation } = yield* withGatedOpenAIGeneration({
          client,
          accounting,
          requestId: "req-explicit-30m",
          instanceId: INSTANCE_A,
          params: {
            model: "gpt-6.3-astra",
            max_output_tokens: 100,
            prompt_cache_options: { mode: "explicit", ttl: "30m" },
            input: "hello",
          },
          dispatch: (enforcedParams) => {
            assert.strictEqual(enforcedParams.service_tier, "default");
            return Effect.succeed({
              value: "ok",
              responseId: "resp_explicit_30m",
              usage: normalizeOpenAIUsageTokens({ inputTokens: 5_000, outputTokens: 100 })!,
            });
          },
        });
        assert.strictEqual(reservation.reservedUpperBoundMicroUsd, 54_000);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 95_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  it.effect(
    "rejects service_tier=auto, hosted tools, and unpriced controls before any network call",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        const { calls, transport } = makeLoopbackFetchTransport(() => ({
          status: 500,
          body: { error: { message: "must never hit network" } },
        }));
        const client = yield* createOpenAIClient({
          apiKey: "sk-test-preflight-reject",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        const autoTierErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-auto-tier",
            instanceId: INSTANCE_A,
            params: { model: "gpt-6.2-sol", input: "hi", service_tier: "auto" },
          }),
        );
        assert.isTrue(isOpenAIGateError(autoTierErr));
        if (isOpenAIGateError(autoTierErr)) {
          assert.strictEqual(autoTierErr.code, "unsupported_service_tier");
        }

        const webSearchErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-hosted-web-search",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "search the web",
              tools: [{ type: "web_search" }],
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(webSearchErr));
        if (isOpenAIGateError(webSearchErr)) {
          assert.strictEqual(webSearchErr.code, "unsupported_tool");
        }

        const codeInterpErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-hosted-code-interpreter",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "run python",
              tools: [{ type: "code_interpreter", container: { type: "auto" } }],
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(codeInterpErr));
        if (isOpenAIGateError(codeInterpErr)) {
          assert.strictEqual(codeInterpErr.code, "unsupported_tool");
        }

        const backgroundErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-background",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "bg",
              background: true,
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(backgroundErr));
        if (isOpenAIGateError(backgroundErr)) {
          assert.strictEqual(backgroundErr.code, "invalid_request");
        }

        const compactionErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-compaction",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "compact",
              context_management: [{ type: "compaction" }],
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(compactionErr));
        if (isOpenAIGateError(compactionErr)) {
          assert.strictEqual(compactionErr.code, "invalid_request");
        }

        const prewarmErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-prewarm",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "warm",
              prompt_cache_options: { mode: "implicit", ttl: "30m", prewarm: true },
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(prewarmErr));
        if (isOpenAIGateError(prewarmErr)) {
          assert.strictEqual(prewarmErr.code, "invalid_request");
        }

        const hostedChoiceErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-hosted-tool-choice",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: "choose hosted",
              tool_choice: { type: "web_search_preview" },
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(hostedChoiceErr));
        if (isOpenAIGateError(hostedChoiceErr)) {
          assert.strictEqual(hostedChoiceErr.code, "unsupported_tool");
        }

        const smuggledToolsErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-smuggled-additional-tools",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: [
                {
                  type: "additional_tools",
                  role: "developer",
                  tools: [{ type: "web_search" }],
                } as never,
              ],
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(smuggledToolsErr));
        if (isOpenAIGateError(smuggledToolsErr)) {
          assert.strictEqual(smuggledToolsErr.code, "unsupported_tool");
        }

        const compactionTriggerErr = yield* Effect.flip(
          executeGatedOpenAIResponse({
            client,
            accounting,
            requestId: "req-input-compaction-trigger",
            instanceId: INSTANCE_A,
            params: {
              model: "gpt-6.2-sol",
              input: [{ type: "compaction_trigger" }],
            },
          }),
        );
        assert.isTrue(isOpenAIGateError(compactionTriggerErr));
        if (isOpenAIGateError(compactionTriggerErr)) {
          assert.strictEqual(compactionTriggerErr.code, "invalid_request");
        }

        assert.strictEqual(calls.length, 0);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 1_000_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 200,
            },
          }),
        ),
      ),
  );

  it.effect("prechecks exhausted budget before sending user content to inputTokens.count", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
      const accounting = yield* OpenAIAccounting;

      // Exhaust the entire 3,500 micro-USD cap with a hold.
      const first = yield* accounting.reserve({
        requestId: "req-exhaust-cap",
        instanceId: INSTANCE_A,
        modelId: solProfile.id,
        countedInputTokens: 1_000,
        requestedMaxOutputTokens: 100,
        worstCaseCacheWriteTtl: "30m",
      });
      yield* accounting.settle(first.requestId, {
        kind: "unresolved_hold",
        reason: "timeout",
      });

      const { calls, transport } = makeLoopbackFetchTransport(() => ({
        status: 500,
        body: { error: { message: "must not send user input when exhausted" } },
      }));
      const client = yield* createOpenAIClient({
        apiKey: "sk-test-exhausted-precheck",
        target: {},
      }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

      const err = yield* Effect.flip(
        executeGatedOpenAIResponse({
          client,
          accounting,
          requestId: "req-after-exhausted",
          instanceId: INSTANCE_A,
          params: { model: "gpt-6.2-sol", input: "sensitive user prompt" },
        }),
      );
      assert.isTrue(isOpenAIGateError(err));
      if (isOpenAIGateError(err)) {
        assert.strictEqual(err.code, "spend_limit_exceeded");
      }
      assert.strictEqual(calls.length, 0);
    }).pipe(
      Effect.provide(
        makeAccountingLayer({
          openaiApiBudget: {
            monthlySpendLimitMicroUsd: 3_500,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 100,
          },
        }),
      ),
    ),
  );

  it.effect(
    "falls back to conservative hold and frees concurrency slot without resending paid call on transient primary settlement failure",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const realAccounting = yield* OpenAIAccounting;

        let settleAttempts = 0;
        const flakyAccounting = {
          ...realAccounting,
          settle: (id: string, outcome: Parameters<typeof realAccounting.settle>[1]) => {
            settleAttempts += 1;
            if (settleAttempts === 1 && outcome.kind === "settled") {
              return Effect.fail(
                new OpenAIGateError({
                  code: "accounting_unavailable",
                  detail: "transient SQLite lock",
                }),
              );
            }
            return realAccounting.settle(id, outcome);
          },
        };

        const { transport } = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return { status: 200, body: { object: "response.input_tokens", input_tokens: 100 } };
          }
          return { status: 500, body: { error: { message: "unexpected" } } };
        });
        const client = yield* createOpenAIClient({
          apiKey: "sk-test-flaky-settle",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        let dispatchCount = 0;
        const outcome = yield* withGatedOpenAIGeneration({
          client,
          accounting: flakyAccounting,
          requestId: "req-flaky-settle",
          instanceId: INSTANCE_A,
          params: { model: "gpt-6.2-sol", input: "paid call", max_output_tokens: 64 },
          dispatch: () =>
            Effect.sync(() => {
              dispatchCount += 1;
              return {
                value: "paid-response-body",
                responseId: "resp_flaky_1",
                usage: normalizeOpenAIUsageTokens({ inputTokens: 100, outputTokens: 20 })!,
              };
            }),
        });

        assert.strictEqual(dispatchCount, 1);
        assert.strictEqual(outcome.result, "paid-response-body");
        assert.strictEqual(outcome.settled, false);
        assert.strictEqual(settleAttempts, 2);

        const snap = yield* realAccounting.snapshot({ scope: "application" });
        assert.strictEqual(snap.activeConcurrentRequests, 0);
        assert.strictEqual(snap.unresolvedRequestCount, 1);
        assert.strictEqual(
          snap.unresolvedHoldMicroUsd,
          outcome.reservation.reservedUpperBoundMicroUsd,
        );
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 100_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 1,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  it.effect(
    "protects the server reserve boundary by resolving verified catalog rates and rejecting unknown models, over-window inputs, and invalid TTLs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        const unknownModelErr = yield* Effect.flip(
          accounting.reserve({
            requestId: "req-unknown-model",
            instanceId: INSTANCE_A,
            modelId: "gpt-unlisted-custom",
            countedInputTokens: 100,
            requestedMaxOutputTokens: 64,
          }),
        );
        assert.strictEqual(unknownModelErr.code, "unknown_model_pricing");

        const overWindowErr = yield* Effect.flip(
          accounting.reserve({
            requestId: "req-over-window",
            instanceId: INSTANCE_A,
            modelId: "gpt-5.4-mini",
            countedInputTokens: 400_001,
            requestedMaxOutputTokens: 64,
          }),
        );
        assert.strictEqual(overWindowErr.code, "context_window_exceeded");

        const invalidTtlErr = yield* Effect.flip(
          accounting.reserve({
            requestId: "req-invalid-ttl",
            instanceId: INSTANCE_A,
            modelId: solProfile.id,
            countedInputTokens: 100,
            requestedMaxOutputTokens: 64,
            worstCaseCacheWriteTtl: "none" as never,
          }),
        );
        assert.strictEqual(invalidTtlErr.code, "invalid_request");

        // Verified catalog rates are resolved strictly server-side even if caller passes extra fields.
        const reserved = yield* accounting.reserve({
          requestId: "req-server-catalog-rates",
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
          ...({
            rateSnapshot: { ...astraRates, inputMicroUsdPer1M: 0, outputMicroUsdPer1M: 0 },
          } as object),
        });
        assert.strictEqual(reserved.reservedUpperBoundMicroUsd, 14_000);
        assert.strictEqual(reserved.rateSnapshot.inputMicroUsdPer1M, astraRates.inputMicroUsdPer1M);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 100_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  it.effect(
    "flushes pending conservative holds after transient SQLite settlement outages once storage recovers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const baseSql = yield* SqlClient.SqlClient;
        let failTransactions = false;
        const flakySql = new Proxy(baseSql, {
          get(target, prop, receiver) {
            if (prop === "withTransaction") {
              return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                failTransactions
                  ? Effect.fail(new Error("SQLITE_BUSY: database is locked") as unknown as E)
                  : target.withTransaction(effect);
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        const accounting = yield* OpenAIAccountingServer.make({
          bootId: "boot-recovery-test",
        }).pipe(Effect.provideService(SqlClient.SqlClient, flakySql));

        const res1 = yield* accounting.reserve({
          requestId: "req-transient-db-outage",
          instanceId: INSTANCE_A,
          modelId: solProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });

        // Simulate complete DB write outage during settlement.
        failTransactions = true;
        const settleErr = yield* Effect.flip(
          accounting.settle(res1.requestId, {
            kind: "settled",
            responseId: "resp_during_outage",
            usage: normalizeOpenAIUsageTokens({ inputTokens: 1_000, outputTokens: 20 })!,
          }),
        );
        assert.strictEqual(settleErr.code, "accounting_unavailable");

        // Storage recovers: next reserve MUST flush the conservative hold and free the single slot.
        failTransactions = false;
        const res2 = yield* accounting.reserve({
          requestId: "req-after-db-recovery",
          instanceId: INSTANCE_A,
          modelId: solProfile.id,
          countedInputTokens: 1_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        assert.strictEqual(res2.status, "reserved");

        const snap = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(snap.activeConcurrentRequests, 1);
        assert.strictEqual(snap.unresolvedRequestCount, 1);
        assert.strictEqual(snap.unresolvedHoldMicroUsd, res1.reservedUpperBoundMicroUsd);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Sqlite.layerMemory,
            ServerSettings.layerTest({
              openaiApiBudget: {
                monthlySpendLimitMicroUsd: 100_000,
                billingPeriodAnchorDay: 1,
                maxConcurrentRequests: 1,
                maxOutputTokens: 100,
              },
            }),
          ),
        ),
      ),
  );

  it.effect(
    "settles unlabelled cache writes at the reservation's 30m max TTL at an exact cap boundary without exceeding the reservation",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        const { transport } = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return { status: 200, body: { object: "response.input_tokens", input_tokens: 5_000 } };
          }
          return {
            status: 200,
            body: {
              id: "resp_unlabelled_30m_exact_cap",
              object: "response",
              status: "completed",
              model: "gpt-6.3-astra",
              output: [],
              usage: {
                input_tokens: 5_000,
                input_tokens_details: {
                  cached_tokens: 0,
                  cache_write_tokens: 4_000,
                },
                output_tokens: 100,
                output_tokens_details: { reasoning_tokens: 0 },
                total_tokens: 5_100,
              },
            },
          };
        });

        const client = yield* createOpenAIClient({
          apiKey: "sk-test-unlabelled-30m-exact-cap",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        // 5,000 counted input + 100 max output on gpt-6.3-astra at 30m reserves exactly 54,000 micro-USD.
        // 4,000 unlabelled cache writes on a 30m-only request must settle at 30m (52,000 <= 54,000), not 12h (92,000).
        const { reservation, settled, usage } = yield* executeGatedOpenAIResponse({
          client,
          accounting,
          requestId: "req-unlabelled-30m-exact-cap",
          instanceId: INSTANCE_A,
          params: {
            model: "gpt-6.3-astra",
            max_output_tokens: 100,
            prompt_cache_options: { mode: "explicit", ttl: "30m" },
            input: "hello",
          },
        });

        assert.strictEqual(settled, true);
        assert.strictEqual(reservation.worstCaseCacheWriteTtl, "30m");
        assert.strictEqual(reservation.reservedUpperBoundMicroUsd, 54_000);
        assert.strictEqual(usage?.cacheWrite30mTokens, 4_000);
        assert.strictEqual(usage?.cacheWrite12hTokens, 0);

        const snap = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(snap.settledSpendMicroUsd, 52_000);
        assert.isAtMost(snap.settledSpendMicroUsd, reservation.reservedUpperBoundMicroUsd);
        assert.isAtMost(snap.totalCommittedMicroUsd, snap.monthlySpendLimitMicroUsd);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 54_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 1,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  it.effect(
    "uses reservation TTL for unlabelled writes in streaming fallback holds and direct settle while preserving known higher charges",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        const { transport } = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return { status: 200, body: { object: "response.input_tokens", input_tokens: 5_000 } };
          }
          return { status: 500, body: { error: { message: "unused" } } };
        });

        const client = yield* createOpenAIClient({
          apiKey: "sk-test-streaming-hold-ttl",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        // 1. Streaming-style incomplete response with raw SDK ResponseUsage containing unlabelled writes:
        // fallback hold must stay at 54,000 (not jump to 92,000 via 12h fallback).
        const incompleteOutcome = yield* withGatedOpenAIGeneration({
          client,
          accounting,
          requestId: "req-stream-incomplete-30m-unlabelled",
          instanceId: INSTANCE_A,
          params: {
            model: "gpt-6.3-astra",
            max_output_tokens: 100,
            prompt_cache_options: { mode: "explicit", ttl: "30m" },
            input: "stream me",
          },
          dispatch: (_enforcedParams, reservation) => {
            assert.strictEqual(reservation.worstCaseCacheWriteTtl, "30m");
            return Effect.succeed({
              value: "partial",
              responseId: "resp_stream_incomplete_1",
              incomplete: true,
              usage: {
                input_tokens: 5_000,
                input_tokens_details: {
                  cached_tokens: 0,
                  cache_write_tokens: 4_000,
                },
                output_tokens: 100,
                output_tokens_details: { reasoning_tokens: 0 },
                total_tokens: 5_100,
              },
            });
          },
        });
        assert.strictEqual(incompleteOutcome.settled, false);
        assert.strictEqual(incompleteOutcome.usage?.cacheWrite30mTokens, 4_000);
        assert.strictEqual(incompleteOutcome.usage?.cacheWrite12hTokens, 0);

        const afterIncomplete = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(afterIncomplete.activeConcurrentRequests, 0);
        assert.strictEqual(afterIncomplete.unresolvedHoldMicroUsd, 54_000);

        // 2. Direct accounting.settle with raw unlabelled OpenAIUsageTokensInput uses stored 30m TTL.
        const directRes = yield* accounting.reserve({
          requestId: "req-direct-settle-30m-unlabelled",
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          countedInputTokens: 5_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        yield* accounting.settle(directRes.requestId, {
          kind: "settled",
          responseId: "resp_direct_30m_unlabelled",
          usage: {
            inputTokens: 5_000,
            cacheWriteTokens: 4_000,
            outputTokens: 100,
          },
        });
        const afterDirect = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(afterDirect.settledSpendMicroUsd, 52_000);

        // 3. Explicit known 12h writes or higher upstream counts are never capped or suppressed.
        const knownChargeRes = yield* accounting.reserve({
          requestId: "req-preserve-explicit-12h",
          instanceId: INSTANCE_A,
          modelId: astraProfile.id,
          countedInputTokens: 5_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        yield* accounting.settle(knownChargeRes.requestId, {
          kind: "settled",
          responseId: "resp_explicit_12h_preserved",
          usage: {
            inputTokens: 5_000,
            cacheWriteTokens: 4_000,
            cacheWrite12hTokens: 4_000,
            outputTokens: 100,
          },
        });
        const afterKnown = yield* accounting.snapshot({ scope: "application" });
        // 52,000 + 92,000 = 144,000 micro-USD (explicit 12h charge preserved in full).
        assert.strictEqual(afterKnown.settledSpendMicroUsd, 144_000);

        // 4. If upstream bills higher input_tokens crossing the 272k long-context threshold,
        // settlement records the full actual estimated long-context cost without capping it.
        const thresholdRes = yield* accounting.reserve({
          requestId: "req-threshold-count-drift",
          instanceId: INSTANCE_A,
          modelId: lunaProfile.id,
          countedInputTokens: 272_000,
          requestedMaxOutputTokens: 100,
          worstCaseCacheWriteTtl: "30m",
        });
        // Short-context 30m upper bound on gpt-6-luna: 272,000 * 0.125 + 100 * 0.5 = 34,050.
        assert.strictEqual(thresholdRes.reservedUpperBoundMicroUsd, 34_050);
        yield* accounting.settle(thresholdRes.requestId, {
          kind: "settled",
          responseId: "resp_threshold_drift",
          usage: {
            inputTokens: 272_001,
            outputTokens: 100,
          },
        });
        const afterDrift = yield* accounting.snapshot({ scope: "application" });
        // Long-context actual on gpt-6-luna: ceil(272,001 * 0.2 + 100 * 0.75) = ceil(54,475.2) = 54,476.
        assert.strictEqual(afterDrift.settledSpendMicroUsd, 144_000 + 54_476);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 300_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  it.effect(
    "gates stateless function_call and function_call_output continuations with store=false and no previous_response_id",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
        const accounting = yield* OpenAIAccounting;

        let step = 0;
        const { calls, transport } = makeLoopbackFetchTransport(({ url }) => {
          if (url.endsWith("/responses/input_tokens")) {
            return {
              status: 200,
              body: {
                object: "response.input_tokens",
                input_tokens: step === 0 ? 1_000 : 1_400,
              },
            };
          }
          if (url.endsWith("/responses")) {
            const currentStep = step++;
            return {
              status: 200,
              body: {
                id: currentStep === 0 ? "resp_stateless_step_0" : "resp_stateless_step_1",
                object: "response",
                status: "completed",
                model: "gpt-6.2-sol",
                output:
                  currentStep === 0
                    ? [
                        {
                          type: "function_call",
                          id: "fc_1",
                          call_id: "call_read_1",
                          name: "read_file",
                          arguments: JSON.stringify({ path: "README.md" }),
                          status: "completed",
                        },
                      ]
                    : [
                        {
                          type: "message",
                          id: "msg_1",
                          role: "assistant",
                          status: "completed",
                          content: [{ type: "output_text", text: "Done.", annotations: [] }],
                        },
                      ],
                usage: {
                  input_tokens: currentStep === 0 ? 1_000 : 1_400,
                  input_tokens_details: {
                    cached_tokens: currentStep === 0 ? 0 : 800,
                    cache_write_tokens: currentStep === 0 ? 800 : 200,
                  },
                  output_tokens: currentStep === 0 ? 40 : 60,
                  output_tokens_details: { reasoning_tokens: 10 },
                  total_tokens: currentStep === 0 ? 1_040 : 1_460,
                },
              },
            };
          }
          return { status: 404, body: { error: { message: "unexpected" } } };
        });

        const client = yield* createOpenAIClient({
          apiKey: "sk-test-stateless-fc",
          target: {},
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        const tools = [
          {
            type: "function" as const,
            name: "read_file",
            description: "Read a workspace file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
              additionalProperties: false,
            },
            strict: true,
          },
        ];

        const step0 = yield* executeGatedOpenAIResponse({
          client,
          accounting,
          requestId: makeOpenAIRequestId({
            threadId: "thread-stateless",
            runAttemptId: "att-1",
            logicalStep: 0,
          }),
          instanceId: INSTANCE_A,
          params: {
            model: "gpt-6.2-sol",
            store: false,
            max_output_tokens: 100,
            tools,
            tool_choice: "auto",
            input: [{ role: "user", content: "Read README.md" }],
          },
          attribution: {
            ecProjectId: "proj-stateless",
            threadId: "thread-stateless",
            agentId: "agent-stateless",
            runAttemptId: "att-1",
            logicalStep: 0,
          },
        });
        assert.strictEqual(step0.settled, true);
        assert.strictEqual(step0.usage?.cacheWrite30mTokens, 800);
        assert.strictEqual(step0.usage?.cacheWrite12hTokens, 0);

        const step1 = yield* withGatedOpenAIGeneration({
          client,
          accounting,
          requestId: makeOpenAIRequestId({
            threadId: "thread-stateless",
            runAttemptId: "att-1",
            logicalStep: 1,
          }),
          instanceId: INSTANCE_A,
          params: {
            model: "gpt-6.2-sol",
            store: false,
            max_output_tokens: 100,
            tools,
            tool_choice: "auto",
            input: [
              { role: "user", content: "Read README.md" },
              {
                type: "function_call",
                call_id: "call_read_1",
                name: "read_file",
                arguments: JSON.stringify({ path: "README.md" }),
              },
              {
                type: "function_call_output",
                call_id: "call_read_1",
                output: "# Egress Code",
              },
            ],
          },
          attribution: {
            ecProjectId: "proj-stateless",
            threadId: "thread-stateless",
            agentId: "agent-stateless",
            runAttemptId: "att-1",
            logicalStep: 1,
          },
          dispatch: (enforcedParams) =>
            Effect.tryPromise({
              try: (signal) =>
                client.responses.create({ ...enforcedParams, stream: false }, { signal }),
              catch: classifyOpenAISdkError,
            }).pipe(
              Effect.map((response) => ({
                value: response,
                responseId: response.id,
                usage: response.usage ?? null,
              })),
            ),
        });
        assert.strictEqual(step1.settled, true);
        assert.strictEqual(step1.usage?.cacheWrite30mTokens, 200);
        assert.strictEqual(step1.usage?.cacheWrite12hTokens, 0);

        const step1CountCall = calls.filter((call) =>
          call.url.endsWith("/responses/input_tokens"),
        )[1];
        const step1ResponseCall = calls.filter((call) => call.url.endsWith("/responses"))[1];
        assert.isDefined(step1CountCall?.body);
        assert.isDefined(step1ResponseCall?.body);
        assert.strictEqual(step1ResponseCall?.body?.["store"], false);
        assert.strictEqual(step1ResponseCall?.body?.["service_tier"], "default");
        assert.isUndefined(step1ResponseCall?.body?.["previous_response_id"]);
        assert.isUndefined(step1ResponseCall?.body?.["conversation"]);
        const sentInput = step1ResponseCall?.body?.["input"] as ReadonlyArray<
          Record<string, unknown>
        >;
        assert.deepStrictEqual(
          sentInput.map((item) => item["type"] ?? item["role"]),
          ["user", "function_call", "function_call_output"],
        );

        const snap = yield* accounting.snapshot({ scope: "application" });
        assert.strictEqual(snap.activeConcurrentRequests, 0);
        assert.strictEqual(snap.unresolvedRequestCount, 0);

        const attribution = yield* accounting.listAttribution({ threadId: "thread-stateless" });
        assert.strictEqual(attribution.length, 1);
        assert.strictEqual(attribution[0]?.settledRequestCount, 2);
        assert.strictEqual(attribution[0]?.inputTokens, 2_400);
        assert.strictEqual(attribution[0]?.cachedInputTokens, 800);
        assert.strictEqual(attribution[0]?.cacheWriteTokens, 1_000);
        assert.strictEqual(attribution[0]?.outputTokens, 100);
      }).pipe(
        Effect.provide(
          makeAccountingLayer({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 100_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 1,
              maxOutputTokens: 100,
            },
          }),
        ),
      ),
  );

  function makeReactiveSettingsLayer(
    settingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0],
  ) {
    return Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const base = yield* ServerSettings.ServerSettingsService;
        const changes = yield* Effect.acquireRelease(
          PubSub.unbounded<ServerSettingsContract>(),
          PubSub.shutdown,
        );
        return {
          ...base,
          updateSettings: (patch) =>
            base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
          updateProviderInstance: (mutation, patch) =>
            base
              .updateProviderInstance(mutation, patch)
              .pipe(Effect.tap((next) => PubSub.publish(changes, next))),
          get streamChanges() {
            return Stream.fromPubSub(changes);
          },
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        } satisfies ServerSettings.ServerSettingsService["Service"];
      }),
    ).pipe(Layer.provide(ServerSettings.layerTest(settingsOverrides)));
  }

  it.effect(
    "publishes coalesced budgetChanges on policy change, reservation, settlement, release, unresolved hold, and UTC rollover without emitting on failed or no-op calls",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-31T23:59:50.000Z"));
          const accounting = yield* OpenAIAccounting;
          const settings = yield* ServerSettings.ServerSettingsService;
          assert.isDefined(accounting.budgetChanges);

          const initial = yield* accounting.snapshot({ scope: "application" });
          assert.strictEqual(initial.blockedByZeroCap, true);

          const eventsA = yield* Queue.unbounded<OpenAISpendSnapshot>();
          const eventsB = yield* Queue.unbounded<OpenAISpendSnapshot>();
          const subScopeA = yield* Scope.make();
          const subScopeB = yield* Scope.make();

          yield* accounting.budgetChanges!.pipe(
            Stream.runForEach((snap) => Queue.offer(eventsA, snap).pipe(Effect.asVoid)),
            Effect.forkIn(subScopeA, { startImmediately: true }),
          );
          yield* accounting.budgetChanges!.pipe(
            Stream.runForEach((snap) => Queue.offer(eventsB, snap).pipe(Effect.asVoid)),
            Effect.forkIn(subScopeB, { startImmediately: true }),
          );

          const initialSeedA = yield* Queue.take(eventsA);
          const initialSeedB = yield* Queue.take(eventsB);
          assert.strictEqual(initialSeedA.blockedByZeroCap, true);
          assert.strictEqual(initialSeedB.blockedByZeroCap, true);

          // 1. Rejected zero-cap reserve MUST NOT emit.
          const zeroCapErr = yield* Effect.flip(
            accounting.reserve({
              requestId: "req-blocked-zero-cap",
              instanceId: INSTANCE_A,
              modelId: solProfile.id,
              countedInputTokens: 100,
              requestedMaxOutputTokens: 50,
            }),
          );
          assert.strictEqual(zeroCapErr.code, "budget_unconfigured_zero_cap");
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Queue.size(eventsA), 0);

          // 2. Unrelated settings change MUST NOT emit.
          yield* settings.updateSettings({ responseStreamingMode: "turn" });
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Queue.size(eventsA), 0);

          // 3. Raising the monthly spend cap emits to both subscribers.
          yield* settings.updateSettings({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: 50_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 100,
            },
          });
          const capEventA = yield* Queue.take(eventsA);
          const capEventB = yield* Queue.take(eventsB);
          assert.strictEqual(capEventA.monthlySpendLimitMicroUsd, 50_000);
          assert.strictEqual(capEventA.blockedByZeroCap, false);
          assert.strictEqual(capEventB.monthlySpendLimitMicroUsd, 50_000);

          // 4. Committed reservation emits activeReservedMicroUsd & concurrency slot.
          const res1 = yield* accounting.reserve({
            requestId: "req-live-1",
            instanceId: INSTANCE_A,
            modelId: solProfile.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
            worstCaseCacheWriteTtl: "30m",
          });
          const reserveEventA = yield* Queue.take(eventsA);
          const reserveEventB = yield* Queue.take(eventsB);
          assert.strictEqual(reserveEventA.activeReservedMicroUsd, res1.reservedUpperBoundMicroUsd);
          assert.strictEqual(reserveEventA.activeConcurrentRequests, 1);
          assert.strictEqual(reserveEventB.activeReservedMicroUsd, res1.reservedUpperBoundMicroUsd);

          // 5. Committed settlement moves spend from reserved to settled and frees slot.
          yield* accounting.settle(res1.requestId, {
            kind: "settled",
            responseId: "resp-live-1",
            usage: normalizeOpenAIUsageTokens({ inputTokens: 1_000, outputTokens: 20 })!,
          });
          const settleEventA = yield* Queue.take(eventsA);
          const settleEventB = yield* Queue.take(eventsB);
          assert.strictEqual(settleEventA.activeReservedMicroUsd, 0);
          assert.strictEqual(settleEventA.activeConcurrentRequests, 0);
          assert.isAbove(settleEventA.settledSpendMicroUsd, 0);
          assert.strictEqual(settleEventB.settledSpendMicroUsd, settleEventA.settledSpendMicroUsd);

          // Idempotent re-settle MUST NOT emit a duplicate change.
          yield* accounting.settle(res1.requestId, {
            kind: "settled",
            responseId: "resp-live-1",
            usage: normalizeOpenAIUsageTokens({ inputTokens: 1_000, outputTokens: 20 })!,
          });
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Queue.size(eventsA), 0);

          // 6. Release unsent frees reserved spend and slot.
          const res2 = yield* accounting.reserve({
            requestId: "req-live-release",
            instanceId: INSTANCE_B,
            modelId: solProfile.id,
            countedInputTokens: 500,
            requestedMaxOutputTokens: 50,
            worstCaseCacheWriteTtl: "30m",
          });
          const reserve2Event = yield* Queue.take(eventsA);
          yield* Queue.take(eventsB);
          assert.strictEqual(reserve2Event.activeConcurrentRequests, 1);

          yield* accounting.settle(res2.requestId, {
            kind: "released_unsent",
            reason: "upstream_spend_limit",
          });
          const releaseEvent = yield* Queue.take(eventsA);
          yield* Queue.take(eventsB);
          assert.strictEqual(releaseEvent.activeReservedMicroUsd, 0);
          assert.strictEqual(releaseEvent.activeConcurrentRequests, 0);
          assert.strictEqual(releaseEvent.settledSpendMicroUsd, settleEventA.settledSpendMicroUsd);

          // 7. Unresolved hold records hold_micro_usd and frees slot.
          const res3 = yield* accounting.reserve({
            requestId: "req-live-hold",
            instanceId: INSTANCE_A,
            modelId: solProfile.id,
            countedInputTokens: 500,
            requestedMaxOutputTokens: 50,
            worstCaseCacheWriteTtl: "30m",
          });
          yield* Queue.take(eventsA);
          yield* Queue.take(eventsB);

          yield* accounting.settle(res3.requestId, {
            kind: "unresolved_hold",
            reason: "interrupted",
          });
          const holdEvent = yield* Queue.take(eventsA);
          yield* Queue.take(eventsB);
          assert.strictEqual(holdEvent.activeConcurrentRequests, 0);
          assert.strictEqual(holdEvent.unresolvedRequestCount, 1);
          assert.strictEqual(holdEvent.unresolvedHoldMicroUsd, res3.reservedUpperBoundMicroUsd);

          // 8. UTC billing period rollover (Dec 31 23:59:50Z + 10s -> Jan 1 00:00:00Z) resets spend and hold.
          yield* TestClock.adjust(Duration.seconds(10));
          const rolloverA = yield* Queue.take(eventsA);
          const rolloverB = yield* Queue.take(eventsB);
          assert.strictEqual(rolloverA.periodStartAt, "2027-01-01T00:00:00.000Z");
          assert.strictEqual(rolloverA.periodEndAt, "2027-02-01T00:00:00.000Z");
          assert.strictEqual(rolloverA.settledSpendMicroUsd, 0);
          assert.strictEqual(rolloverA.unresolvedHoldMicroUsd, 0);
          assert.strictEqual(rolloverA.remainingMicroUsd, 50_000);
          assert.strictEqual(rolloverB.periodStartAt, "2027-01-01T00:00:00.000Z");

          // 9. Closing all subscribers tears down cleanly without leaks.
          yield* Scope.close(subScopeA, Exit.void);
          yield* Scope.close(subScopeB, Exit.void);
        }),
      ).pipe(
        Effect.provide(
          OpenAIAccountingServer.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(Sqlite.layerMemory, makeReactiveSettingsLayer())),
          ),
        ),
      ),
  );

  it.effect(
    "emits budgetChanges only after a transient settlement outage flushes and commits on storage recovery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
          const baseSql = yield* SqlClient.SqlClient;
          let failTransactions = false;
          const flakySql = new Proxy(baseSql, {
            get(target, prop, receiver) {
              if (prop === "withTransaction") {
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  failTransactions
                    ? Effect.fail(new Error("SQLITE_BUSY: database is locked") as unknown as E)
                    : target.withTransaction(effect);
              }
              return Reflect.get(target, prop, receiver);
            },
          });

          const accounting = yield* OpenAIAccountingServer.make({
            bootId: "boot-live-recovery",
          }).pipe(Effect.provideService(SqlClient.SqlClient, flakySql));

          const events = yield* Queue.unbounded<OpenAISpendSnapshot>();
          yield* accounting.budgetChanges!.pipe(
            Stream.runForEach((snap) => Queue.offer(events, snap).pipe(Effect.asVoid)),
            Effect.forkScoped({ startImmediately: true }),
          );
          const initialSeed = yield* Queue.take(events);
          assert.strictEqual(initialSeed.activeConcurrentRequests, 0);

          const res = yield* accounting.reserve({
            requestId: "req-recovery-stream",
            instanceId: INSTANCE_A,
            modelId: solProfile.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
            worstCaseCacheWriteTtl: "30m",
          });
          const reserved = yield* Queue.take(events);
          assert.strictEqual(reserved.activeConcurrentRequests, 1);

          // Failed settlement during outage must NOT emit.
          failTransactions = true;
          const err = yield* Effect.flip(
            accounting.settle(res.requestId, {
              kind: "settled",
              responseId: "resp-outage-stream",
              usage: normalizeOpenAIUsageTokens({ inputTokens: 1_000, outputTokens: 20 })!,
            }),
          );
          assert.strictEqual(err.code, "accounting_unavailable");
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Queue.size(events), 0);

          // Once storage recovers, flushing the pending hold via snapshot commits and emits!
          failTransactions = false;
          const recoveredSnap = yield* accounting.snapshot({ scope: "application" });
          assert.strictEqual(recoveredSnap.activeConcurrentRequests, 0);
          assert.strictEqual(recoveredSnap.unresolvedRequestCount, 1);

          const recoveredEvent = yield* Queue.take(events);
          assert.strictEqual(recoveredEvent.activeConcurrentRequests, 0);
          assert.strictEqual(recoveredEvent.unresolvedRequestCount, 1);
          assert.strictEqual(recoveredEvent.unresolvedHoldMicroUsd, res.reservedUpperBoundMicroUsd);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Sqlite.layerMemory,
            makeReactiveSettingsLayer({
              openaiApiBudget: {
                monthlySpendLimitMicroUsd: 100_000,
                billingPeriodAnchorDay: 1,
                maxConcurrentRequests: 1,
                maxOutputTokens: 100,
              },
            }),
          ),
        ),
      ),
  );

  it.effect.each([1, 2] as const)(
    "delivers latest committed reservation to first and late OpenAIDriver subscribers when a reservation commits during startup snapshot read %i",
    (triggerRead) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
          const host = yield* ProviderHost.ProviderHost;
          const instanceAId = ProviderInstanceId.make("openai");
          const instanceBId = ProviderInstanceId.make("openai_peer");

          for (const [instanceId, apiKey] of [
            [instanceAId, "sk-startup-race-a"],
            [instanceBId, "sk-startup-race-b"],
          ] as const) {
            const store = yield* host.credentials("openai", instanceId);
            yield* store.set(
              new TextEncoder().encode(
                JSON.stringify({
                  version: 1,
                  apiKey,
                  verifiedAt: "2026-12-15T12:00:00.000Z",
                }),
              ),
            );
          }

          const realAccounting = yield* OpenAIAccounting;
          let snapshotReads = 0;
          let reservedMicroUsd = 0;
          let awaitInstanceAUpdated: Effect.Effect<void> | undefined;

          const wrappedAccounting: OpenAIAccountingService = {
            ...realAccounting,
            snapshot: (scope) =>
              Effect.gen(function* () {
                snapshotReads += 1;
                const oldRead = yield* realAccounting.snapshot(scope);
                if (snapshotReads === triggerRead) {
                  const reservation = yield* realAccounting
                    .reserve({
                      requestId: `req-startup-read-${triggerRead}`,
                      instanceId: instanceBId,
                      modelId: lunaProfile.id,
                      countedInputTokens: 1_000,
                      requestedMaxOutputTokens: 512,
                    })
                    .pipe(Effect.orDie);
                  reservedMicroUsd = reservation.reservedUpperBoundMicroUsd;
                  if (triggerRead === 2 && awaitInstanceAUpdated !== undefined) {
                    yield* awaitInstanceAUpdated;
                  }
                }
                return oldRead;
              }),
          };

          let modelProbeCalls = 0;
          const transport = {
            fetch: (async () => {
              modelProbeCalls += 1;
              return new Response(
                JSON.stringify({
                  object: "list",
                  data: [
                    {
                      id: lunaProfile.id,
                      object: "model",
                      created: 1790000000,
                      owned_by: "openai",
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }) as typeof globalThis.fetch,
          };

          const driver = makeOpenAIDriver();
          const createDriverInstance = (instanceId: ProviderInstanceId, displayName: string) =>
            driver
              .create({
                instanceId,
                displayName,
                enabled: true,
                environment: [],
                config: { enabled: true, organizationId: "", projectId: "" },
              })
              .pipe(
                Effect.provideService(OpenAIAccounting, wrappedAccounting),
                Effect.provideService(OpenAISdkTestTransport, transport),
              );

          const awaitAuthenticated = (instance: {
            readonly snapshot: {
              readonly getSnapshot: Effect.Effect<ServerProvider>;
              readonly streamChanges: Stream.Stream<ServerProvider>;
            };
          }) =>
            Effect.gen(function* () {
              const current = yield* instance.snapshot.getSnapshot;
              if (current.auth.status === "authenticated") return current;
              const pull = yield* Stream.toPull(
                instance.snapshot.streamChanges.pipe(
                  Stream.filter((snap) => snap.auth.status === "authenticated"),
                ),
              );
              const recheck = yield* instance.snapshot.getSnapshot;
              if (recheck.auth.status === "authenticated") return recheck;
              const chunk = yield* pull;
              return chunk[chunk.length - 1]!;
            });

          const instanceA = yield* createDriverInstance(instanceAId, "OpenAI A");
          yield* awaitAuthenticated(instanceA);

          const instanceAUpdatedPull = yield* Stream.toPull(
            instanceA.snapshot.streamChanges.pipe(
              Stream.filter(
                (snap) => (snap.usageLimits?.localBudget?.activeReservedMicroUsd ?? 0) > 0,
              ),
            ),
          );
          awaitInstanceAUpdated = Effect.gen(function* () {
            const current = yield* instanceA.snapshot.getSnapshot;
            if ((current.usageLimits?.localBudget?.activeReservedMicroUsd ?? 0) > 0) {
              return;
            }
            yield* instanceAUpdatedPull.pipe(Effect.ignore);
          });

          const instanceB = yield* createDriverInstance(instanceBId, "OpenAI Peer");
          yield* awaitAuthenticated(instanceB);

          // Allow any seeded budget stream delivery to flush onto both instances.
          for (let i = 0; i < 6; i += 1) {
            yield* Effect.yieldNow;
          }

          const ledgerSnap = yield* realAccounting.snapshot({ scope: "application" });
          assert.isAbove(reservedMicroUsd, 0);
          assert.strictEqual(ledgerSnap.activeReservedMicroUsd, reservedMicroUsd);

          const snapA = yield* instanceA.snapshot.getSnapshot;
          const snapB = yield* instanceB.snapshot.getSnapshot;
          assert.strictEqual(
            snapA.usageLimits?.localBudget?.activeReservedMicroUsd,
            reservedMicroUsd,
          );
          assert.strictEqual(
            snapB.usageLimits?.localBudget?.activeReservedMicroUsd,
            reservedMicroUsd,
          );
          assert.strictEqual(modelProbeCalls, 2);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            OpenAIAccountingServer.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Sqlite.layerMemory,
                  makeReactiveSettingsLayer({
                    openaiApiBudget: {
                      monthlySpendLimitMicroUsd: 50_000,
                      billingPeriodAnchorDay: 1,
                      maxConcurrentRequests: 2,
                      maxOutputTokens: 1_024,
                    },
                  }),
                ),
              ),
            ),
            TestProviderHost.layer().pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "recovers from transient failed publish reads with bounded interruptible backoff and stops retrying after final unsubscribe",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
          const baseSql = yield* SqlClient.SqlClient;
          let failAggregateReadsRemaining = 0;
          let aggregateReadAttempts = 0;
          let inTransactionDepth = 0;

          const flakySql = new Proxy(baseSql, {
            get(target, prop, receiver) {
              if (prop === "withTransaction") {
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.acquireUseRelease(
                    Effect.sync(() => {
                      inTransactionDepth += 1;
                    }),
                    () => target.withTransaction(effect),
                    () =>
                      Effect.sync(() => {
                        inTransactionDepth = Math.max(0, inTransactionDepth - 1);
                      }),
                  );
              }
              return Reflect.get(target, prop, receiver);
            },
            apply(target, thisArg, argArray) {
              const strings = argArray[0] as TemplateStringsArray | undefined;
              const sqlText = Array.isArray(strings) ? strings.join("") : "";
              const isPublishAggregateRead =
                inTransactionDepth === 0 && sqlText.includes("settled_micro_usd");
              if (isPublishAggregateRead) {
                aggregateReadAttempts += 1;
                if (failAggregateReadsRemaining > 0) {
                  failAggregateReadsRemaining -= 1;
                  return Effect.fail(
                    new OpenAIGateError({
                      code: "accounting_unavailable",
                      detail: "SQLITE_BUSY: transient read failure",
                    }),
                  );
                }
              }
              return Reflect.apply(target, thisArg, argArray);
            },
          });

          const accounting = yield* OpenAIAccountingServer.make({
            bootId: "boot-publish-backoff",
          }).pipe(Effect.provideService(SqlClient.SqlClient, flakySql));

          const events = yield* Queue.unbounded<OpenAISpendSnapshot>();
          const subScope = yield* Scope.make();
          yield* accounting.budgetChanges!.pipe(
            Stream.runForEach((snap) => Queue.offer(events, snap).pipe(Effect.asVoid)),
            Effect.forkIn(subScope, { startImmediately: true }),
          );

          const initialSeed = yield* Queue.take(events);
          assert.strictEqual(initialSeed.activeReservedMicroUsd, 0);

          // Fail the immediate publish read and first backoff retry; recover on the second retry.
          failAggregateReadsRemaining = 2;
          const res = yield* accounting.reserve({
            requestId: "req-publish-backoff",
            instanceId: INSTANCE_A,
            modelId: solProfile.id,
            countedInputTokens: 1_000,
            requestedMaxOutputTokens: 100,
            worstCaseCacheWriteTtl: "30m",
          });

          yield* Effect.yieldNow;
          assert.strictEqual(yield* Queue.size(events), 0);
          assert.strictEqual(failAggregateReadsRemaining, 1);

          // First retry after 1s also fails transiently.
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Queue.size(events), 0);
          assert.strictEqual(failAggregateReadsRemaining, 0);

          // Second retry after 2s succeeds without waiting for another API call or next month.
          yield* TestClock.adjust(Duration.seconds(2));
          const recovered = yield* Queue.take(events);
          assert.strictEqual(recovered.activeReservedMicroUsd, res.reservedUpperBoundMicroUsd);
          assert.strictEqual(recovered.activeConcurrentRequests, 1);

          // Trigger another transient read failure, then unsubscribe and confirm retries stop.
          failAggregateReadsRemaining = 100;
          yield* accounting.settle(res.requestId, {
            kind: "released_unsent",
            reason: "upstream_spend_limit",
          });
          yield* Effect.yieldNow;
          const attemptsBeforeClose = aggregateReadAttempts;
          yield* Scope.close(subScope, Exit.void);

          yield* TestClock.adjust(Duration.seconds(60));
          yield* Effect.yieldNow;
          assert.strictEqual(aggregateReadAttempts, attemptsBeforeClose);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Sqlite.layerMemory,
            makeReactiveSettingsLayer({
              openaiApiBudget: {
                monthlySpendLimitMicroUsd: 100_000,
                billingPeriodAnchorDay: 1,
                maxConcurrentRequests: 2,
                maxOutputTokens: 100,
              },
            }),
          ),
        ),
      ),
  );
});
