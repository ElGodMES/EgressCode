import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  SecretProviderId,
  SecretProviderKind,
  type ServerProvider,
  type ServerSettings,
} from "@egresscode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as OpenAIAccountingServer from "../usage/OpenAIAccounting.ts";
import {
  makeOpenAIDriver,
  normalizeOpenAIUsageTokens,
  OpenAIAccounting,
  OpenAISdkTestTransport,
  type OpenAIAdapterRuntimeContext,
} from "@egresscode/provider-openai/server";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import * as ProviderLatestVersions from "@egresscode/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@egresscode/secret-provider-core/server/SecretResolver";
import {
  DEV_REPLAY_INSTANCE_ID,
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
  providerHostLayer,
  seedDevReplayInstance,
} from "./ProviderInstanceRegistryHydration.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("clears a nested config.enabled:false flag when a project enables the instance", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          config: { enabled: false },
        },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: { enabled: true },
    });
  });

  it("does not revive an instance a project override references but settings no longer configure", () => {
    const settings = settingsWith({
      providerInstances: {},
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBeUndefined();
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });

  it("seeds the default openai instance disabled until explicitly opted in without changing codex", () => {
    const openaiId = ProviderInstanceId.make("openai");
    const codexId = ProviderInstanceId.make("codex");

    const defaultMap = deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS);
    expect(defaultMap[openaiId]).toEqual({ driver: ProviderDriverKind.make("openai") });
    expect(resolveProviderInstanceEnabled(defaultMap[openaiId]!)).toBe(false);
    expect(resolveProviderInstanceEnabled(defaultMap[codexId]!)).toBe(true);

    const projectOptIn = deriveProviderInstanceConfigMap(
      settingsWith({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [openaiId]: { enabled: true } } },
        },
      }),
    );
    expect(resolveProviderInstanceEnabled(projectOptIn[openaiId]!)).toBe(true);
    expect(resolveProviderInstanceEnabled(projectOptIn[codexId]!)).toBe(true);
  });
});

