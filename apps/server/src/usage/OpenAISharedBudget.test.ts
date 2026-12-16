import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@egresscode/contracts";
import { OpenAIAccounting } from "@egresscode/provider-openai/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpRouter, HttpServer } from "effect/http";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Accounting from "./OpenAIAccounting.ts";
import * as Shared from "./OpenAISharedBudget.ts";

const makeLedger = (network: Shared.Network, limit: number) =>
  Layer.build(
    Accounting.layerWithOptions({ network }).pipe(
      Layer.provide(
        Layer.merge(
          Sqlite.layerMemory,
          ServerSettings.layerTest({
            openaiApiBudget: {
              monthlySpendLimitMicroUsd: limit,
              maxConcurrentRequests: 4,
              maxOutputTokens: 100,
              billingPeriodAnchorDay: 1,
            },
          }),
        ),
      ),
    ),
  ).pipe(Effect.map((services) => Context.get(services, OpenAIAccounting)));

it.effect("frees an abandoned shared slot without releasing its reserved cost", () =>
  Effect.gen(function* () {
    const ledger = yield* makeLedger({ role: "coordinator", accepts: () => true }, 100_000);
    const id = "c".repeat(64);
    yield* Shared.handle(ledger, {
      action: "reserve",
      id,
      requirePromotionalOnly: false,
      modelId: "gpt-6.3-astra",
      countedInputTokens: 1_000,
      requestedMaxOutputTokens: 100,
      worstCaseCacheWriteTtl: "12h",
      organizationId: null,
    });
    const pending = yield* ledger.snapshot();
    assert.strictEqual(pending.activeConcurrentRequests, 1);
    assert.isAbove(pending.activeReservedMicroUsd, 0);
    yield* TestClock.adjust("15 minutes");
    const held = yield* ledger.snapshot();
    assert.strictEqual(held.activeConcurrentRequests, 0);
    assert.strictEqual(held.unresolvedHoldMicroUsd, pending.activeReservedMicroUsd);
    yield* Shared.handle(ledger, {
      action: "settle",
      id,
      outcome: { kind: "settled", usage: { inputTokens: 125, outputTokens: 0 } },
    });
    assert.strictEqual((yield* ledger.snapshot()).totalCommittedMicroUsd, 1_000);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "serializes a shared cap across separate servers, reconciles actual usage and refuses an unpaired member",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = "a".repeat(64);
        const client = yield* HttpClient.HttpClient;
        const network = Shared.configureNetwork({ role: "coordinator", token }, client);
        const coordinator = yield* makeLedger(network, 14_000);
        const services = yield* Layer.build(
          HttpRouter.serve(Shared.route, { disableListenLog: true, disableLogger: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(Layer.succeed(Shared.SharedBudgetNetwork, network)),
            Layer.provide(Layer.succeed(OpenAIAccounting, coordinator)),
          ),
        );
        const origin = HttpServer.formatAddress(
          Context.get(services, HttpServer.HttpServer).address,
        );
        const member = (memberId: string, secret = token) =>
          makeLedger(
            Shared.configureNetwork({ role: "member", memberId, token: secret, origin }, client),
            100_000,
          );
        const first = yield* member("first");
        const second = yield* member("second");
        const quote = {
          instanceId: ProviderInstanceId.make("openai"),
          requestId: "same-local-id",
          modelId: "gpt-6.3-astra",
          countedInputTokens: 1000,
          requestedMaxOutputTokens: 100,
        };
        const results = yield* Effect.forEach(
          [first, second],
          (ledger) => Effect.exit(ledger.reserve(quote)),
          { concurrency: "unbounded" },
        );
        assert.strictEqual(results.filter(Exit.isSuccess).length, 1);
        const [winner, loser] = Exit.isSuccess(results[0]!) ? [first, second] : [second, first];
        assert.strictEqual((yield* loser.snapshot()).totalCommittedMicroUsd, 0);
        assert.strictEqual((yield* loser.snapshot()).sharedBudget?.remainingMicroUsd, 0);
        yield* winner.settle(quote.requestId, {
          kind: "settled",
          responseId: "response",
          usage: { inputTokens: 125, outputTokens: 0 },
        });
        assert.strictEqual((yield* loser.snapshot()).sharedBudget?.remainingMicroUsd, 13_000);
        assert.isTrue(
          yield* Effect.isFailure(
            loser.reserve({
              ...quote,
              requestId: "requires-grant",
              countedInputTokens: 100,
              requirePromotionalOnly: true,
            }),
          ),
        );
        assert.strictEqual((yield* coordinator.snapshot()).activeConcurrentRequests, 0);
        const denied = yield* member("denied", "b".repeat(64));
        assert.isFalse((yield* denied.snapshot()).sharedBudget?.available);
        assert.isTrue(
          yield* Effect.isFailure(denied.reserve({ ...quote, countedInputTokens: 100 })),
        );
        assert.strictEqual((yield* denied.snapshot()).activeReservedMicroUsd, 0);
        assert.strictEqual((yield* coordinator.snapshot()).totalCommittedMicroUsd, 1_000);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
);
