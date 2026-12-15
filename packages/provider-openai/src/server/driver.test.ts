import { ProviderInstanceId, type ServerProvider } from "@egresscode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  OpenAIAccounting,
  type OpenAIAccountingService,
  type OpenAISpendSnapshot,
} from "./accounting.ts";
import { makeOpenAIDriver } from "./driver.ts";
import { OpenAISdkTestTransport } from "./sdk.ts";

function makeSpendSnapshot(overrides: Partial<OpenAISpendSnapshot> = {}): OpenAISpendSnapshot {
  const monthlySpendLimitMicroUsd = overrides.monthlySpendLimitMicroUsd ?? 0;
  const settledSpendMicroUsd = overrides.settledSpendMicroUsd ?? 0;
  const activeReservedMicroUsd = overrides.activeReservedMicroUsd ?? 0;
  const unresolvedHoldMicroUsd = overrides.unresolvedHoldMicroUsd ?? 0;
  const totalCommittedMicroUsd =
    overrides.totalCommittedMicroUsd ??
    settledSpendMicroUsd + activeReservedMicroUsd + unresolvedHoldMicroUsd;
  const remainingMicroUsd =
    overrides.remainingMicroUsd ?? Math.max(0, monthlySpendLimitMicroUsd - totalCommittedMicroUsd);
  return {
    scope: "application",
    checkedAt: "2026-12-15T12:00:00.000Z",
    periodStartAt: "2026-12-01T00:00:00.000Z",
    periodEndAt: "2027-01-01T00:00:00.000Z",
    periodStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
    periodEndMs: Date.parse("2027-01-01T00:00:00.000Z"),
    anchorDay: 1,
    policyFingerprint: JSON.stringify([monthlySpendLimitMicroUsd, 1, 2, 4096]),
    monthlySpendLimitMicroUsd,
    settledSpendMicroUsd,
    activeReservedMicroUsd,
    unresolvedHoldMicroUsd,
    totalCommittedMicroUsd,
    remainingMicroUsd,
    activeConcurrentRequests: 0,
    maxConcurrentRequests: 2,
    maxOutputTokens: 4096,
    unresolvedRequestCount: 0,
    blockedByZeroCap: monthlySpendLimitMicroUsd === 0,
    isLocalEstimateOnly: true,
    ...overrides,
  };
}

function makeFakeAccounting(initial: OpenAISpendSnapshot) {
  return Effect.gen(function* () {
    const currentRef = yield* Ref.make(initial);
    const pubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<OpenAISpendSnapshot>(),
      PubSub.shutdown,
    );
    const activeSubscribersRef = yield* Ref.make(0);

    const budgetChanges = Stream.unwrap(
      Effect.acquireRelease(
        Ref.update(activeSubscribersRef, (count) => count + 1).pipe(
          Effect.andThen(PubSub.subscribe(pubSub)),
        ),
        () => Ref.update(activeSubscribersRef, (count) => Math.max(0, count - 1)),
      ).pipe(Effect.map(Stream.fromSubscription)),
    );

    const service: OpenAIAccountingService = {
      reserve: () => Effect.die("unused"),
      settle: () => Effect.die("unused"),
      snapshot: () => Ref.get(currentRef),
      budgetChanges,
      scan: () => Effect.succeed([]),
      listAttribution: () => Effect.succeed([]),
    };

    const emit = (next: OpenAISpendSnapshot) =>
      Ref.set(currentRef, next).pipe(Effect.andThen(PubSub.publish(pubSub, next)), Effect.asVoid);

    return {
      service,
      emit,
      activeSubscribers: Ref.get(activeSubscribersRef),
    };
  });
}

function seedCredential(instanceId: ProviderInstanceId, apiKey: string) {
  return Effect.gen(function* () {
    const host = yield* ProviderHost.ProviderHost;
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
  });
}

function makeModelListTransport(
  handler: (authHeader: string | null) => {
    readonly status: number;
    readonly body: unknown;
  },
) {
  let calls = 0;
  const customFetch: typeof globalThis.fetch = async (input, init) => {
    calls += 1;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const response = handler(headers.get("authorization"));
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    get calls() {
      return calls;
    },
    transport: { fetch: customFetch },
  };
}

