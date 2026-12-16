import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ProviderInstallState,
  type ServerSettings as ServerSettingsType,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as GoogleCloudCliInstallation from "./GoogleCloudCliInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { ProviderDriverError } from "@egresscode/provider-core/server/errors";
import type { ProviderInstance } from "@egresscode/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const geminiDriver = ProviderDriverKind.make("gemini");
const geminiInstanceId = ProviderInstanceId.make("gemini");
const state: ProviderInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};
const geminiState: ProviderInstallState = {
  ...state,
  driver: geminiDriver,
};

function instance(kind = driver, id = instanceId): ProviderInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("providerInstallation.test.makeHarness")(function* (
  input: {
    instance?: ProviderInstance;
    others?: ReadonlyArray<ProviderInstance>;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
  } = {},
) {
  const calls: string[] = [];
  const refreshed = yield* Deferred.make<void>();
  const lastRefreshes = yield* Queue.unbounded<void>();
  const observed = yield* Deferred.make<void>();
  const listening = yield* Deferred.make<void>();
  const installationState = yield* SubscriptionRef.make(state);
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  let watches = 0;
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
      listInstances: Effect.succeed(all),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      refreshInstance: (id) =>
        Effect.sync(() => {
          calls.push("refresh");
          refreshedInstances.push(id);
          return [];
        }).pipe(
          Effect.tap(() => Deferred.succeed(refreshed, undefined)),
          Effect.tap(() =>
            id === all.at(-1)?.instanceId ? Queue.offer(lastRefreshes, undefined) : Effect.void,
          ),
        ),
    }),
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "/unused-managed-codex",
      start: Effect.sync(() => {
        calls.push("codex-start");
        return { ...state, driver: ProviderDriverKind.make("codex") };
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("codex-cancel");
          return { ...state, driver: ProviderDriverKind.make("codex") };
        }),
      state: Effect.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      changes: Stream.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      checkForUpdate: Effect.void,
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("codex-remove");
        }),
    }),
    Layer.mock(GoogleCloudCliInstallation.GoogleCloudCliInstallation)({
      managedDirectory: "/unused-managed-gcloud",
      loginCommand: Effect.succeed("gcloud auth application-default login"),
      start: Effect.sync(() => {
        calls.push("gemini-start");
        return { ...geminiState, operationId: "gcloud-1", phase: "downloading" as const };
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("gemini-cancel");
          return { ...geminiState, operationId: "gcloud-1", phase: "cancelled" as const };
        }),
      state: Effect.succeed(geminiState),
      changes: Stream.succeed(geminiState),
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("gemini-remove");
        }),
    }),
    Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: "/unused-managed-runtime",
      checkForUpdate: Effect.void,
      start: Effect.sync(() => {
        calls.push("start");
        return { ...state, operationId: "install-1", phase: "downloading" as const };
      }).pipe(Effect.tap((started) => SubscriptionRef.set(installationState, started))),
      cancel: () =>
        Effect.sync(() => {
          calls.push("cancel");
          return state;
        }),
      state: Effect.succeed(state),
      changes: all.some((entry) => entry.refreshModels)
        ? SubscriptionRef.changes(installationState).pipe(
            Stream.onStart(
              Effect.sync(() => {
                watches++;
              }),
            ),
            Stream.tap(() => Deferred.succeed(listening, undefined)),
            Stream.ensuring(Deferred.succeed(observed, undefined)),
          )
        : Stream.succeed(state),
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("remove");
        }),
    }),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const connect = Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  const router = yield* connect;
  return {
    router,
    connect,
    listening,
    calls,
    refreshed,
    lastRefreshes,
    watches: () => watches,
    observed,
    installationState,
    refreshedInstances,
    protectedPaths: () => protectedPaths,
  };
});

