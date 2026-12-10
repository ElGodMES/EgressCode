import { makeAggregateState } from "./agentActivityAggregate.ts";
import type { RelayAgentActivityState, RelayDeliveryResult } from "@egresscode/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { PGlite } from "@electric-sql/pglite";
import { makeWithDefaults } from "drizzle-orm/effect-postgres";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as RelayDb from "../db.ts";
import * as Devices from "./Devices.ts";
import * as MobileRegistrations from "./MobileRegistrations.ts";
import { RelayDeviceRegistrationRequest } from "@egresscode/contracts/relay";
import * as Schema from "effect/Schema";
import type { SqlClient } from "effect/sql/SqlClient";
import type { Statement } from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import { signApnsDeliveryJob, type SignedApnsDeliveryJob } from "./apnsDeliveryJobs.ts";

import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as AgentActivityPublisher from "./AgentActivityPublisher.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";

const decodeRegistration = Schema.decodeUnknownEffect(RelayDeviceRegistrationRequest);

const state: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running",
  headline: "Running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};

function target(deviceId: string): LiveActivities.TargetRow {
  return {
    user_id: "dev:julius",
    device_id: deviceId,
    platform: "ios",
    ios_major_version: 18,
    app_version: "1.0.0",
    bundle_id: null,
    aps_environment: null,
    push_token: null,
    push_to_start_token: "start-token",
    preferences_json: "{}",
    activity_push_token: null,
    remote_start_queued_at: null,
    remote_started_at: null,
    ended_at: null,
    last_aggregate_json: null,
    last_live_activity_delivery_at: null,
  };
}

function makeLiveActivities(
  overrides: Partial<LiveActivities.LiveActivities["Service"]> = {},
): LiveActivities.LiveActivities["Service"] {
  return {
    register: () => Effect.void,
    listTargets: () => Effect.succeed([]),
    listIdleArmedTargets: () => Effect.succeed([]),
    markDelivery: () => Effect.void,

    invalidateDeliveryToken: () => Effect.void,
    ...overrides,
  };
}

function makeAgentActivityRows(
  overrides: Partial<AgentActivityRows.AgentActivityRows["Service"]> = {},
): AgentActivityRows.AgentActivityRows["Service"] {
  return {
    upsert: () => Effect.void,
    remove: () => Effect.void,
    pruneTerminal: () => Effect.void,
    listForUser: () => Effect.succeed([state]),
    getForUserThread: () => Effect.succeed(state),
    ...overrides,
  };
}

function makeEnvironmentLinks(
  overrides: Partial<EnvironmentLinks.EnvironmentLinks["Service"]> = {},
): EnvironmentLinks.EnvironmentLinks["Service"] {
  return {
    upsert: () => Effect.void,
    listDeliveryUsersForEnvironment: () =>
      Effect.succeed([
        {
          userId: "dev:julius",
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
        },
      ]),
    listForUser: () => Effect.succeed([]),
    getForUser: () => Effect.succeed(null),
    findActiveManagedForEnvironment: () => Effect.succeed([]),
    setHoldWebhooksWhileOffline: () => Effect.void,
    revokeForUser: () => Effect.succeed(false),
    ...overrides,
  };
}

function makeApnsDeliveries(
  overrides: Partial<ApnsDeliveries.ApnsDeliveries["Service"]> = {},
): ApnsDeliveries.ApnsDeliveries["Service"] {
  return {
    processBatch: () => Effect.void,
    sendForTarget: () => Effect.succeed(null),
    sendLiveActivity: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "live_activity_start",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    sendPushNotification: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "push_notification",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    processSignedJob: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "live_activity_start",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    ...overrides,
  };
}