describe("seedDevReplayInstance", () => {
  const seed = (devUrl: URL | undefined) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* seedDevReplayInstance().pipe(
        Effect.provideService(ServerConfig.ServerConfig, { ...config, devUrl }),
      );
      const settings = yield* ServerSettingsService;
      return (yield* settings.getSettings).providerInstances[DEV_REPLAY_INSTANCE_ID];
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-dev-replay-seed-" }),
          ServerSettingsService.layerTest({
            providerInstances: {
              [DEV_REPLAY_INSTANCE_ID]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "My replay",
                enabled: false,
                config: { source: "local", commandPath: "/old/node" },
              },
            },
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );

  effectIt.effect("leaves settings alone outside dev", () =>
    seed(undefined).pipe(
      Effect.map((instance) =>
        expect(instance?.config).toEqual({ source: "local", commandPath: "/old/node" }),
      ),
    ),
  );

  effectIt.effect("points a dev server at the replay agent and keeps user edits", () =>
    seed(new URL("http://localhost:5733")).pipe(
      Effect.map((instance) => {
        expect(instance?.displayName).toBe("My replay");
        expect(instance?.enabled).toBe(false);
        expect(instance?.config).toMatchObject({
          source: "local",
          commandArgs: [expect.stringMatching(/scripts[/\\]dev-replay-agent\.ts$/)],
        });
      }),
    ),
  );
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect(
    "compares a change queued during startup with the settings the registry started from",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const started = yield* settings.getSettings;
        const saved = yield* settings.updateSettings({ secretProviders: provider("Personal") });
        const { reloads, change } = yield* watch(started);

        yield* change(saved);

        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});

describe("providerHostLayer", () => {
  const layerHostDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "provider-host-hydration-test",
  }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(ServerSettingsService.layerTest()),
  );

  effectIt.effect(
    "gives drivers trackAgent when a host without PortDiscovery was built first",
    () =>
      Effect.gen(function* () {
        const seen = new Map<string, ProviderHost.ProviderHost["Service"]>();
        const capture = (label: string) =>
          Layer.effectDiscard(
            Effect.map(ProviderHost.ProviderHost, (host) => {
              seen.set(label, host);
            }),
          );
        // Like server.ts: the ACP registry builds ProviderHostLive.layer before PortDiscovery exists.
        const early = capture("early").pipe(
          Layer.provide(ProviderHostLive.layer),
          Layer.provide(layerHostDeps),
        );
        const hydrated = capture("hydrated").pipe(
          Layer.provide(providerHostLayer),
          Layer.provide(
            Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
          ),
          Layer.provide(layerHostDeps),
        );
        // Build in order on one memo map, so a reused early host would fail the hydrated check.
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        yield* Layer.buildWithMemoMap(early, memoMap, scope);
        yield* Layer.buildWithMemoMap(hydrated, memoMap, scope);
        expect(seen.size).toBe(2);
        expect(seen.get("early")?.trackAgent).toBeUndefined();
        expect(seen.get("hydrated")?.trackAgent).toBeTypeOf("function");
      }),
  );

  effectIt.effect(
    "attaches sanitized local budget usageLimits and accounting context to OpenAIDriver",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const openaiId = ProviderInstanceId.make("openai");
          const host = yield* ProviderHost.ProviderHost;
          const store = yield* host.credentials("openai", openaiId);
          yield* store.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-hydrated-snapshot-check",
                verifiedAt: "2026-12-15T00:00:00.000Z",
              }),
            ),
          );

          let adapterContext: OpenAIAdapterRuntimeContext | undefined;
          const driver = makeOpenAIDriver({
            makeAdapter: (ctx) =>
              Effect.sync(() => {
                adapterContext = ctx;
                return {
                  instanceId: ctx.instanceId,
                  driver: ProviderDriverKind.make("openai"),
                  getCapabilities: () => Effect.die("unused"),
                  planSelectionTransition: () => Effect.die("unused"),
                  openSession: () => Effect.die("unused"),
                };
              }),
          });

          const transport = {
            baseURL: "http://127.0.0.1:18081/v1",
            fetch: (async () =>
              new Response(
                JSON.stringify({
                  object: "list",
                  data: [{ id: "gpt-6.2-sol", created: 1_700_000_000, owned_by: "openai" }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              )) as typeof globalThis.fetch,
            timeoutMs: 5_000,
          };

          const instance = yield* driver
            .create({
              instanceId: openaiId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(Effect.provideService(OpenAISdkTestTransport, transport));

          const snapshot = yield* instance.snapshot.refresh;
          expect(adapterContext?.accounting).toBeDefined();
          expect(snapshot.auth.status).toBe("authenticated");
          expect(snapshot.usageLimits?.zeroSpendCap).toBe(true);
          expect(snapshot.usageLimits?.windows).toEqual([]);
          expect(snapshot.usageLimits?.localBudget?.blockedByZeroCap).toBe(true);
          expect(snapshot.usageLimits?.localBudget?.isLocalEstimateOnly).toBe(true);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            OpenAIAccountingServer.layer.pipe(
              Layer.provide(Layer.mergeAll(Sqlite.layerMemory, ServerSettingsService.layerTest())),
            ),
          ),
        ),
      ),
  );

  effectIt.effect(
    "propagates live OpenAIAccounting changes to two hydrated OpenAI instances through ProviderRegistry without extra discovery probes and clears stale models/limits on logout or failed refresh",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-31T23:59:50.000Z"));
          const openaiA = ProviderInstanceId.make("openai");
          const openaiB = ProviderInstanceId.make("openai_team_b");

          let modelListCalls = 0;
          let failInstanceB = false;
          const transport = {
            baseURL: "http://127.0.0.1:18082/v1",
            fetch: (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
              modelListCalls += 1;
              const headers = new Headers(
                init?.headers ?? (input instanceof Request ? input.headers : undefined),
              );
              const authHeader = headers.get("authorization") ?? "";
              if (failInstanceB && authHeader.includes("sk-hydrated-b")) {
                return new Response(
                  JSON.stringify({
                    error: { code: "invalid_api_key", message: "revoked" },
                  }),
                  { status: 401, headers: { "content-type": "application/json" } },
                );
              }
              return new Response(
                JSON.stringify({
                  object: "list",
                  data: [{ id: "gpt-6.2-sol", created: 1_700_000_000, owned_by: "openai" }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }) as typeof globalThis.fetch,
            timeoutMs: 5_000,
          };

          const reactiveSettingsLayer = Layer.effect(
            ServerSettingsService,
            Effect.gen(function* () {
              const base = yield* ServerSettingsService;
              const changes = yield* Effect.acquireRelease(
                PubSub.unbounded<ServerSettings>(),
                PubSub.shutdown,
              );
              return {
                ...base,
                updateSettings: (patch) =>
                  base
                    .updateSettings(patch)
                    .pipe(Effect.tap((next) => PubSub.publish(changes, next))),
                updateProviderInstance: (mutation, patch) =>
                  base
                    .updateProviderInstance(mutation, patch)
                    .pipe(Effect.tap((next) => PubSub.publish(changes, next))),
                get streamChanges() {
                  return Stream.fromPubSub(changes);
                },
                subscribeChanges: PubSub.subscribe(changes).pipe(
                  Effect.map(Stream.fromSubscription),
                ),
              } satisfies ServerSettingsService["Service"];
            }),
          ).pipe(Layer.provide(ServerSettingsService.layerTest()));

          const testHostLayer = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));
          const driver = makeOpenAIDriver();

          const baseDeps = Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "openai-live-budget-registry" }).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
            NodeCrypto.layer,
            Sqlite.layerMemory,
            reactiveSettingsLayer,
            testHostLayer,
            Layer.succeed(OpenAISdkTestTransport, transport),
            Layer.mock(SecretResolver.SecretResolver)({
              read: () => Effect.succeed([]),
              invalidate: () => Effect.void,
            }),
          );
          const accountingLayer = OpenAIAccountingServer.layer.pipe(Layer.provideMerge(baseDeps));
          const seedLayer = Layer.effectDiscard(
            Effect.gen(function* () {
              const host = yield* ProviderHost.ProviderHost;
              for (const [id, key] of [
                [openaiA, "sk-hydrated-a"],
                [openaiB, "sk-hydrated-b"],
              ] as const) {
                const store = yield* host.credentials("openai", id);
                yield* store.set(
                  new TextEncoder().encode(
                    JSON.stringify({
                      version: 1,
                      apiKey: key,
                      verifiedAt: "2026-12-31T23:59:50.000Z",
                    }),
                  ),
                );
              }
            }),
          ).pipe(Layer.provideMerge(accountingLayer));

          const instanceRegistryLayer = ProviderInstanceRegistry.layer({
            drivers: [driver],
            configMap: {
              [openaiA]: {
                driver: ProviderDriverKind.make("openai"),
                displayName: "OpenAI A",
                enabled: true,
                config: { enabled: true, organizationId: "", projectId: "" },
              },
              [openaiB]: {
                driver: ProviderDriverKind.make("openai"),
                displayName: "OpenAI B",
                enabled: true,
                config: { enabled: true, organizationId: "", projectId: "" },
              },
            },
          }).pipe(Layer.provideMerge(seedLayer));

          const registryLayer = ProviderRegistry.layer.pipe(
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(ModelManifest.layerTest),
            Layer.provideMerge(ProviderLatestVersions.layer),
          );

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
            const accounting = yield* OpenAIAccounting;
            const settings = yield* ServerSettingsService;

            const updates = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
            yield* registry.streamChanges.pipe(
              Stream.runForEach((providers) => Queue.offer(updates, providers).pipe(Effect.asVoid)),
              Effect.forkScoped({ startImmediately: true }),
            );

            const awaitProviders = (
              predicate: (providers: ReadonlyArray<ServerProvider>) => boolean,
            ) =>
              Effect.gen(function* () {
                const current = yield* registry.getProviders;
                if (predicate(current)) return current;
                while (true) {
                  const next = yield* Queue.take(updates);
                  if (predicate(next)) return next;
                }
              });

            yield* registry.refresh(ProviderDriverKind.make("openai"));
            const ready = yield* awaitProviders((providers) =>
              providers.every(
                (p) =>
                  p.status === "ready" &&
                  p.auth.status === "authenticated" &&
                  p.usageLimits?.localBudget?.blockedByZeroCap === true,
              ),
            );
            expect(ready.length).toBe(2);
            const callsAfterVerify = modelListCalls;

            // 1. Policy change ($0 -> $0.05) propagates to both OpenAI instances without probing OpenAI.
            yield* settings.updateSettings({
              openaiApiBudget: {
                monthlySpendLimitMicroUsd: 50_000,
                billingPeriodAnchorDay: 1,
                maxConcurrentRequests: 2,
                maxOutputTokens: 100,
              },
            });
            const funded = yield* awaitProviders((providers) =>
              providers.every(
                (p) =>
                  p.usageLimits?.localBudget?.monthlySpendLimitMicroUsd === 50_000 &&
                  p.usageLimits?.zeroSpendCap === undefined,
              ),
            );
            expect(
              funded.every((p) => p.usageLimits?.localBudget?.remainingMicroUsd === 50_000),
            ).toBe(true);

            // 2. Reservation propagates to both instances.
            const res = yield* accounting.reserve({
              requestId: "req-registry-live-1",
              instanceId: openaiA,
              modelId: "gpt-6.2-sol",
              countedInputTokens: 1_000,
              requestedMaxOutputTokens: 100,
              worstCaseCacheWriteTtl: "30m",
            });
            const reserved = yield* awaitProviders((providers) =>
              providers.every(
                (p) =>
                  p.usageLimits?.localBudget?.activeReservedMicroUsd ===
                    res.reservedUpperBoundMicroUsd &&
                  p.usageLimits?.localBudget?.activeConcurrentRequests === 1,
              ),
            );
            expect(reserved.length).toBe(2);

            // 3. Settlement propagates to both instances with zero extra discovery probes.
            yield* accounting.settle(res.requestId, {
              kind: "settled",
              responseId: "resp-registry-live-1",
              usage: normalizeOpenAIUsageTokens({ inputTokens: 1_000, outputTokens: 20 })!,
            });
            const settled = yield* awaitProviders((providers) =>
              providers.every(
                (p) =>
                  (p.usageLimits?.localBudget?.settledSpendMicroUsd ?? 0) > 0 &&
                  p.usageLimits?.localBudget?.activeReservedMicroUsd === 0 &&
                  p.usageLimits?.localBudget?.activeConcurrentRequests === 0,
              ),
            );
            expect(settled.length).toBe(2);
            expect(modelListCalls).toBe(callsAfterVerify);

            // 4. Logout on instance A clears models and usageLimits in ProviderRegistry (no stale catalog).
            const instanceA = yield* instances.getInstance(openaiA);
            yield* instanceA!.auth!.logout(Effect.void);
            const afterLogout = yield* awaitProviders((providers) => {
              const a = providers.find((p) => p.instanceId === openaiA);
              return (
                a !== undefined && a.auth.status === "unauthenticated" && a.models.length === 0
              );
            });
            const aAfterLogout = afterLogout.find((p) => p.instanceId === openaiA)!;
            expect(aAfterLogout.models).toEqual([]);
            expect(aAfterLogout.usageLimits).toBeUndefined();

            // 5. Failed refresh on instance B clears models and usageLimits in ProviderRegistry too.
            failInstanceB = true;
            yield* registry.refreshInstance(openaiB);
            const afterFailedB = yield* awaitProviders((providers) => {
              const b = providers.find((p) => p.instanceId === openaiB);
              return b !== undefined && b.status === "error" && b.models.length === 0;
            });
            const bAfterFail = afterFailedB.find((p) => p.instanceId === openaiB)!;
            expect(bAfterFail.models).toEqual([]);
            expect(bAfterFail.usageLimits).toBeUndefined();
          }).pipe(Effect.provide(registryLayer));
        }),
      ),
  );
});