function makeTestLayer() {
  return TestProviderHost.layer().pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

describe("OpenAIDriver live budget overlay and lifecycle", () => {
  it.effect(
    "publishes global $0 -> reservation -> settlement -> rollover updates to two authenticated instances without extra model-list calls, and stops on logout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const idA = ProviderInstanceId.make("openai");
          const idB = ProviderInstanceId.make("openai_team_b");
          yield* seedCredential(idA, "sk-driver-instance-a");
          yield* seedCredential(idB, "sk-driver-instance-b");

          const accounting = yield* makeFakeAccounting(makeSpendSnapshot());
          const transportState = makeModelListTransport(() => ({
            status: 200,
            body: {
              object: "list",
              data: [
                { id: "gpt-6.3-astra", object: "model", created: 1790000000, owned_by: "openai" },
              ],
            },
          }));

          const driver = makeOpenAIDriver();
          const createInstance = (instanceId: ProviderInstanceId, displayName: string) =>
            driver
              .create({
                instanceId,
                displayName,
                enabled: true,
                environment: [],
                config: { enabled: true, organizationId: "", projectId: "" },
              })
              .pipe(
                Effect.provideService(OpenAIAccounting, accounting.service),
                Effect.provideService(OpenAISdkTestTransport, transportState.transport),
              );

          const instanceA = yield* createInstance(idA, "OpenAI A");
          const instanceB = yield* createInstance(idB, "OpenAI B");

          const initialA = yield* instanceA.snapshot.refresh;
          const initialB = yield* instanceB.snapshot.refresh;
          assert.strictEqual(initialA.auth.status, "authenticated");
          assert.strictEqual(initialB.auth.status, "authenticated");
          assert.strictEqual(initialA.usageLimits?.zeroSpendCap, true);
          assert.strictEqual(initialB.usageLimits?.zeroSpendCap, true);
          assert.strictEqual(initialA.usageLimits?.localBudget?.blockedByZeroCap, true);
          assert.strictEqual(initialB.usageLimits?.localBudget?.blockedByZeroCap, true);
          assert.strictEqual(yield* accounting.activeSubscribers, 2);

          const callsAfterInit = transportState.calls;
          assert.isAtLeast(callsAfterInit, 2);

          const queueA = yield* Queue.unbounded<ServerProvider>();
          const queueB = yield* Queue.unbounded<ServerProvider>();
          yield* instanceA.snapshot.streamChanges.pipe(
            Stream.runForEach((snap) => Queue.offer(queueA, snap).pipe(Effect.asVoid)),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instanceB.snapshot.streamChanges.pipe(
            Stream.runForEach((snap) => Queue.offer(queueB, snap).pipe(Effect.asVoid)),
            Effect.forkScoped({ startImmediately: true }),
          );

          // 1. $0 cap -> $0.05 cap + active reservation (same millisecond timestamp to test TestClock ordering)
          const reservedSnap = makeSpendSnapshot({
            monthlySpendLimitMicroUsd: 50_000,
            activeReservedMicroUsd: 10_000,
            activeConcurrentRequests: 1,
            blockedByZeroCap: false,
          });
          yield* accounting.emit(reservedSnap);

          const updateA1 = yield* Queue.take(queueA);
          const updateB1 = yield* Queue.take(queueB);
          for (const snap of [updateA1, updateB1]) {
            assert.strictEqual(snap.usageLimits?.zeroSpendCap, undefined);
            assert.strictEqual(snap.usageLimits?.localBudget?.monthlySpendLimitMicroUsd, 50_000);
            assert.strictEqual(snap.usageLimits?.localBudget?.activeReservedMicroUsd, 10_000);
            assert.strictEqual(snap.usageLimits?.localBudget?.activeConcurrentRequests, 1);
            assert.strictEqual(snap.usageLimits?.localBudget?.remainingMicroUsd, 40_000);
            assert.strictEqual(snap.usageLimits?.windows[0]?.usedPercent, 20);
          }

          // 2. Reservation -> settled spend
          const settledSnap = makeSpendSnapshot({
            monthlySpendLimitMicroUsd: 50_000,
            settledSpendMicroUsd: 4_000,
            activeReservedMicroUsd: 0,
            activeConcurrentRequests: 0,
            blockedByZeroCap: false,
          });
          yield* accounting.emit(settledSnap);

          const updateA2 = yield* Queue.take(queueA);
          const updateB2 = yield* Queue.take(queueB);
          for (const snap of [updateA2, updateB2]) {
            assert.strictEqual(snap.usageLimits?.localBudget?.settledSpendMicroUsd, 4_000);
            assert.strictEqual(snap.usageLimits?.localBudget?.activeReservedMicroUsd, 0);
            assert.strictEqual(snap.usageLimits?.localBudget?.remainingMicroUsd, 46_000);
            assert.strictEqual(snap.usageLimits?.windows[0]?.usedPercent, 8);
          }

          // 3. UTC rollover resets spend to $0 in the next billing period
          const rolloverSnap = makeSpendSnapshot({
            checkedAt: "2027-01-01T00:00:00.000Z",
            periodStartAt: "2027-01-01T00:00:00.000Z",
            periodEndAt: "2027-02-01T00:00:00.000Z",
            periodStartMs: Date.parse("2027-01-01T00:00:00.000Z"),
            periodEndMs: Date.parse("2027-02-01T00:00:00.000Z"),
            monthlySpendLimitMicroUsd: 50_000,
            settledSpendMicroUsd: 0,
            blockedByZeroCap: false,
          });
          yield* accounting.emit(rolloverSnap);

          const updateA3 = yield* Queue.take(queueA);
          const updateB3 = yield* Queue.take(queueB);
          assert.strictEqual(
            updateA3.usageLimits?.localBudget?.periodStartAt,
            "2027-01-01T00:00:00.000Z",
          );
          assert.strictEqual(updateA3.usageLimits?.localBudget?.settledSpendMicroUsd, 0);
          assert.strictEqual(
            updateB3.usageLimits?.localBudget?.periodStartAt,
            "2027-01-01T00:00:00.000Z",
          );

          // getSnapshot reflects the latest overlaid budget without extra discovery requests.
          assert.strictEqual(transportState.calls, callsAfterInit);
          assert.strictEqual(
            (yield* instanceA.snapshot.getSnapshot).usageLimits?.localBudget?.periodStartAt,
            "2027-01-01T00:00:00.000Z",
          );
          assert.strictEqual(
            (yield* instanceB.snapshot.getSnapshot).usageLimits?.localBudget?.periodStartAt,
            "2027-01-01T00:00:00.000Z",
          );

          // 4. Logging out instance A clears models/usageLimits and unsubscribes it; B still updates.
          yield* instanceA.auth!.logout(Effect.void);
          const loggedOutA = yield* instanceA.snapshot.getSnapshot;
          assert.strictEqual(loggedOutA.auth.status, "unauthenticated");
          assert.deepEqual(loggedOutA.models, []);
          assert.strictEqual(loggedOutA.usageLimits, undefined);
          assert.strictEqual(yield* accounting.activeSubscribers, 1);

          yield* Queue.clear(queueA);
          const postLogoutSpend = makeSpendSnapshot({
            checkedAt: "2027-01-01T00:05:00.000Z",
            periodStartAt: "2027-01-01T00:00:00.000Z",
            periodEndAt: "2027-02-01T00:00:00.000Z",
            periodStartMs: Date.parse("2027-01-01T00:00:00.000Z"),
            periodEndMs: Date.parse("2027-02-01T00:00:00.000Z"),
            monthlySpendLimitMicroUsd: 50_000,
            settledSpendMicroUsd: 7_500,
            blockedByZeroCap: false,
          });
          yield* accounting.emit(postLogoutSpend);

          const updateB4 = yield* Queue.take(queueB);
          assert.strictEqual(updateB4.usageLimits?.localBudget?.settledSpendMicroUsd, 7_500);
          assert.strictEqual(yield* Queue.size(queueA), 0);
          assert.strictEqual((yield* instanceA.snapshot.getSnapshot).usageLimits, undefined);
          assert.strictEqual(transportState.calls, callsAfterInit);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "clears usageLimits and stops budget updates on failed verification, and never subscribes when disabled",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const enabledId = ProviderInstanceId.make("openai");
          const disabledId = ProviderInstanceId.make("openai_disabled");
          yield* seedCredential(enabledId, "sk-driver-flaky");

          const accounting = yield* makeFakeAccounting(
            makeSpendSnapshot({ monthlySpendLimitMicroUsd: 25_000, blockedByZeroCap: false }),
          );

          let mode: "ok" | "rejected" | "unreachable" = "ok";
          const transportState = makeModelListTransport(() => {
            if (mode === "rejected") {
              return { status: 401, body: { error: { code: "invalid_api_key", message: "bad" } } };
            }
            if (mode === "unreachable") {
              return { status: 503, body: { error: { message: "upstream unavailable" } } };
            }
            return {
              status: 200,
              body: {
                object: "list",
                data: [
                  { id: "gpt-6.2-sol", object: "model", created: 1790000000, owned_by: "openai" },
                ],
              },
            };
          });

          const driver = makeOpenAIDriver();
          const disabledInstance = yield* driver
            .create({
              instanceId: disabledId,
              displayName: "OpenAI Disabled",
              enabled: false,
              environment: [],
              config: { enabled: false, organizationId: "", projectId: "" },
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAISdkTestTransport, transportState.transport),
            );
          const disabledSnap = yield* disabledInstance.snapshot.refresh;
          assert.strictEqual(disabledSnap.enabled, false);
          assert.strictEqual(disabledSnap.usageLimits, undefined);
          assert.strictEqual(yield* accounting.activeSubscribers, 0);

          const instanceScope = yield* Scope.make();
          const enabledInstance = yield* driver
            .create({
              instanceId: enabledId,
              displayName: "OpenAI Enabled",
              enabled: true,
              environment: [],
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(
              Scope.provide(instanceScope),
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAISdkTestTransport, transportState.transport),
            );

          const readySnap = yield* enabledInstance.snapshot.refresh;
          assert.strictEqual(readySnap.status, "ready");
          assert.strictEqual(readySnap.usageLimits?.localBudget?.monthlySpendLimitMicroUsd, 25_000);
          assert.strictEqual(yield* accounting.activeSubscribers, 1);

          // Failed 401 refresh clears catalog and limits and drops the subscription.
          mode = "rejected";
          const rejectedSnap = yield* enabledInstance.snapshot.refresh;
          assert.strictEqual(rejectedSnap.status, "error");
          assert.strictEqual(rejectedSnap.auth.status, "unauthenticated");
          assert.deepEqual(rejectedSnap.models, []);
          assert.strictEqual(rejectedSnap.usageLimits, undefined);
          assert.strictEqual(yield* accounting.activeSubscribers, 0);

          // Budget updates arriving while rejected must not reattach usageLimits.
          yield* accounting.emit(
            makeSpendSnapshot({
              checkedAt: "2026-12-15T12:02:00.000Z",
              monthlySpendLimitMicroUsd: 50_000,
              settledSpendMicroUsd: 1_000,
              blockedByZeroCap: false,
            }),
          );
          assert.strictEqual((yield* enabledInstance.snapshot.getSnapshot).usageLimits, undefined);

          // Recovering verification re-subscribes and picks up the latest budget.
          mode = "ok";
          const recoveredSnap = yield* enabledInstance.snapshot.refresh;
          assert.strictEqual(recoveredSnap.status, "ready");
          assert.strictEqual(recoveredSnap.usageLimits?.localBudget?.settledSpendMicroUsd, 1_000);
          assert.strictEqual(yield* accounting.activeSubscribers, 1);

          // Unreachable 503 refresh also clears catalog and limits and drops the subscription.
          mode = "unreachable";
          const unreachableSnap = yield* enabledInstance.snapshot.refresh;
          assert.strictEqual(unreachableSnap.status, "error");
          assert.strictEqual(unreachableSnap.auth.status, "unknown");
          assert.deepEqual(unreachableSnap.models, []);
          assert.strictEqual(unreachableSnap.usageLimits, undefined);
          assert.strictEqual(yield* accounting.activeSubscribers, 0);

          // Re-verify, then verify closing the instance scope releases its subscription.
          mode = "ok";
          yield* enabledInstance.snapshot.refresh;
          assert.strictEqual(yield* accounting.activeSubscribers, 1);
          yield* Scope.close(instanceScope, Exit.void);
          assert.strictEqual(yield* accounting.activeSubscribers, 0);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "deduplicates equivalent seed budgets with newer checkedAt and blocks stale probes from overwriting newer stream spend or logout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const id = ProviderInstanceId.make("openai");
          yield* seedCredential(id, "sk-driver-ordering");

          const baseSnap = makeSpendSnapshot({
            checkedAt: "2026-12-15T12:00:00.000Z",
            monthlySpendLimitMicroUsd: 50_000,
            blockedByZeroCap: false,
          });
          const equivalentLaterSeed = makeSpendSnapshot({
            checkedAt: "2026-12-15T12:00:05.000Z",
            monthlySpendLimitMicroUsd: 50_000,
            blockedByZeroCap: false,
          });

          const pubSub = yield* Effect.acquireRelease(
            PubSub.unbounded<OpenAISpendSnapshot>(),
            PubSub.shutdown,
          );
          const activeSubscribersRef = yield* Ref.make(0);
          let snapshotGate: Deferred.Deferred<void> | null = null;
          let snapshotEntered: Deferred.Deferred<void> | null = null;
          let currentSpend = baseSnap;
          let emitSeedOnSubscribe = true;

          const accountingService: OpenAIAccountingService = {
            reserve: () => Effect.die("unused"),
            settle: () => Effect.die("unused"),
            snapshot: () =>
              Effect.gen(function* () {
                const captured = currentSpend;
                if (snapshotEntered !== null) {
                  yield* Deferred.succeed(snapshotEntered, undefined);
                }
                if (snapshotGate !== null) {
                  yield* Deferred.await(snapshotGate);
                }
                return captured;
              }),
            budgetChanges: Stream.unwrap(
              Effect.acquireRelease(
                Effect.gen(function* () {
                  yield* Ref.update(activeSubscribersRef, (count) => count + 1);
                  const subscription = yield* PubSub.subscribe(pubSub);
                  const seed = emitSeedOnSubscribe ? equivalentLaterSeed : undefined;
                  return { subscription, seed };
                }),
                () => Ref.update(activeSubscribersRef, (count) => Math.max(0, count - 1)),
              ).pipe(
                Effect.map(({ subscription, seed }) =>
                  seed
                    ? Stream.concat(Stream.make(seed), Stream.fromSubscription(subscription))
                    : Stream.fromSubscription(subscription),
                ),
              ),
            ),
            scan: () => Effect.succeed([]),
            listAttribution: () => Effect.succeed([]),
          };

          let fetchGate: {
            readonly entered: Promise<void>;
            readonly signalEntered: () => void;
            readonly release: () => void;
            readonly wait: Promise<void>;
          } | null = null;

          const customFetch: typeof globalThis.fetch = async () => {
            const gate = fetchGate;
            if (gate !== null) {
              gate.signalEntered();
              await gate.wait;
            }
            return new Response(
              JSON.stringify({
                object: "list",
                data: [
                  { id: "gpt-6.3-astra", object: "model", created: 1790000000, owned_by: "openai" },
                ],
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          };

          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId: id,
              displayName: "OpenAI Ordered",
              enabled: true,
              environment: [],
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accountingService),
              Effect.provideService(OpenAISdkTestTransport, { fetch: customFetch }),
            );

          const emitted = yield* Queue.unbounded<ServerProvider>();
          yield* instance.snapshot.streamChanges.pipe(
            Stream.runForEach((snap) => Queue.offer(emitted, snap).pipe(Effect.asVoid)),
            Effect.forkScoped({ startImmediately: true }),
          );

          const initial = yield* instance.snapshot.refresh;
          assert.strictEqual(initial.auth.status, "authenticated");
          assert.strictEqual(initial.usageLimits?.localBudget?.monthlySpendLimitMicroUsd, 50_000);
          yield* Effect.yieldNow;
          const afterInitEvents = yield* Queue.takeAll(emitted);
          const authenticatedInitEvents = afterInitEvents.filter(
            (snap) => snap.auth.status === "authenticated",
          );
          assert.strictEqual(
            authenticatedInitEvents.length,
            1,
            "Equivalent seed with newer checkedAt must not emit a duplicate snapshot",
          );

          // Pause a refresh after reading old $0 spend while a newer stream spend arrives.
          emitSeedOnSubscribe = false;
          snapshotEntered = yield* Deferred.make<void>();
          snapshotGate = yield* Deferred.make<void>();
          const pausedProbeFiber = yield* Effect.forkChild(instance.snapshot.refresh);
          yield* Deferred.await(snapshotEntered);

          const newerStreamSpend = makeSpendSnapshot({
            checkedAt: "2026-12-15T12:00:00.000Z",
            monthlySpendLimitMicroUsd: 50_000,
            settledSpendMicroUsd: 12_000,
            blockedByZeroCap: false,
          });
          currentSpend = newerStreamSpend;
          yield* PubSub.publish(pubSub, newerStreamSpend);
          const streamEvent = yield* Queue.take(emitted);
          assert.strictEqual(streamEvent.usageLimits?.localBudget?.settledSpendMicroUsd, 12_000);

          yield* Deferred.succeed(snapshotGate, undefined);
          snapshotEntered = null;
          snapshotGate = null;
          const refreshAfterStream = yield* Fiber.join(pausedProbeFiber);
          assert.strictEqual(
            refreshAfterStream.usageLimits?.localBudget?.settledSpendMicroUsd,
            12_000,
          );
          assert.strictEqual(
            (yield* instance.snapshot.getSnapshot).usageLimits?.localBudget?.settledSpendMicroUsd,
            12_000,
          );

          // Pause a refresh mid-network, log out, then release the stale 200 OK probe.
          let signalEntered!: () => void;
          let releaseFetch!: () => void;
          fetchGate = {
            entered: new Promise<void>((resolve) => {
              signalEntered = resolve;
            }),
            signalEntered,
            release: () => releaseFetch(),
            wait: new Promise<void>((resolve) => {
              releaseFetch = resolve;
            }),
          };

          const staleRefreshFiber = yield* Effect.forkChild(instance.snapshot.refresh);
          yield* Effect.promise(() => fetchGate!.entered);

          // Start logout while the refresh probe is mid-network: logout deletes the credential
          // and advances the credential epoch immediately, then waits behind the refresh lock.
          yield* Queue.clear(emitted);
          const logoutFiber = yield* Effect.forkChild(instance.auth!.logout(Effect.void));
          yield* Effect.yieldNow;

          // Release the stale 200 OK probe: its epoch is stale so it must be skipped and never
          // publish authenticated state or models, then logout's refresh commits unauthenticated.
          fetchGate.release();
          fetchGate = null;
          yield* Fiber.join(staleRefreshFiber);
          yield* Fiber.join(logoutFiber);

          yield* Effect.yieldNow;
          const postLogoutEvents = yield* Queue.takeAll(emitted);
          assert.strictEqual(
            postLogoutEvents.filter((snap) => snap.auth.status === "authenticated").length,
            0,
          );
          const finalSnap = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(finalSnap.auth.status, "unauthenticated");
          assert.deepEqual(finalSnap.models, []);
          assert.strictEqual(finalSnap.usageLimits, undefined);
          assert.strictEqual(yield* Ref.get(activeSubscribersRef), 0);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );
});
