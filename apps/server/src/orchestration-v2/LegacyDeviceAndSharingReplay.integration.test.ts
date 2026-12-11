import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@egresscode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";

const snapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const ids = (yield* sql<{ thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id
  `).map(({ thread_id }) => ThreadId.make(thread_id));
  const threads = yield* Effect.forEach(ids, (id) =>
    projections.getThreadRecords(id, ["messages", "turnItems", "subagents"]),
  );
  return {
    ids,
    threads,
    peers: yield* sql`SELECT * FROM peer_environment_links ORDER BY environment_id`,
    journal: yield* events.read().pipe(Stream.runCollect),
    highWater: yield* events.latestSequence(),
    projection: yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
      WHERE projection_name = 'thread-projections'`,
  };
});

it.effect(
  "reopens and replays older device and sharing history without changing stored records",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-legacy-device-sharing-" });
      const database = path.join(dir, "statev2.sqlite");
      yield* fs.copyFile(
        path.resolve(
          import.meta.dirname,
          "../../../../scripts/fixtures/desktop-launch/statev2.sqlite",
        ),
        database,
      );
      const seed = yield* fs.readFileString(
        path.join(import.meta.dirname, "testkit/fixtures/device-sharing-history.sql"),
      );
      const withDatabase = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
        Layer.provideMerge(Sqlite.layerFromPath(database)),
      );
      const services = ProjectionReplay.layer.pipe(Layer.provideMerge(withDatabase));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements = seed
          .split(";")
          .map((statement) => statement.trim())
          .filter(Boolean);
        yield* sql.withTransaction(
          Effect.forEach(statements, (statement) => sql.unsafe(statement), { discard: true }),
        );
        const replay = yield* ProjectionReplay.ProjectionReplay;
        assert.equal((yield* replay.verify).valid, false);
        assert.equal((yield* replay.rebuild).valid, true);
      }).pipe(Effect.provide(Layer.fresh(services)));

      const expected = yield* Effect.gen(function* () {
        const replay = yield* ProjectionReplay.ProjectionReplay;
        const before = yield* snapshot;
        assert.deepEqual(before.ids, ["launch-check-other", "launch-check-thread"]);
        assert.equal(before.highWater, 15);
        assert.lengthOf(before.journal, 15);
        assert.deepEqual(before.projection, [{ last_sequence: 15 }]);
        assert.deepInclude(before.threads[0]?.thread.guestShare ?? {}, {
          id: "legacy-share-expired",
          expiresAt: "2026-10-28T10:03:00.000Z",
        });
        assert.deepInclude(before.threads[1]?.thread.guestShare ?? {}, {
          id: "legacy-share-active",
          expiresAt: "2099-10-27T10:03:00.000Z",
        });
        assert.deepEqual(
          before.threads.map(({ messages, turnItems, subagents }) => [
            messages.length,
            turnItems.length,
            subagents.length,
          ]),
          [
            [1, 1, 0],
            [2, 4, 1],
          ],
        );
        assert.deepInclude(before.threads[1]?.subagents[0]?.remoteChild ?? {}, {
          environmentId: "legacy-peer-active",
          threadId: "remote-thread-1",
        });
        assert.deepInclude(
          before.threads[1]?.turnItems.find(({ id }) => id === "legacy-link-request") ?? {},
          {
            type: "link_request",
            linkStatus: "linked",
            linkedEnvironmentId: "legacy-peer-active",
          },
        );
        assert.deepInclude(
          before.threads[1]?.turnItems.find(({ id }) => id === "legacy-android-device") ?? {},
          {
            type: "dynamic_tool",
            toolName: "device_open",
            input: { platform: "android", deviceId: "Pixel_API_35" },
          },
        );
        assert.deepEqual(
          before.peers.map(({ environment_id, secret_name }) => [environment_id, secret_name]),
          [
            ["legacy-peer-active", "fixture-active"],
            ["legacy-peer-expired", "fixture-expired"],
          ],
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'launch-check-other'`;
        assert.equal((yield* replay.verify).valid, false);
        assert.equal((yield* replay.rebuild).valid, true);
        return before;
      }).pipe(Effect.provide(Layer.fresh(services)));

      assert.deepEqual(yield* snapshot.pipe(Effect.provide(Layer.fresh(services))), expected);
    }).pipe(Effect.provide(NodeServices.layer)),
);