describe("AgentActivityPublisher", () => {
  const setupMigratedRelay = () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const migrationsDir = yield* path.fromFileUrl(
        new URL("../../migrations/postgres/", import.meta.url),
      );
      const pg = yield* Effect.acquireRelease(
        Effect.promise(() => PGlite.create()),
        (client) => Effect.promise(() => client.close()),
      );
      const preferences = {
        notificationsEnabled: true,
        liveActivitiesEnabled: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
      };
      const oldTime = "1969-12-31T22:00:00.000Z";
      const migrations = (yield* fs.readDirectory(migrationsDir)).toSorted();
      const androidMigration = migrations.indexOf("20260906042516_android_devices");
      expect(androidMigration).toBeGreaterThan(-1);
      const applyMigrations = (names: ReadonlyArray<string>) =>
        Effect.forEach(names, (name) =>
          fs
            .readFileString(path.join(migrationsDir, name, "migration.sql"))
            .pipe(Effect.flatMap((migration) => Effect.promise(() => pg.exec(migration)))),
        );
      yield* applyMigrations(migrations.slice(0, androidMigration));
      yield* Effect.promise(() =>
        pg.query(
          `insert into relay_mobile_devices
            (user_id, device_id, platform, ios_major_version, push_token, push_to_start_token,
             bundle_id, aps_environment, preferences_json, created_at, updated_at)
            values ('mixed', 'iphone', 'ios', 18, 'apns-alert', 'apns-start',
              'com.egresscode.app.dev', 'sandbox', $1, $2, $2)`,
          [preferences, oldTime],
        ),
      );
      yield* applyMigrations(migrations.slice(androidMigration));
      yield* Effect.promise(async () => {
        await pg.query(
          `insert into relay_mobile_devices
            (user_id, device_id, platform, android_api_level, push_token, preferences_json,
             created_at, updated_at)
            values ('mixed', 'pixel', 'android', 36, 'mixed-fcm', $1, $2, $2),
                   ('android-only', 'pixel', 'android', 36, 'only-fcm', $1, $2, $2)`,
          [preferences, oldTime],
        );
        await pg.query(
          `insert into relay_live_activities
            (user_id, device_id, activity_push_token, remote_started_at, created_at, updated_at)
            values ('mixed', 'pixel', 'legacy-mixed-activity', $1, $1, $1),
                   ('android-only', 'pixel', 'legacy-only-activity', $1, $1, $1)`,
          [oldTime],
        );
        await pg.query(
          `insert into relay_environment_links
            (user_id, environment_id, environment_public_key, endpoint_http_base_url,
             endpoint_ws_base_url, endpoint_provider_kind, created_at, updated_at)
            values ('mixed', 'env', 'key', 'https://relay.test', 'wss://relay.test', 'direct', $1, $1),
                   ('android-only', 'env', 'key', 'https://relay.test', 'wss://relay.test', 'direct', $1, $1)`,
          [oldTime],
        );
      });

      const aggregateUsers: unknown[][] = [];
      const db = yield* makeWithDefaults().pipe(
        Effect.provideService(PgClient.PgClient, {
          withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.acquireUseRelease(
              Effect.promise(() => pg.exec("begin")),
              () => effect,
              (_, exit) =>
                Effect.promise(() => pg.exec(Exit.isSuccess(exit) ? "commit" : "rollback")),
            ),
          // Drizzle uses unsafe for its compiled statements. PGlite executes the SQL.
          unsafe: <A extends object>(statement: string, params?: ReadonlyArray<unknown>) => {
            if (statement.includes('from "relay_agent_activity_rows"')) {
              aggregateUsers.push([...(params ?? [])]);
            }
            const values = Effect.promise(() =>
              pg.query(statement, [...(params ?? [])], { rowMode: "array" }).then((r) => r.rows),
            );
            const objects = Effect.promise(() =>
              pg.query(statement, [...(params ?? [])]).then((r) => r.rows),
            );
            return { values, raw: objects, withoutTransform: objects } as unknown as Statement<A>;
          },
        } as PgClient.PgClient & SqlClient),
      );
      const persistence = Layer.mergeAll(
        LiveActivities.layer,
        AgentActivityRows.layer,
        EnvironmentLinks.layer,
        Devices.layer,
      ).pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, db)));
      const queued: SignedApnsDeliveryJob[] = [];
      const appleRequests: Array<{ token: string; topic: string | undefined }> = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          appleRequests.push({
            token: new URL(request.url).pathname.split("/").at(-1) ?? "",
            topic: request.headers["apns-topic"],
          });
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const signingSecret = Redacted.make("job-signing-secret");
      const deliveries = ApnsDeliveries.layer.pipe(
        Layer.provide(ApnsDeliveryQueue.layer),
        Layer.provide(
          Layer.mergeAll(
            NodeCryptoLayer.layer,
            ApnsClient.layer.pipe(
              Layer.provide(
                Layer.mock(ApnsProviderTokens.ApnsProviderTokens, {
                  getJwt: () => Effect.succeed("test-jwt"),
                }),
              ),
              Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
            ),
            Layer.mock(DeliveryAttempts.DeliveryAttempts, {
              claimSourceJob: () => Effect.succeed("claimed"),
              completeSourceJob: () => Effect.void,
            }),
            Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
              send: (job) =>
                Effect.sync(() => {
                  queued.push(job);
                }),
            }),
            RelayConfiguration.layer({
              relayIssuer: "https://relay.example.test",
              apns: {
                environment: "sandbox",
                teamId: "team-id",
                keyId: "key-id",
                privateKey: Redacted.make("unused-key"),
                bundleId: "com.egresscode.app.dev",
              },
              apnsDeliveryJobSigningSecret: signingSecret,
              clerkSecretKey: Redacted.make("clerk-secret"),
              clerkPublishableKey: "pk_test_test",
              clerkJwtAudience: "eccode-relay",
              cloudMintPrivateKey: Redacted.make("cloud-private-key"),
              cloudMintPublicKey: "cloud-public-key",
              managedEndpointBaseDomain: undefined,
              managedEndpointNamespace: undefined,
            }),
          ),
        ),
        Layer.provide(persistence),
      );
      const publisherLayer = AgentActivityPublisher.layer.pipe(
        Layer.provideMerge(deliveries),
        Layer.provide(persistence),
      );
      const layer = MobileRegistrations.layer.pipe(
        Layer.provideMerge(publisherLayer),
        Layer.provideMerge(persistence),
      );
      return {
        pg,
        preferences,
        oldTime,
        aggregateUsers,
        queued,
        appleRequests,
        signingSecret,
        layer,
      };
    });

  it.effect("delivers only to Apple devices in migrated PostgreSQL data", () =>
    Effect.gen(function* () {
      const {
        pg,
        preferences,
        oldTime,
        aggregateUsers,
        queued,
        appleRequests,
        signingSecret,
        layer,
      } = yield* setupMigratedRelay();
      yield* Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        const devices = yield* Devices.Devices;
        const registrations = yield* MobileRegistrations.MobileRegistrations;
        const apns = yield* ApnsDeliveries.ApnsDeliveries;
        const liveActivities = yield* LiveActivities.LiveActivities;
        const publish = (next: RelayAgentActivityState | null) =>
          publisher.publish({
            environmentId: state.environmentId,
            environmentPublicKey: "key",
            threadId: state.threadId,
            state: next,
          });
        yield* publish({ ...state, phase: "waiting_for_input" });
        yield* apns.processSignedJob(queued[0]);
        yield* Effect.promise(() =>
          pg.query(
            `insert into relay_live_activities
              (user_id, device_id, activity_push_token, remote_started_at, created_at, updated_at)
              values ('mixed', 'iphone', 'apns-activity', $1, $1, $1)`,
            [oldTime],
          ),
        );
        yield* publish(state);
        yield* apns.processSignedJob(queued[1]);
        expect(
          yield* publisher.replayForLiveActivityRegistration({
            userId: "android-only",
            deviceId: "pixel",
          }),
        ).toBeNull();
        yield* publish(null);
        yield* TestClock.adjust("16 minutes");
        yield* publisher.endIdleLiveActivities;
        const end = queued[3];
        if (!end) throw new Error("Expected an APNs end job from idle cleanup");
        const legacyAndroidJob = yield* signApnsDeliveryJob({
          secret: signingSecret,
          payload: {
            ...end.payload,
            jobId: "legacy-android-job",
            target: {
              ...end.payload.target,
              userId: "android-only",
              deviceId: "pixel",
              token: "legacy-only-activity",
            },
          },
        }).pipe(Effect.provide(NodeCryptoLayer.layerMac));
        expect(yield* apns.processSignedJob(legacyAndroidJob)).toMatchObject({
          apnsReason: "Stale APNs delivery job skipped.",
        });
        yield* apns.processSignedJob(end);
        expect(appleRequests).toEqual([
          { token: "apns-alert", topic: "com.egresscode.app.dev" },
          { token: "apns-activity", topic: "com.egresscode.app.dev.push-type.liveactivity" },
          { token: "apns-activity", topic: "com.egresscode.app.dev.push-type.liveactivity" },
        ]);
        expect(aggregateUsers.length).toBeGreaterThan(0);
        expect(aggregateUsers.flat()).not.toContain("android-only");
        expect(
          queued.map(({ payload }) => [
            payload.kind,
            payload.target.deviceId,
            payload.target.token,
          ]),
        ).toEqual([
          ["push_notification", "iphone", "apns-alert"],
          ["live_activity_update", "iphone", "apns-activity"],
          ["live_activity_end", "iphone", "apns-activity"],
          ["live_activity_end", "iphone", "apns-activity"],
        ]);
        expect(
          (yield* liveActivities.listTargets({ userId: "mixed" })).map(
            (device) => device.device_id,
          ),
        ).toEqual(["iphone"]);

        const androidRegistration = yield* decodeRegistration({
          deviceId: "pixel",
          label: "Updated Pixel",
          platform: "android",
          androidApiLevel: 36,
          pushToken: "new-fcm",
          preferences,
        });
        const aggregateCount = aggregateUsers.length;
        expect(
          yield* registrations.registerDevice({
            userId: "android-only",
            payload: androidRegistration,
          }),
        ).toEqual({ ok: true });
        expect(aggregateUsers).toHaveLength(aggregateCount);
        const { rows: stored } = yield* Effect.promise(() =>
          pg.query("select push_token from relay_mobile_devices where user_id = 'android-only'"),
        );
        expect(stored).toEqual([{ push_token: "only-fcm" }]);
        expect(yield* devices.listForUser({ userId: "android-only" })).toMatchObject([
          {
            platform: "android",
            notifications: { enabled: false },
            liveActivities: { enabled: false },
          },
        ]);
        expect(
          yield* registrations.unregisterDevice({ userId: "android-only", deviceId: "pixel" }),
        ).toEqual({ ok: true });
        expect(yield* devices.listForUser({ userId: "android-only" })).toEqual([]);

        const iphoneRegistration = yield* decodeRegistration({
          deviceId: "iphone",
          label: "iPhone",
          platform: "ios",
          iosMajorVersion: 18,
          preferences,
        });
        const replacement = { ...iphoneRegistration, deviceId: androidRegistration.deviceId };
        const replacementJobs = queued.length;
        const replacementRequests = appleRequests.length;
        expect(
          yield* registrations.registerDevice({ userId: "mixed", payload: replacement }),
        ).toEqual({ ok: true });
        const readReplacementActivities = () =>
          Effect.promise(() =>
            pg
              .query("select * from relay_live_activities where user_id = $1 and device_id = $2", [
                "mixed",
                replacement.deviceId,
              ])
              .then(({ rows }) => rows),
          );
        const staleActivities = yield* readReplacementActivities();
        const replayJobs = queued.slice(replacementJobs);
        for (const job of replayJobs) {
          yield* apns.processSignedJob(job);
        }
        expect
          .soft(replayJobs.map(({ payload }) => [payload.kind, payload.target.token]))
          .toEqual([]);
        expect.soft(appleRequests.slice(replacementRequests)).toEqual([]);
        expect.soft(staleActivities).toEqual([]);
        const { rows: tokens } = yield* Effect.promise(() =>
          pg.query(`select device_id, platform, push_token, push_to_start_token, bundle_id,
            aps_environment from relay_mobile_devices where user_id = 'mixed' order by device_id`),
        );
        expect(tokens).toEqual([
          {
            device_id: "iphone",
            platform: "ios",
            push_token: "apns-alert",
            push_to_start_token: "apns-start",
            bundle_id: "com.egresscode.app.dev",
            aps_environment: "sandbox",
          },
          {
            device_id: "pixel",
            platform: "ios",
            push_token: null,
            push_to_start_token: null,
            bundle_id: null,
            aps_environment: null,
          },
        ]);

        expect(
          yield* registrations.registerDevice({
            userId: "mixed",
            payload: {
              ...replacement,
              bundleId: "com.egresscode.app.dev",
              apsEnvironment: "sandbox",
              pushToken: "replacement-alert",
              pushToStartToken: "replacement-start",
            },
          }),
        ).toEqual({ ok: true });
        yield* publish(state);
        const freshActivityJobs = queued.length;
        const freshActivityRequests = appleRequests.length;
        expect(
          yield* registrations.registerLiveActivity({
            userId: "mixed",
            payload: { deviceId: replacement.deviceId, activityPushToken: "replacement-activity" },
          }),
        ).toEqual({ ok: true });
        const freshJobs = queued.slice(freshActivityJobs);
        expect(freshJobs.map(({ payload }) => [payload.kind, payload.target.token])).toEqual([
          ["live_activity_update", "replacement-activity"],
        ]);
        yield* apns.processSignedJob(freshJobs[0]);
        expect(appleRequests.slice(freshActivityRequests)).toEqual([
          { token: "replacement-activity", topic: "com.egresscode.app.dev.push-type.liveactivity" },
        ]);

        const active = yield* readReplacementActivities();
        expect(active).toMatchObject([
          { activity_push_token: "replacement-activity", ended_at: null },
        ]);
        expect(
          yield* registrations.registerDevice({
            userId: "mixed",
            payload: { ...replacement, label: "Renamed iPhone" },
          }),
        ).toEqual({ ok: true });
        expect(yield* readReplacementActivities()).toEqual(active);
        const { rows: preservedRouting } = yield* Effect.promise(() =>
          pg.query(
            `select label, push_token, push_to_start_token, bundle_id, aps_environment
             from relay_mobile_devices where user_id = $1 and device_id = $2`,
            ["mixed", replacement.deviceId],
          ),
        );
        expect(preservedRouting).toEqual([
          {
            label: "Renamed iPhone",
            push_token: "replacement-alert",
            push_to_start_token: "replacement-start",
            bundle_id: "com.egresscode.app.dev",
            aps_environment: "sandbox",
          },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      name: "replays an ActivityKit token registered before the first iPhone device registration",
      userId: "mixed",
      deviceId: "activity-first-iphone",
      previousPlatform: undefined,
      previousActivityRows: [],
    },
    {
      name: "replays an ActivityKit token registered before iOS replaces a historical Android device",
      userId: "android-only",
      deviceId: "pixel",
      previousPlatform: "android",
      previousActivityRows: [{ activity_push_token: "legacy-only-activity" }],
    },
  ])("$name", ({ userId, deviceId, previousPlatform, previousActivityRows }) =>
    Effect.gen(function* () {
      const { pg, preferences, queued, appleRequests, layer } = yield* setupMigratedRelay();
      yield* Effect.gen(function* () {
        const rows = yield* AgentActivityRows.AgentActivityRows;
        const devices = yield* Devices.Devices;
        const registrations = yield* MobileRegistrations.MobileRegistrations;
        const liveActivities = yield* LiveActivities.LiveActivities;
        const apns = yield* ApnsDeliveries.ApnsDeliveries;
        const activityPushToken = "activity-first-token";
        const readActivityRows = () =>
          Effect.promise(() =>
            pg
              .query(
                "select activity_push_token from relay_live_activities where user_id = $1 and device_id = $2",
                [userId, deviceId],
              )
              .then(({ rows }) => rows),
          );

        yield* rows.upsert({ environmentPublicKey: "key", state });
        const previousDevice = (yield* devices.listForUser({ userId })).find(
          (device) => device.deviceId === deviceId,
        );
        expect(previousDevice?.platform).toBe(previousPlatform);
        expect(yield* readActivityRows()).toEqual(previousActivityRows);
        expect(
          yield* registrations.registerLiveActivity({
            userId,
            payload: { deviceId, activityPushToken },
          }),
        ).toEqual({ ok: true });
        expect(yield* readActivityRows()).toEqual([{ activity_push_token: activityPushToken }]);
        expect(queued).toEqual([]);
        expect(appleRequests).toEqual([]);

        const payload = yield* decodeRegistration({
          deviceId,
          label: "Activity-first iPhone",
          platform: "ios",
          iosMajorVersion: 18,
          bundleId: "com.egresscode.app.dev",
          apsEnvironment: "sandbox",
          preferences,
        });
        expect(yield* registrations.registerDevice({ userId, payload })).toEqual({ ok: true });

        expect
          .soft(yield* readActivityRows())
          .toEqual([{ activity_push_token: activityPushToken }]);
        const target = (yield* liveActivities.listTargets({ userId })).find(
          (device) => device.device_id === deviceId,
        );
        expect.soft(target?.activity_push_token).toBe(activityPushToken);
        expect
          .soft(queued.map(({ payload }) => [payload.kind, payload.target.token]))
          .toEqual([["live_activity_update", activityPushToken]]);
        for (const job of queued) {
          yield* apns.processSignedJob(job);
        }
        expect
          .soft(appleRequests)
          .toEqual([
            { token: activityPushToken, topic: "com.egresscode.app.dev.push-type.liveactivity" },
          ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      name: "skips the activity query without a running iOS Live Activity",
      activityToken: null,
      listCalls: 0,
    },
    {
      name: "aggregates activity for a running iOS Live Activity",
      activityToken: "activity-token",
      listCalls: 1,
    },
  ])("$name", ({ activityToken, listCalls }) => {
    const ios = { ...target("ios"), activity_push_token: activityToken };
    let listed = 0;
    const hasAggregate: boolean[] = [];
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      yield* publisher.publish({
        environmentId: state.environmentId,
        environmentPublicKey: "key",
        threadId: state.threadId,
        state,
      });
      expect(listed).toBe(listCalls);
      expect(hasAggregate).toEqual([listCalls > 0]);
    }).pipe(
      Effect.provide(
        AgentActivityPublisher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AgentActivityRows.AgentActivityRows,
                makeAgentActivityRows({
                  listForUser: () =>
                    Effect.sync(() => {
                      listed += 1;
                      return [state];
                    }),
                }),
              ),
              Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
              Layer.succeed(
                LiveActivities.LiveActivities,
                makeLiveActivities({ listTargets: () => Effect.succeed([ios]) }),
              ),
              Layer.succeed(
                ApnsDeliveries.ApnsDeliveries,
                makeApnsDeliveries({
                  sendForTarget: (input) =>
                    Effect.sync(() => {
                      hasAggregate.push(input.aggregate !== null);
                      return null;
                    }),
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("replays the latest aggregate when a Live Activity token registers", () => {
    const registeredTarget: LiveActivities.TargetRow = {
      ...target("device-1"),
      push_to_start_token: null,
      activity_push_token: "activity-token",
      remote_start_queued_at: null,
      remote_started_at: "1970-01-01T00:00:01.000Z",
    };
    const sent: Array<Parameters<ApnsDeliveries.ApnsDeliveries["Service"]["sendForTarget"]>[0]> =
      [];
    const deliveryResult: RelayDeliveryResult = {
      deviceId: "device-1",
      kind: "live_activity_update",
      ok: true,
      apnsStatus: null,
      apnsReason: null,
      apnsId: "queued",
    };

    return Effect.gen(function* () {
      const result = yield* Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        return yield* publisher.replayForLiveActivityRegistration({
          userId: "dev:julius",
          deviceId: "device-1",
        });
      }).pipe(
        Effect.provide(
          AgentActivityPublisher.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(AgentActivityRows.AgentActivityRows, makeAgentActivityRows()),
                Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
                Layer.succeed(
                  LiveActivities.LiveActivities,
                  makeLiveActivities({
                    listTargets: () => Effect.succeed([registeredTarget, target("device-2")]),
                  }),
                ),
                Layer.succeed(
                  ApnsDeliveries.ApnsDeliveries,
                  makeApnsDeliveries({
                    sendForTarget: (input) =>
                      Effect.sync(() => {
                        sent.push(input);
                        return deliveryResult;
                      }),
                  }),
                ),
              ),
            ),
          ),
        ),
      );

      expect(result).toEqual(deliveryResult);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.target.device_id).toBe("device-1");
      expect(sent[0]?.aggregate).toMatchObject({
        activeCount: 1,
        activities: [
          {
            environmentId: state.environmentId,
            threadId: state.threadId,
            status: "Working",
          },
        ],
      });
    });
  });

  it.effect.each([
    { phase: "waiting_for_input", pushToStartToken: null, body: "Input: Project" },
    { phase: "waiting_for_approval", pushToStartToken: "start-token", body: "Approval: Project" },
  ] as const)(
    "queues $phase notifications for notification-only links and respects link opt-out",
    ({ phase, pushToStartToken, body }) => {
      const publishedState: RelayAgentActivityState = { ...state, phase };
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      let notificationsEnabled = true;
      let liveActivitiesEnabled = false;
      const dependencies = Layer.mergeAll(
        Layer.succeed(
          AgentActivityRows.AgentActivityRows,
          makeAgentActivityRows({
            listForUser: () =>
              liveActivitiesEnabled
                ? Effect.succeed([publishedState])
                : Effect.die("Notification-only delivery must not read rows"),
          }),
        ),
        Layer.succeed(
          EnvironmentLinks.EnvironmentLinks,
          makeEnvironmentLinks({
            listDeliveryUsersForEnvironment: () =>
              Effect.succeed([
                { userId: "dev:julius", notificationsEnabled, liveActivitiesEnabled },
              ]),
          }),
        ),
        Layer.succeed(
          LiveActivities.LiveActivities,
          makeLiveActivities({
            listTargets: () =>
              Effect.succeed([
                {
                  ...target("device-1"),
                  push_token: "apns-device-token",
                  push_to_start_token: pushToStartToken,
                  preferences_json: JSON.stringify({
                    liveActivitiesEnabled: true,
                    notificationsEnabled: true,
                    notifyOnApproval: true,
                    notifyOnInput: true,
                    notifyOnCompletion: true,
                    notifyOnFailure: true,
                  }),
                },
              ]),
          }),
        ),
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: (job) =>
            Effect.sync(() => {
              queuedJobs.push(job);
            }),
        }),
        Layer.succeed(DeliveryAttempts.DeliveryAttempts, {
          pruneExpired: Effect.succeed(0),
          claimSourceJob: () => Effect.succeed("claimed" as const),
          completeSourceJob: () => Effect.void,
        }),
        RelayConfiguration.layer({
          relayIssuer: "https://relay.example.test",
          apns: {
            environment: "sandbox",
            teamId: "team-id",
            keyId: "key-id",
            privateKey: Redacted.make("unused-key"),
            bundleId: "com.egresscode.app.dev",
          },
          apnsDeliveryJobSigningSecret: Redacted.make("job-signing-secret"),
          clerkSecretKey: Redacted.make("clerk-secret"),
          clerkPublishableKey: "pk_test_test",
          clerkJwtAudience: "eccode-relay",
          cloudMintPrivateKey: Redacted.make("cloud-private-key"),
          cloudMintPublicKey: "cloud-public-key",
          managedEndpointBaseDomain: undefined,
          managedEndpointNamespace: undefined,
        }),
      );
      const deliveriesLayer = ApnsDeliveries.layer.pipe(
        Layer.provide(NodeCryptoLayer.layerMac),
        Layer.provide(
          ApnsClient.layer.pipe(
            Layer.provide(ApnsProviderTokens.layer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Layer.provide(ApnsDeliveryQueue.layer.pipe(Layer.provide(NodeCryptoLayer.layer))),
      );

      return Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        const publish = () =>
          publisher.publish({
            environmentId: state.environmentId,
            environmentPublicKey: "environment-public-key",
            threadId: state.threadId,
            state: publishedState,
          });
        expect((yield* publish()).deliveries).toMatchObject([
          { deviceId: "device-1", kind: "push_notification", queued: true },
        ]);
        expect(queuedJobs.map((job) => job.payload)).toMatchObject([
          { kind: "push_notification", notification: { body, threadId: state.threadId } },
        ]);

        notificationsEnabled = false;
        liveActivitiesEnabled = true;
        expect((yield* publish()).deliveries).toEqual([]);
        expect(queuedJobs).toHaveLength(1);
      }).pipe(
        Effect.provide(
          AgentActivityPublisher.layer.pipe(
            Layer.provide(deliveriesLayer),
            Layer.provide(dependencies),
          ),
        ),
      );
    },
  );
});

describe("isExpiredAgentActivityState", () => {
  it("treats rows with unparseable timestamps as expired", () => {
    expect(
      AgentActivityPublisher.isExpiredAgentActivityState({ ...state, updatedAt: "not-a-date" }, 0),
    ).toBe(true);
  });
});

describe("makeAggregateState", () => {
  const hourMs = 60 * 60 * 1_000;

  it("drops expired rows from the aggregate", () => {
    const fresh: RelayAgentActivityState = {
      ...state,
      threadId: "thread-fresh" as RelayAgentActivityState["threadId"],
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [state, fresh],
      terminalState: null,
      nowMs: 3 * hourMs,
    });

    expect(aggregate?.activeCount).toBe(1);
    expect(aggregate?.activities).toMatchObject([{ threadId: "thread-fresh" }]);
  });

  it("returns null when every row has expired and nothing terminal remains", () => {
    expect(
      makeAggregateState({
        activeStates: [state],
        terminalState: null,
        nowMs: 3 * hourMs,
      }),
    ).toBeNull();
  });

  it("still reports the terminal state when active rows have expired", () => {
    const terminalState: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [state],
      terminalState,
      nowMs: 3 * hourMs,
    });

    expect(aggregate?.activeCount).toBe(0);
    expect(aggregate?.activities).toMatchObject([{ phase: "completed" }]);
  });

  it("keeps a recently finished thread visible as Done beside active agents", () => {
    const active: RelayAgentActivityState = {
      ...state,
      threadId: "thread-active" as RelayAgentActivityState["threadId"],
      updatedAt: "1970-01-01T00:58:00.000Z",
    };
    const justCompleted: RelayAgentActivityState = {
      ...state,
      threadId: "thread-done" as RelayAgentActivityState["threadId"],
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [active, justCompleted],
      terminalState: null,
      nowMs: hourMs,
    });

    expect(aggregate?.activeCount).toBe(1);
    expect(aggregate?.subtitle).toBe("Agent work in progress");
    expect(aggregate?.activities).toMatchObject([
      { threadId: "thread-active", phase: "running" },
      { threadId: "thread-done", phase: "completed", status: "Done" },
    ]);
    expect(aggregate?.updatedAt).toBe("1970-01-01T00:59:00.000Z");
  });

  it("keeps showing recently finished work when nothing is active", () => {
    const lingeringCompleted: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [lingeringCompleted],
      terminalState: null,
      nowMs: hourMs,
    });

    expect(aggregate).toMatchObject({
      activeCount: 0,
      subtitle: "Agent work completed",
      activities: [{ phase: "completed", status: "Done" }],
    });
    expect(
      makeAggregateState({
        activeStates: [{ ...lingeringCompleted, updatedAt: "1970-01-01T00:44:00.000Z" }],
        terminalState: null,
        nowMs: hourMs,
      }),
    ).toBeNull();
  });

  it("gives active agents the display slots before finished ones", () => {
    const mkActive = (id: string): RelayAgentActivityState => ({
      ...state,
      threadId: id as RelayAgentActivityState["threadId"],
      updatedAt: "1970-01-01T00:58:00.000Z",
    });
    const justCompleted: RelayAgentActivityState = {
      ...state,
      threadId: "thread-done" as RelayAgentActivityState["threadId"],
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [
        mkActive("a-1"),
        mkActive("a-2"),
        mkActive("a-3"),
        mkActive("a-4"),
        mkActive("a-5"),
        justCompleted,
      ],
      terminalState: null,
      nowMs: hourMs,
    });

    expect(aggregate?.activeCount).toBe(5);
    expect(aggregate?.activities).toMatchObject([
      { threadId: "a-1" },
      { threadId: "a-2" },
      { threadId: "a-3" },
      { threadId: "a-4" },
      { threadId: "a-5" },
    ]);
  });
});