describe("provider installation routing", () => {
  it.effect.each([
    { phase: "succeeded", enabled: true, checkFails: false, expectedChecks: 1 },
    { phase: "succeeded", enabled: true, checkFails: true, expectedChecks: 1 },
    { phase: "succeeded", enabled: false, checkFails: false, expectedChecks: 0 },
    { phase: "cancelled", enabled: true, checkFails: false, expectedChecks: 0 },
    { phase: "failed", enabled: true, checkFails: false, expectedChecks: 0 },
  ] as const)(
    "checks account access once after installation is $phase, enabled=$enabled, checkFails=$checkFails",
    ({ phase, enabled, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        const harness = yield* makeHarness({
          instance: Object.assign(instance(), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  checkFails
                    ? Effect.fail(
                        new ProviderDriverError({
                          driver,
                          instanceId,
                          detail: "Sign in required.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        });
        yield* Effect.gen(function* () {
          const first = yield* harness.connect;
          const second = yield* harness.connect;
          yield* Effect.all([first.start({ instanceId }), second.start({ instanceId })], {
            concurrency: "unbounded",
          });
          yield* Deferred.await(harness.listening);
        }).pipe(Effect.scoped);
        assert.isFalse(yield* Deferred.isDone(harness.observed));
        assert.strictEqual(checks, 0);
        yield* SubscriptionRef.set(harness.installationState, {
          ...state,
          operationId: "install-1",
          phase,
          installedVersion: phase === "succeeded" ? "1.5.1" : null,
        });
        yield* Deferred.await(harness.observed);
        if (expectedChecks > 0) yield* Deferred.await(harness.refreshed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(
          harness.calls,
          expectedChecks > 0 ? ["start", "start", "refresh"] : ["start", "start"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "checks every enabled instance on the managed runtime once, whichever instance started the install",
    () =>
      Effect.gen(function* () {
        const checked: string[] = [];
        const managed = (id: string, enabled: boolean) =>
          Object.assign(instance(driver, ProviderInstanceId.make(id)), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checked.push(id);
              }),
          });
        const work = managed("antigravity_work", true);
        const personal = managed("antigravity_personal", true);
        const harness = yield* makeHarness({
          // The disabled default instance is listed first, as server.getConfig lists it.
          instance: managed("antigravity", false),
          others: [managed("antigravity_custom", true), work, personal],
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("antigravity_custom")]: {
                driver,
                config: { binaryPath: "/external/agy" },
              },
            },
          },
        });
        yield* Effect.gen(function* () {
          const first = yield* harness.connect;
          const second = yield* harness.connect;
          yield* Effect.all(
            [first.start({ instanceId }), second.start({ instanceId: personal.instanceId })],
            { concurrency: "unbounded" },
          );
          yield* Deferred.await(harness.listening);
        }).pipe(Effect.scoped);
        yield* SubscriptionRef.set(harness.installationState, {
          ...state,
          operationId: "install-1",
          phase: "succeeded",
          installedVersion: "1.5.8",
        });
        yield* Deferred.await(harness.observed);
        // Instances refresh in list order, so the last one's refresh ends a watch's pass.
        yield* Queue.take(harness.lastRefreshes);
        assert.deepEqual(checked, [work.instanceId, personal.instanceId]);
        // Let every other watch of this install finish its pass; none may refresh again.
        yield* Queue.takeN(harness.lastRefreshes, harness.watches() - 1);
        assert.deepEqual(checked, [work.instanceId, personal.instanceId]);
        assert.deepEqual(harness.refreshedInstances, [work.instanceId, personal.instanceId]);
        assert.strictEqual(harness.watches(), 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps external installs manual without hiding shared install status", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { binaryPath: "/external/agy" },
            },
          },
        },
      });
      const start = yield* Effect.flip(harness.router.start({ instanceId }));
      const remove = yield* Effect.flip(harness.router.remove({ instanceId }));
      assert.include(start.detail, "custom executable");
      assert.include(remove.detail, "custom executable");
      const observed = yield* Stream.runCollect(harness.router.subscribe({ instanceId }));
      assert.deepEqual(Array.from(observed), [state]);
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects another instance's binary found through its own PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ec-provider-install-route-" });
      const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
      const executable = path.join(directory, binary);
      yield* fs.writeFileString(executable, "test");
      yield* fs.chmod(executable, 0o755);
      const other = ProviderInstanceId.make("antigravity-work");
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [other]: {
              driver,
              config: { binaryPath: binary },
              environment: [{ name: "PATH", value: directory, sensitive: false }],
            },
          },
        },
      });
      yield* harness.router.remove({ instanceId });
      assert.include(harness.protectedPaths(), executable);
      assert.deepEqual(harness.calls, ["remove", "refresh"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const settingsWithInstances = (
    providerInstances: Readonly<Record<string, ProviderInstanceConfig>>,
  ): ServerSettingsType => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: providerInstances as ServerSettingsType["providerInstances"],
  });

  const workGeminiId = ProviderInstanceId.make("gemini_work");

  it.effect.each([
    {
      label: "explicit create of enabled Gemini ADC triggers auto-install",
      previous: {},
      next: {
        [workGeminiId]: { driver: geminiDriver, enabled: true, config: { authMode: "adc" } },
      },
      mutation: {
        operation: "create",
        instanceId: workGeminiId,
        instance: { driver: geminiDriver, enabled: true, config: { authMode: "adc" } },
      } satisfies ProviderInstanceMutation,
      expected: workGeminiId,
    },
    {
      label: "enabling default Gemini with default authMode (adc) triggers auto-install",
      previous: {},
      next: { [geminiInstanceId]: { driver: geminiDriver, enabled: true, config: {} } },
      mutation: undefined,
      expected: geminiInstanceId,
    },
    {
      label: "re-enabling disabled Gemini ADC triggers auto-install",
      previous: {
        [geminiInstanceId]: { driver: geminiDriver, enabled: false, config: { authMode: "adc" } },
      },
      next: {
        [geminiInstanceId]: { driver: geminiDriver, enabled: true, config: { authMode: "adc" } },
      },
      mutation: undefined,
      expected: geminiInstanceId,
    },
    {
      label: "switching enabled Gemini from api-key to adc triggers auto-install",
      previous: {
        [geminiInstanceId]: {
          driver: geminiDriver,
          enabled: true,
          config: { authMode: "api-key" },
        },
      },
      next: {
        [geminiInstanceId]: { driver: geminiDriver, enabled: true, config: { authMode: "adc" } },
      },
      mutation: undefined,
      expected: geminiInstanceId,
    },
    {
      label: "key-only Gemini setup never triggers auto-install",
      previous: {},
      next: {
        [workGeminiId]: { driver: geminiDriver, enabled: true, config: { authMode: "api-key" } },
      },
      mutation: {
        operation: "create",
        instanceId: workGeminiId,
        instance: { driver: geminiDriver, enabled: true, config: { authMode: "api-key" } },
      } satisfies ProviderInstanceMutation,
      expected: null,
    },
    {
      label: "switching disabled Gemini from api-key to adc does not trigger auto-install",
      previous: {
        [geminiInstanceId]: {
          driver: geminiDriver,
          enabled: false,
          config: { authMode: "api-key" },
        },
      },
      next: {
        [geminiInstanceId]: { driver: geminiDriver, enabled: false, config: { authMode: "adc" } },
      },
      mutation: undefined,
      expected: null,
    },
    {
      label: "ordinary edit on already-enabled Gemini ADC preserves setup without auto-install",
      previous: {
        [geminiInstanceId]: {
          driver: geminiDriver,
          enabled: true,
          config: { authMode: "adc", gcpProjectId: "" },
        },
      },
      next: {
        [geminiInstanceId]: {
          driver: geminiDriver,
          enabled: true,
          config: { authMode: "adc", gcpProjectId: "my-gcp-project" },
        },
      },
      mutation: undefined,
      expected: null,
    },
    {
      label: "removing or disabling Gemini ADC does not trigger auto-install",
      previous: {
        [geminiInstanceId]: { driver: geminiDriver, enabled: true, config: { authMode: "adc" } },
      },
      next: {},
      mutation: {
        operation: "remove",
        instanceId: geminiInstanceId,
      } satisfies ProviderInstanceMutation,
      expected: null,
    },
  ])("$label", ({ previous, next, mutation, expected }) =>
    Effect.sync(() => {
      assert.strictEqual(
        ProviderInstallation.geminiAdcAutoInstallTarget(
          settingsWithInstances(previous),
          settingsWithInstances(next),
          mutation,
        ),
        expected,
      );
    }),
  );

  it.effect(
    "validates Gemini ADC destination from committed settings before registry hydration finishes",
    () =>
      Effect.gen(function* () {
        // ProviderInstanceRegistry does NOT contain workGeminiId yet (simulating async hydration).
        const harness = yield* makeHarness({
          settings: {
            providerInstances: {
              [workGeminiId]: {
                driver: geminiDriver,
                enabled: true,
                config: { authMode: "adc" },
              },
            },
          },
        });
        const started = yield* harness.router.start({ instanceId: workGeminiId });
        assert.strictEqual(started.driver, geminiDriver);
        assert.strictEqual(started.phase, "downloading");

        const observed = yield* Stream.runCollect(
          harness.router.subscribe({ instanceId: workGeminiId }),
        );
        assert.deepEqual(Array.from(observed), [geminiState]);

        const cancelled = yield* harness.router.cancel({
          instanceId: workGeminiId,
          operationId: "gcloud-1",
        });
        assert.strictEqual(cancelled.phase, "cancelled");

        yield* harness.router.remove({ instanceId: workGeminiId });
        assert.deepEqual(harness.calls, ["gemini-start", "gemini-cancel", "gemini-remove"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects Gemini CLI installation start for api-key mode and disabled ADC while allowing observe/cancel/remove",
    () =>
      Effect.gen(function* () {
        const keyId = ProviderInstanceId.make("gemini_key");
        const disabledId = ProviderInstanceId.make("gemini_disabled");
        const harness = yield* makeHarness({
          settings: {
            providerInstances: {
              [keyId]: {
                driver: geminiDriver,
                enabled: true,
                config: { authMode: "api-key" },
              },
              [disabledId]: {
                driver: geminiDriver,
                enabled: false,
                config: { authMode: "adc" },
              },
            },
          },
        });
        const keyErr = yield* Effect.flip(harness.router.start({ instanceId: keyId }));
        assert.include(keyErr.detail, "API key mode");

        const disabledErr = yield* Effect.flip(harness.router.start({ instanceId: disabledId }));
        assert.include(disabledErr.detail, "Enable this Gemini instance");

        // Passive subscribe and cleanup/cancel remain allowed for key or disabled instances.
        const observed = yield* Stream.runCollect(harness.router.subscribe({ instanceId: keyId }));
        assert.deepEqual(Array.from(observed), [geminiState]);
        yield* harness.router.remove({ instanceId: keyId });
        assert.deepEqual(harness.calls, ["gemini-remove"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
