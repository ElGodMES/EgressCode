import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ProviderInstanceId,
  SimMemoryError,
  simLegacyRecordKey,
} from "@egresscode/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { LessonMutationQueue, withProjectLessonOverlayLock } from "../mcp/projectLessonOverlay.ts";
import {
  computeRegisteredProjectLessonOverlayPath,
  formatLessonBulletLine,
  normalizeLessonText,
  parseLessonsDocument,
} from "../mcp/projectLessonStorage.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Repository from "../persistence/SimMemoryRepository.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Sim from "./SimMemoryService.ts";

const source = ProjectId.make("a-source");
const target = ProjectId.make("z-target");
const operator = {
  canRead: true,
  canOperate: true,
  canManageGlobal: true,
  projectIds: [source, target],
};
const bystander = { ...operator, canOperate: false, canManageGlobal: false, projectIds: [] };
const seeded =
  "## 2026-11-26\n\n- 11223344 Keep the original seed\n- 55667788 Leave the adjacent lesson\n";
const interrupted = new SimMemoryError({
  reason: "storage_error",
  message: "Simulated interruption",
});

const makeFixture = (options?: {
  readonly onProjectGet?: (projectId: ProjectId) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const makeProject = Effect.fn("SimMemoryRecoveryTest.makeProject")(function* (
      projectId: ProjectId,
    ) {
      const workspaceRoot = path.join(stateDir, projectId);
      yield* fs.makeDirectory(path.join(workspaceRoot, ".agents"), { recursive: true });
      return { projectId, workspaceRoot } as ProjectStore.ProjectRow;
    });
    const projects = yield* Effect.forEach([source, target], makeProject);
    const seed = path.join(projects[0]!.workspaceRoot, ".agents", "lessons.md");
    const sourceOverlay = computeRegisteredProjectLessonOverlayPath(stateDir, source, path);
    const targetOverlay = computeRegisteredProjectLessonOverlayPath(stateDir, target, path);
    yield* fs.writeFileString(seed, seeded);

    const db = path.join(stateDir, "ledger.sqlite");
    const persistence = Repository.layer.pipe(Layer.provideMerge(Sqlite.layerFromPath(db)));
    const base = yield* Layer.build(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, {
          stateDir,
        } as ServerConfig.ServerConfig["Service"]),
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          get: (id) =>
            Effect.gen(function* () {
              if (options?.onProjectGet) yield* options.onProjectGet(id);
              return Option.fromUndefinedOr(projects.find((row) => row.projectId === id));
            }),
          list: (input) =>
            Effect.succeed(
              projects.filter((row) => input?.projectIds?.includes(row.projectId) ?? true),
            ),
          apply: () => Effect.die("Unexpected project apply"),
          findActiveByWorkspaceRoot: () => Effect.die("Unexpected root lookup"),
          getShell: () => Effect.die("Unexpected project shell lookup"),
          listShells: () => Effect.die("Unexpected project shell list"),
        }),
        persistence,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    );
    const start = Layer.build(Sim.layer).pipe(
      Effect.provideContext(base),
      Effect.map(Context.get(Sim.SimMemoryService)),
    );
    const reopen = Layer.build(Sim.layer.pipe(Layer.provideMerge(persistence))).pipe(
      Effect.provideContext(base),
      Effect.map(Context.get(Sim.SimMemoryService)),
    );
    return {
      sim: yield* start,
      restart: reopen,
      targetSeed: path.join(projects[1]!.workspaceRoot, ".agents", "lessons.md"),
      repo: Context.get(base, Repository.SimMemoryRepository),
      sql: Context.get(base, SqlClient.SqlClient),
      seed,
      sourceOverlay,
      targetOverlay,
    };
  });

const fixture = makeFixture();

it.live.each(["beforeStage", "afterStage", "afterOverlay", "afterFinalize"] as const)(
  "replays promotion after %s without duplicating the seed or publishing an unfinished move",
  (step) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { sim, repo, restart, seed, sourceOverlay } = yield* fixture;
      const seedRecords = (yield* sim.list(operator, { projectIds: [source] })).records;
      const original = seedRecords.find(({ lessonId }) => lessonId === "11223344")!;
      const request = {
        requestId: "promote",
        id: original.id,
        expectedRevision: original.revision,
        scope: "global" as const,
      };
      const failed = yield* sim.setScope(operator, request).pipe(
        Effect.provideService(Sim.SimMemoryWriteGate, (at) =>
          at === step ? Effect.fail(interrupted) : Effect.void,
        ),
        Effect.flip,
      );
      assert.equal(failed.message, interrupted.message);
      const stored = Option.getOrThrow(yield* repo.getRecordById(original.id));
      assert.equal(stored.scope, step === "afterFinalize" ? "global" : "project");
      assert.equal(stored.pendingJson !== null, step === "afterStage" || step === "afterOverlay");
      assert.equal(
        (yield* sim.list(bystander, {})).records.length,
        step === "afterFinalize" ? 1 : 0,
      );

      const next = yield* restart;
      const recovered = yield* next.setScope(operator, request);
      assert.equal(recovered.id, original.id);
      assert.equal(recovered.revision, original.revision + 1);
      assert.equal(recovered.projectId, undefined);
      const visible = (yield* next.list(operator, {})).records.filter(
        ({ text }) => text === original.text,
      );
      assert.deepEqual(
        visible.map(({ id, scope }) => ({ id, scope })),
        [{ id: original.id, scope: "global" }],
      );
      assert.equal(yield* fs.readFileString(seed), seeded);
      const overlay = parseLessonsDocument(yield* fs.readFileString(sourceOverlay));
      assert.equal(
        overlay.lessons.find(({ entry }) => entry.id === original.lessonId)?.rawMetadata
          ?.suppressed,
        true,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

const stopMoveAt = (step: "afterStage" | "afterOverlay") =>
  Effect.provideService(Sim.SimMemoryWriteGate, (at) =>
    at === step ? Effect.fail(interrupted) : Effect.void,
  );

const seedMove = Effect.fn("SimMemoryRecoveryTest.seedMove")(function* (
  sim: Sim.SimMemoryService["Service"],
) {
  const record = (yield* sim.list(operator, {})).records.find(
    ({ lessonId }) => lessonId === "11223344",
  )!;
  return {
    requestId: "seed-move",
    id: record.id,
    expectedRevision: record.revision,
    scope: "project" as const,
    projectId: target,
  };
});

it.live("replays identical queued project creates across service instances", () =>
  Effect.gen(function* () {
    const { sim, restart, repo, sourceOverlay } = yield* fixture;
    const peer = yield* restart;
    const request = {
      requestId: "queued-create",
      projectId: source,
      scope: "project" as const,
      fields: { text: "Only one publication" },
    };
    let publications = 0;
    const writers = yield* withProjectLessonOverlayLock(
      sourceOverlay,
      Effect.forEach([sim, peer], (service) =>
        Effect.gen(function* () {
          const queued = yield* Deferred.make<void>();
          const fiber = yield* service.create(operator, request).pipe(
            Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
              Effect.sync(() => {
                if (step === "afterOverlay") publications++;
              }),
            ),
            Effect.provideService(
              LessonMutationQueue,
              Deferred.succeed(queued, undefined).pipe(Effect.asVoid),
            ),
            Effect.forkScoped,
          );
          yield* Deferred.await(queued);
          return fiber;
        }),
      ),
    );
    const results = yield* Effect.forEach(writers, (fiber) => Fiber.join(fiber));
    assert.equal(publications, 1);
    assert.deepEqual(results[1], results[0]);
    assert.equal(results[0]!.revision, 1);
    assert.equal((yield* repo.listRecords({ projectIds: [source] })).length, 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("drops a queued recovery when the peer already completed and reversed its intent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, restart, sourceOverlay, targetOverlay, repo } = yield* fixture;
    const peer = yield* restart;
    const move = yield* seedMove(sim);
    yield* sim.setScope(operator, move).pipe(stopMoveAt("afterStage"), Effect.flip);
    const queued = yield* Deferred.make<void>();
    const waiter = yield* withProjectLessonOverlayLock(
      sourceOverlay,
      Effect.gen(function* () {
        const fiber = yield* peer
          .setScope(operator, move)
          .pipe(
            Effect.provideService(
              LessonMutationQueue,
              Deferred.succeed(queued, undefined).pipe(Effect.asVoid),
            ),
            Effect.result,
            Effect.forkScoped,
          );
        yield* Deferred.await(queued);
        const moved = yield* sim.setScope(operator, move);
        yield* sim.setScope(operator, {
          ...move,
          requestId: "reverse",
          expectedRevision: moved.revision,
          projectId: source,
        });
        // Restore the exact staged before-images while the stale recoverer is still queued.
        yield* fs.remove(sourceOverlay, { force: true });
        yield* fs.remove(targetOverlay, { force: true });
        return fiber;
      }),
    );
    const outcome = yield* Fiber.join(waiter);
    assert.isFalse(yield* fs.exists(sourceOverlay));
    assert.isFalse(yield* fs.exists(targetOverlay));
    assert.equal(outcome._tag, "Success");
    if (outcome._tag === "Success")
      assert.deepInclude(outcome.success, { projectId: source, revision: 3 });
    const current = Option.getOrThrow(yield* repo.getRecordById(move.id));
    assert.equal(current.projectId, source);
    assert.equal(current.revision, 3);
    assert.isNull(current.pendingJson);
    assert.lengthOf(Object.keys(JSON.parse(current.payloadJson!).receipts), 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["receipt replay", "new mutation"] as const)(
  "rechecks current ownership for a queued %s",
  (kind) =>
    Effect.gen(function* () {
      const { sim, restart, sourceOverlay, repo } = yield* fixture;
      const peer = yield* restart;
      const move = yield* seedMove(sim);
      yield* sim.setScope(operator, move).pipe(stopMoveAt("afterStage"), Effect.flip);
      const queued = yield* Deferred.make<void>();
      const projectOperator = { ...operator, canManageGlobal: false };
      const pendingCall =
        kind === "receipt replay"
          ? peer.setScope(projectOperator, move)
          : peer.setStatus(projectOperator, {
              id: move.id,
              requestId: "later",
              expectedRevision: 3,
              status: "retired",
            });
      const waiter = yield* withProjectLessonOverlayLock(
        sourceOverlay,
        Effect.gen(function* () {
          const fiber = yield* pendingCall.pipe(
            Effect.provideService(
              LessonMutationQueue,
              Deferred.succeed(queued, undefined).pipe(Effect.asVoid),
            ),
            Effect.flip,
            Effect.forkScoped,
          );
          yield* Deferred.await(queued);
          const moved = yield* sim.setScope(operator, move);
          yield* sim.setScope(operator, {
            id: move.id,
            requestId: "publish",
            expectedRevision: moved.revision,
            scope: "global",
          });
          return fiber;
        }),
      );
      assert.equal((yield* Fiber.join(waiter)).reason, "unauthorized");
      const current = Option.getOrThrow(yield* repo.getRecordById(move.id));
      assert.equal(current.scope, "global");
      assert.equal(current.revision, 3);
      assert.equal(current.status, "active");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["afterStage", "afterOverlay"] as const)(
  "finishes an exact authorized retry after a disjoint seed edit at %s",
  (step) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, restart, repo, seed, sourceOverlay, targetOverlay } = yield* fixture;
      const move = yield* seedMove(sim);
      yield* sim.setScope(operator, move).pipe(stopMoveAt(step), Effect.flip);
      const external = seeded + "- abcdef12 Separate authored seed\n";
      const extra = "<!-- Preserve my formatting -->\n- aabbccdd Separate authored overlay\n";
      yield* fs.writeFileString(seed, external);
      yield* fs.makeDirectory(path.dirname(targetOverlay), { recursive: true });
      yield* fs.writeFileString(targetOverlay, extra);
      const next = yield* restart;
      assert.isNotNull(Option.getOrThrow(yield* repo.getRecordById(move.id)).pendingJson);
      assert.isFalse((yield* next.list(operator, {})).records.some(({ id }) => id === move.id));
      assert.equal(
        (yield* next.setScope({ ...operator, projectIds: [source] }, move).pipe(Effect.flip))
          .reason,
        "unauthorized",
      );
      assert.equal(
        (yield* next.setScope(operator, { ...move, expectedRevision: 99 }).pipe(Effect.flip))
          .reason,
        "invalid_input",
      );
      assert.equal(yield* fs.exists(sourceOverlay), step === "afterOverlay");
      const moved = yield* next.setScope(operator, move);
      assert.equal(moved.projectId, target);
      assert.equal(moved.revision, 2);
      assert.deepEqual(yield* next.setScope(operator, move), moved);
      assert.deepEqual(
        (yield* next.list(operator, {})).records.filter(({ id }) => id === move.id),
        [moved],
      );
      assert.equal(yield* fs.readFileString(seed), external);
      assert.include(yield* fs.readFileString(targetOverlay), extra);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  "source alias",
  "overlay alias",
  "tombstone text",
  "destination id",
  "destination text",
  "legacy guard",
  "legacy text keys",
  "seed path",
] as const)("keeps a staged move untouched on retry with changed %s", (change) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, repo, restart, sql, seed, targetSeed, sourceOverlay, targetOverlay } =
      yield* fixture;
    const move = yield* seedMove(sim);
    yield* sim.setScope(operator, move).pipe(stopMoveAt("afterStage"), Effect.flip);
    if (change === "legacy guard") {
      yield* sql`UPDATE sim_memory_records SET pending_json = json_remove(pending_json, '$.patches[0].guard') WHERE record_id = ${move.id}`;
    } else if (change === "legacy text keys") {
      yield* sql`UPDATE sim_memory_records SET pending_json = replace(pending_json, '"normalized:', '"text:') WHERE record_id = ${move.id}`;
    } else if (change === "seed path") {
      yield* sql`UPDATE sim_memory_records SET pending_json = json_set(pending_json, '$.patches[0].seedPath', 'previous-root') WHERE record_id = ${move.id}`;
    }
    const external =
      seeded +
      (change === "source alias" || change === "legacy text keys"
        ? "- abcdef12 Keep  the original seed\n"
        : "- abcdef12 Another entry\n");
    yield* fs.writeFileString(seed, external);
    if (change === "destination id" || change === "destination text") {
      yield* fs.writeFileString(
        targetSeed,
        change === "destination id"
          ? "## 2026-11-26\n\n- 11223344 Occupied\n"
          : "## 2026-11-26\n\n- abcdef12 Keep the original seed\n",
      );
    }
    const overlayEntry =
      change === "overlay alias"
        ? "Keep the original seed"
        : change === "tombstone text"
          ? "SIM hidden 11223344"
          : undefined;
    const overlayBytes = `## 2026-11-26\n\n- 98989898 ${overlayEntry}\n`;
    if (overlayEntry !== undefined) {
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, overlayBytes);
    }
    const pending = Option.getOrThrow(yield* repo.getRecordById(move.id)).pendingJson;
    const next = yield* restart;
    assert.equal(
      (yield* next.setScope(operator, move).pipe(Effect.flip)).reason,
      "concurrent_modification",
    );
    assert.equal(Option.getOrThrow(yield* repo.getRecordById(move.id)).pendingJson, pending);
    assert.equal(yield* fs.exists(sourceOverlay), overlayEntry !== undefined);
    if (overlayEntry !== undefined)
      assert.equal(yield* fs.readFileString(sourceOverlay), overlayBytes);
    assert.isFalse(yield* fs.exists(targetOverlay));
    assert.equal(yield* fs.readFileString(seed), external);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  ["global", "seed only"],
  ["project", "seed only"],
  ["global", "removed alias overlay"],
  ["project", "removed alias overlay"],
  ["project", "restored alias overlay"],
] as const)("lists only the canonical %s owner after restart with a %s", ([scope, sourceState]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, restart, sourceOverlay } = yield* fixture;
    const path = yield* Path.Path;
    const overlayBytes = "## 2026-11-26\n\n- beeffeed Keep the original seed\n";
    if (sourceState !== "seed only") {
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, overlayBytes);
    }
    const originalId = sourceState === "seed only" ? "11223344" : "beeffeed";
    const original = (yield* sim.list(operator, {})).records.find(
      ({ lessonId }) => lessonId === originalId,
    )!;
    const moved = yield* sim.setScope(operator, {
      requestId: "move-legacy-alias",
      id: original.id,
      expectedRevision: original.revision,
      scope,
      ...(scope === "project" ? { projectId: target } : {}),
    });
    if (sourceState === "restored alias overlay")
      yield* fs.writeFileString(sourceOverlay, overlayBytes);
    else yield* fs.remove(sourceOverlay);
    const next = yield* restart;
    const all = (yield* next.list(operator, {})).records;
    assert.deepEqual(
      all.filter(({ text }) => text === moved.text),
      [moved],
    );
    assert.isTrue(all.some(({ lessonId }) => lessonId === "55667788"));
    const visible = (ids: ProjectId[]) =>
      next
        .list({ ...operator, projectIds: ids }, {})
        .pipe(Effect.map(({ records }) => records.filter(({ text }) => text === moved.text)));
    assert.deepEqual(yield* visible([source]), scope === "global" ? [moved] : []);
    assert.deepEqual(yield* visible([target]), [moved]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reconciles a project move stopped between two overlay replacements", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, restart, repo, targetOverlay } = yield* fixture;
    const original = (yield* sim.list(operator, { projectIds: [source] })).records.find(
      ({ lessonId }) => lessonId === "11223344",
    )!;
    const move = {
      requestId: "move",
      id: original.id,
      expectedRevision: original.revision,
      scope: "project" as const,
      projectId: target,
    };
    yield* sim.setScope(operator, move).pipe(
      Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
        step === "afterOverlay" ? Effect.fail(interrupted) : Effect.void,
      ),
      Effect.flip,
    );
    assert.isFalse(yield* fs.exists(targetOverlay));
    assert.isNotNull(Option.getOrThrow(yield* repo.getRecordById(original.id)).pendingJson);
    const recovered = yield* restart;
    const ledger = yield* recovered.list(operator, {});
    assert.deepEqual(
      ledger.records.filter(({ id }) => id === original.id).map(({ projectId }) => projectId),
      [target],
    );
    assert.equal((yield* recovered.setScope(operator, move)).id, original.id);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "does not overwrite an independent edit after staging or replay the conflicted promotion",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { sim, repo, restart, seed } = yield* fixture;
      const original = (yield* sim.list(operator, { projectIds: [source] })).records.find(
        ({ lessonId }) => lessonId === "11223344",
      )!;
      const external = seeded.replace(
        "Keep the original seed",
        "An independent author changed the lesson",
      );
      const request = {
        requestId: "conflict",
        id: original.id,
        expectedRevision: original.revision,
        scope: "global" as const,
      };
      const conflict = yield* sim.setScope(operator, request).pipe(
        Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
          step === "afterStage"
            ? fs.writeFileString(seed, external).pipe(Effect.orDie)
            : Effect.void,
        ),
        Effect.flip,
      );
      assert.equal(conflict.reason, "concurrent_modification");
      const recovered = yield* restart;
      assert.deepEqual((yield* recovered.list(bystander, {})).records, []);
      const retry = yield* recovered.setScope(operator, request).pipe(Effect.flip);
      assert.equal(retry.reason, "concurrent_modification");
      assert.equal(yield* fs.readFileString(seed), external);
      assert.equal(Option.getOrThrow(yield* repo.getRecordById(original.id)).scope, "project");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "rebases an unapplied overlay patch on retry while retaining an unrelated author's bytes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { sim, restart, sourceOverlay } = yield* fixture;
      const original = yield* sim.create(operator, {
        requestId: "local",
        scope: "project",
        projectId: source,
        fields: { text: "Local lesson" },
      });
      const move = {
        requestId: "unapplied",
        id: original.id,
        expectedRevision: 1,
        scope: "global" as const,
      };
      const added = "\n<!-- independently authored -->\n- 12345678 Keep this entry\n";
      const failed = yield* sim.setScope(operator, move).pipe(
        Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
          step === "afterStage"
            ? fs.readFileString(sourceOverlay).pipe(
                Effect.flatMap((body) => fs.writeFileString(sourceOverlay, body + added)),
                Effect.orDie,
              )
            : Effect.void,
        ),
        Effect.flip,
      );
      assert.equal(failed.reason, "concurrent_modification");
      const next = yield* restart;
      assert.deepEqual((yield* next.list(bystander, {})).records, []);
      assert.equal((yield* next.setScope(operator, move)).scope, "global");
      assert.include(yield* fs.readFileString(sourceOverlay), added.trim());
      assert.isTrue(
        (yield* next.list(operator, {})).records.some(({ text }) => text === "Keep this entry"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("recovers a file replacement when SQLite rejected finalization", () =>
  Effect.gen(function* () {
    const { sim, restart, sql, repo } = yield* fixture;
    const original = (yield* sim.list(operator, { projectIds: [source] })).records.find(
      ({ lessonId }) => lessonId === "11223344",
    )!;
    yield* sql`CREATE TRIGGER ignore_sim_final BEFORE UPDATE ON sim_memory_records
      WHEN NEW.scope = 'global' BEGIN SELECT RAISE(IGNORE); END`;
    const request = {
      requestId: "finalize",
      id: original.id,
      expectedRevision: original.revision,
      scope: "global" as const,
    };
    yield* sim.setScope(operator, request).pipe(Effect.flip);
    assert.isNotNull(Option.getOrThrow(yield* repo.getRecordById(original.id)).pendingJson);
    yield* sql`DROP TRIGGER ignore_sim_final`;
    const next = yield* restart;
    assert.equal((yield* next.setScope(operator, request)).scope, "global");
    assert.isNull(Option.getOrThrow(yield* repo.getRecordById(original.id)).pendingJson);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not publish a staged move if an independent overlay write follows replacement", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, restart, sourceOverlay } = yield* fixture;
    const original = (yield* sim.list(operator, { projectIds: [source] })).records.find(
      ({ lessonId }) => lessonId === "11223344",
    )!;
    const request = {
      requestId: "overlay-conflict",
      id: original.id,
      expectedRevision: original.revision,
      scope: "global" as const,
    };
    const added = "\n- 12345678 Independent overlay entry\n";
    const conflict = yield* sim.setScope(operator, request).pipe(
      Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
        step === "afterOverlay"
          ? fs.readFileString(sourceOverlay).pipe(
              Effect.flatMap((body) => fs.writeFileString(sourceOverlay, body + added)),
              Effect.orDie,
            )
          : Effect.void,
      ),
      Effect.flip,
    );
    assert.equal(conflict.reason, "concurrent_modification");
    const recovered = yield* restart;
    const scoped = yield* recovered.list(operator, { projectIds: [source] });
    assert.isFalse(scoped.records.some(({ id }) => id === original.id));
    assert.isTrue(scoped.records.some(({ text }) => text === "Independent overlay entry"));
    assert.deepEqual((yield* recovered.list(bystander, {})).records, []);
    assert.isTrue((yield* fs.readFileString(sourceOverlay)).endsWith(added));
    const unrelated = yield* recovered.create(
      { ...operator, canManageGlobal: false },
      {
        requestId: "independent-create",
        scope: "project",
        projectId: source,
        fields: { text: "Another project lesson" },
      },
    );
    assert.equal((yield* recovered.setScope(operator, request)).scope, "global");
    const visible = (yield* recovered.list(operator, {})).records;
    assert.isTrue(visible.some(({ text }) => text === "Independent overlay entry"));
    assert.isTrue(visible.some(({ id }) => id === unrelated.id));
    assert.include(yield* fs.readFileString(sourceOverlay), added.trim());
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("restores a promoted seed to its own private overlay without reviving a second copy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, restart, seed, sourceOverlay } = yield* fixture;
    const original = (yield* sim.list(operator, { projectIds: [source] })).records.find(
      ({ lessonId }) => lessonId === "11223344",
    )!;
    const promoted = yield* sim.setScope(operator, {
      requestId: "promote-seed",
      id: original.id,
      expectedRevision: original.revision,
      scope: "global",
    });
    yield* fs.remove(sourceOverlay);
    const demoted = yield* (yield* restart).setScope(operator, {
      requestId: "demote-seed",
      id: original.id,
      expectedRevision: promoted.revision,
      scope: "project",
      projectId: source,
    });
    assert.equal(demoted.id, original.id);
    assert.equal(demoted.revision, promoted.revision + 1);
    assert.equal(demoted.text, original.text);
    assert.equal(demoted.projectId, source);
    assert.deepEqual(
      (yield* sim.list(operator, {})).records.filter(({ id }) => id === original.id),
      [demoted],
    );
    assert.equal(yield* fs.readFileString(seed), seeded);
    const authored = parseLessonsDocument(yield* fs.readFileString(sourceOverlay)).lessons.filter(
      ({ entry }) => entry.id === original.lessonId,
    );
    assert.equal(authored.length, 1);
    assert.equal(authored[0]?.rawMetadata?.suppressed, undefined);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  "changed seed",
  "foreign marker",
  "independent text",
  "copied marker without claim",
  "legacy changed seed",
  "legacy committed marker only",
  "legacy committed marker over changed seed",
  "legacy missing marker",
  "legacy marker",
  "legacy without aliases",
] as const)("checks restored destination ownership for %s", (variant) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const {
      sim,
      repo,
      restart,
      seed: sourceSeed,
      sourceOverlay,
      targetSeed,
      targetOverlay,
      sql,
    } = yield* fixture;
    const copied = variant === "copied marker without claim";
    const seed = copied ? targetSeed : sourceSeed;
    const overlayFile = copied ? targetOverlay : sourceOverlay;
    const original = (yield* sim.list(operator, {})).records.find(
      (r) => r.lessonId === "11223344",
    )!;
    const move = {
      id: original.id,
      expectedRevision: original.revision,
      requestId: "promote",
      scope: "global" as const,
    };
    yield* sim.setScope(operator, move).pipe(stopMoveAt("afterStage"), Effect.flip);
    if (variant.startsWith("legacy")) {
      const row = Option.getOrThrow(yield* repo.getRecordById(original.id));
      const pending = JSON.parse(row.pendingJson!);
      for (const patch of pending.patches) delete patch.aliases;
      yield* sql`UPDATE sim_memory_records SET pending_json = ${JSON.stringify(pending)} WHERE record_id = ${original.id}`;
    }
    const peer = yield* restart;
    const moved = yield* peer.setScope(operator, move);
    if (variant === "legacy without aliases") {
      yield* sql`UPDATE sim_memory_records SET payload_json = json_remove(payload_json, '$.hiddenLessons') WHERE record_id = ${original.id}`;
      yield* fs.remove(sourceOverlay);
      const path = yield* Path.Path;
      const root = path.dirname(path.dirname(seed));
      const entries = yield* peer.readRegisteredProjectLessons(
        { ...operator, projectIds: [source] },
        source,
        root,
      );
      assert.isFalse(entries.some((entry) => entry.id === original.lessonId));
      return;
    }
    if (variant.startsWith("legacy committed")) {
      const row = Option.getOrThrow(yield* repo.getRecordById(original.id));
      const payload = JSON.parse(row.payloadJson!);
      payload.hiddenLessons = [{ projectId: source, lessonId: original.lessonId }];
      yield* sql`UPDATE sim_memory_records SET payload_json = ${JSON.stringify(payload)} WHERE record_id = ${original.id}`;
      yield* fs.writeFileString(
        seed,
        variant === "legacy committed marker only"
          ? ""
          : seeded.replace(original.text, "Independent legacy seed"),
      );
    }
    const marker = yield* fs.readFileString(sourceOverlay);
    if (copied) {
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(targetOverlay), { recursive: true });
      yield* fs.writeFileString(targetOverlay, marker);
    }
    if (copied || variant === "changed seed" || variant === "legacy changed seed")
      yield* fs.writeFileString(seed, seeded.replace(original.text, "Changed independently"));
    if (variant === "legacy missing marker") yield* fs.remove(sourceOverlay);
    if (variant === "foreign marker")
      yield* fs.writeFileString(sourceOverlay, marker.replace(original.id, "foreign"));
    if (variant === "independent text")
      yield* fs.writeFileString(sourceOverlay, marker + "\n- 99999999 " + original.text + "\n");
    const seedBefore = yield* fs.readFileString(seed);
    const overlayBefore = (yield* fs.exists(overlayFile))
      ? yield* fs.readFileString(overlayFile)
      : undefined;
    const rowBefore = yield* repo.getRecordById(original.id);
    const demote = peer.setScope(operator, {
      id: original.id,
      expectedRevision: moved.revision,
      requestId: "return",
      scope: "project",
      projectId: copied ? target : source,
    });
    if (variant === "legacy marker" || variant === "legacy committed marker only") {
      assert.equal((yield* demote).id, original.id);
    } else {
      assert.equal((yield* demote.pipe(Effect.flip)).reason, "concurrent_modification");
      assert.deepEqual(yield* repo.getRecordById(original.id), rowBefore);
      assert.equal(yield* fs.readFileString(seed), seedBefore);
      assert.equal(
        (yield* fs.exists(overlayFile)) ? yield* fs.readFileString(overlayFile) : undefined,
        overlayBefore,
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reconciles an independent seed edit under its stable identity and revision", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, seed } = yield* fixture;
    const original = (yield* sim.list(operator, {})).records.find(
      ({ lessonId }) => lessonId === "11223344",
    )!;
    yield* fs.writeFileString(seed, seeded.replace(original.text, "Edited outside the service"));
    const edited = (yield* sim.list(operator, {})).records.find(({ id }) => id === original.id);
    assert.equal(edited?.text, "Edited outside the service");
    assert.equal(edited?.revision, original.revision + 1);
    const revise = {
      id: original.id,
      expectedRevision: original.revision,
      requestId: "edit",
      mode: "update_in_place" as const,
      fields: { text: "Accepted new body" },
    };
    assert.equal(
      (yield* sim.revise(operator, revise).pipe(Effect.flip)).reason,
      "revision_conflict",
    );
    assert.equal(
      (yield* sim.revise(operator, { ...revise, expectedRevision: edited!.revision })).text,
      revise.fields.text,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["update_in_place", "supersede"] as const)(
  "reauthorizes the original caller after peer finalization of %s",
  (mode) =>
    Effect.gen(function* () {
      const { sim, restart, repo } = yield* fixture;
      const peer = yield* restart;
      const caller = { ...operator, projectIds: [source] };
      const initial = yield* sim.create(caller, {
        requestId: "initial",
        scope: "global",
        fields: { text: "Before" },
      });
      const revise = {
        requestId: "shared-revision",
        mode,
        id: initial.id,
        expectedRevision: 1,
        fields: { text: "After" },
      };
      const staged = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const first = yield* sim.revise(caller, revise).pipe(
        Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
          step === "afterStage"
            ? Deferred.succeed(staged, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
        ),
        Effect.result,
        Effect.forkScoped,
      );
      yield* Deferred.await(staged);
      assert.equal(
        (yield* peer.revise(caller, { ...revise, fields: { text: "Different" } }).pipe(Effect.flip))
          .reason,
        "invalid_input",
      );
      const committed = yield* peer.revise(caller, revise);
      assert.equal(
        (yield* peer.revise(caller, { ...revise, fields: { text: "Different" } }).pipe(Effect.flip))
          .reason,
        "invalid_input",
      );
      const row = Option.getOrThrow(yield* repo.getRecordById(committed.id));
      assert.isNull(row.pendingJson);
      assert.equal(committed.revision, mode === "supersede" ? 1 : 2);
      assert.equal(
        Object.keys(JSON.parse(row.payloadJson!).receipts).length,
        mode === "supersede" ? 1 : 2,
      );
      yield* Deferred.succeed(resume, undefined);
      assert.deepEqual(Result.getSuccess(yield* Fiber.join(first)), Option.some(committed));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("denies the original caller after peer finalization and a private move", () =>
  Effect.gen(function* () {
    const { sim, restart } = yield* fixture;
    const peer = yield* restart;
    const caller = { ...operator, projectIds: [source] };
    const initial = yield* sim.create(caller, {
      requestId: "initial",
      scope: "global",
      fields: { text: "Before" },
    });
    const revise = {
      requestId: "revision",
      mode: "supersede" as const,
      id: initial.id,
      expectedRevision: 1,
      fields: { text: "After" },
    };
    const staged = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const first = yield* sim.revise(caller, revise).pipe(
      Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
        step === "afterStage"
          ? Deferred.succeed(staged, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          : Effect.void,
      ),
      Effect.flip,
      Effect.forkScoped,
    );
    yield* Deferred.await(staged);
    const committed = yield* peer.revise(caller, revise);
    yield* peer.setScope(operator, {
      id: committed.id,
      requestId: "private",
      expectedRevision: committed.revision,
      scope: "project",
      projectId: target,
    });
    yield* Deferred.succeed(resume, undefined);
    assert.equal((yield* Fiber.join(first)).reason, "unauthorized");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "projects restored losing aliases before merging and safely reverses the private move",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, restart, repo, seed, sourceOverlay, targetSeed } = yield* fixture;
      const text = "Keep the original seed";
      const overlay =
        "## 2026-11-26\n\n- 11111111 " +
        text +
        "\n- 22222222 " +
        text +
        "\n- 33333333 Different shadow\n";
      yield* fs.writeFileString(
        seed,
        seeded + "- 44444444 " + text + "\n- 33333333 " + text + "\n",
      );
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const original = (yield* sim.list(operator, {})).records.find(
        (record) => record.text === text,
      )!;
      const moved = yield* sim.setScope(operator, {
        id: original.id,
        requestId: "move",
        expectedRevision: original.revision,
        scope: "project",
        projectId: target,
      });
      const check = Effect.fn("SimMemoryRecoveryTest.checkProjection")(function* (
        service: typeof sim,
        owner: typeof moved,
      ) {
        for (const [id, file] of [
          [source, seed],
          [target, targetSeed],
        ] as const) {
          const caller = { ...operator, projectIds: [id] };
          const root = path.dirname(path.dirname(file));
          const records = (yield* service.list(caller, {})).records;
          assert.deepEqual(
            records.filter((r) => normalizeLessonText(r.text) === owner.text),
            id === owner.projectId ? [owner] : [],
          );
          const entries = yield* service.readRegisteredProjectLessons(caller, id, root);
          assert.deepEqual(
            entries.filter((e) => normalizeLessonText(e.text) === owner.text).map((e) => e.id),
            id === owner.projectId ? [owner.lessonId] : [],
          );
          assert.deepEqual(
            entries.filter((e) => e.id === owner.lessonId).map((e) => e.text),
            id === owner.projectId ? [owner.text] : [],
          );
          if (id === source) {
            assert.includeMembers(
              entries.map((e) => e.text),
              ["Different shadow", "Leave the adjacent lesson"],
            );
            assert.equal(
              (yield* service.readRegisteredProjectLessons(caller, target, root).pipe(Effect.flip))
                .reason,
              "unauthorized",
            );
            assert.equal(
              (yield* service
                .readRegisteredProjectLessons(caller, source, path.join(root, ".agents"))
                .pipe(Effect.flip)).reason,
              "unauthorized",
            );
            assert.equal(
              (yield* service
                .readRegisteredProjectLessons({ ...caller, canRead: false }, source, root)
                .pipe(Effect.flip)).reason,
              "unauthorized",
            );
          }
        }
      });
      yield* check(sim, moved);
      const neighbors = (yield* sim.list({ ...operator, projectIds: [source] }, {})).records;
      yield* fs.remove(sourceOverlay);
      const restored = yield* restart;
      const caller = { ...operator, projectIds: [source] };
      const entries = yield* restored.readRegisteredProjectLessons(
        caller,
        source,
        path.dirname(path.dirname(seed)),
      );
      assert.deepEqual(
        entries.map((entry) => entry.text),
        ["Leave the adjacent lesson"],
      );
      assert.deepEqual(
        (yield* restored.list(caller, {})).records,
        neighbors.filter((r) => r.text === "Leave the adjacent lesson"),
      );
      assert.deepEqual(
        (yield* restored.list(operator, {})).records.filter((r) => r.text === text),
        [moved],
      );
      yield* fs.writeFileString(sourceOverlay, overlay);
      assert.deepEqual((yield* restored.list(caller, {})).records, neighbors);
      const peer = yield* restart;
      yield* check(peer, moved);
      assert.equal((yield* repo.listRecords({ projectIds: [source] })).length, 2);
      const returned = yield* peer.setScope(operator, {
        id: moved.id,
        expectedRevision: moved.revision,
        requestId: "return",
        scope: "project",
        projectId: source,
      });
      assert.equal(returned.id, moved.id);
      yield* check(peer, returned);
      const revised = yield* peer.revise(operator, {
        id: moved.id,
        expectedRevision: returned.revision,
        requestId: "revise",
        mode: "update_in_place",
        fields: { text: "Revised after return" },
      });
      yield* check(yield* restart, revised);
      assert.isFalse((yield* peer.list(operator, {})).records.some((r) => r.text === text));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("removes whitespace-equivalent overlay aliases on an in-place revision", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { sim, sourceOverlay } = yield* fixture;
    const overlay = "## 2026-11-26\n\n- 11111111 Keep  original\n- 22222222 Keep original\n";
    yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
    yield* fs.writeFileString(sourceOverlay, overlay);
    const owner = (yield* sim.list(operator, {})).records.find((r) => r.lessonId === "22222222")!;
    yield* sim.revise(operator, {
      id: owner.id,
      requestId: "revise",
      expectedRevision: owner.revision,
      mode: "update_in_place",
      fields: { text: "Updated" },
    });
    const entries = parseLessonsDocument(yield* fs.readFileString(sourceOverlay)).lessons;
    assert.deepEqual(
      entries.map(({ entry }) => [entry.id, entry.text]),
      [["22222222", "Updated"]],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rejects whitespace-equivalent destination text before moving a lesson", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { sim, seed, targetSeed, repo } = yield* fixture;
    yield* fs.writeFileString(seed, seeded.replace("Keep the original seed", "Keep original"));
    const destination = "## 2026-11-26\n\n- 22222222 Keep  original\n";
    yield* fs.writeFileString(targetSeed, destination);
    const original = (yield* sim.list(operator, {})).records.find(
      (r) => r.projectId === source && r.text === "Keep original",
    )!;
    const before = yield* repo.listRecords({ projectIds: [source, target] });
    const result = yield* sim
      .setScope(operator, {
        id: original.id,
        requestId: "move",
        expectedRevision: original.revision,
        scope: "project",
        projectId: target,
      })
      .pipe(Effect.result);
    assert.equal(Result.isFailure(result) && result.failure.reason, "concurrent_modification");
    assert.deepEqual(yield* repo.listRecords({ projectIds: [source, target] }), before);
    assert.equal(yield* fs.readFileString(targetSeed), destination);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["seed first", "restored overlay first"] as const)(
  "preserves the independent seed beneath a losing overlay alias (%s)",
  (order) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, restart, sql, seed, targetSeed, sourceOverlay, targetOverlay } = yield* fixture;
      const root = path.dirname(path.dirname(seed));
      const seedBytes = seeded + "- 11111111 Neighbor\n";
      const overlay = "## 2026-11-26\n\n- 11111111 Keep  original\n- 22222222 Keep original\n";
      yield* fs.writeFileString(seed, seedBytes);
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const original = (yield* sim.list(operator, {})).records.find(
        (r) => r.lessonId === "22222222",
      )!;
      const moved = yield* sim.setScope(operator, {
        id: original.id,
        requestId: "move",
        expectedRevision: original.revision,
        scope: "project",
        projectId: target,
      });
      assert.equal(moved.revision, original.revision + 1);
      const peer = yield* restart;
      const caller = { ...operator, projectIds: [source] };
      const matching = (value: { text: string }) =>
        normalizeLessonText(value.text) === "Keep original";
      const checkNeighbor = Effect.fn("SimMemoryRecoveryTest.checkNeighbor")(function* (
        owner: typeof moved,
      ) {
        const entries = yield* peer.readRegisteredProjectLessons(
          caller,
          source,
          path.dirname(path.dirname(seed)),
        );
        assert.deepEqual(
          entries.filter((e) => e.id === "11111111").map((e) => e.text),
          ["Neighbor"],
        );
        const records = (yield* peer.list(caller, {})).records;
        assert.deepEqual(records.filter(matching), owner.projectId === source ? [owner] : []);
        assert.deepEqual(
          entries.filter(matching).map((e) => e.id),
          owner.projectId === source ? [owner.lessonId] : [],
        );
        assert.deepEqual((yield* peer.list(operator, {})).records.filter(matching), [owner]);
        const neighbors = records.filter((r) => r.lessonId === "11111111");
        assert.deepEqual(
          neighbors.map((r) => [r.text, r.revision]),
          [["Neighbor", 1]],
        );
        return neighbors[0]!;
      });
      yield* fs.remove(sourceOverlay, { force: true });
      yield* checkNeighbor(moved);
      yield* fs.writeFileString(sourceOverlay, overlay);
      const neighbor = yield* checkNeighbor(moved);
      if (order === "restored overlay first") {
        const request = {
          id: neighbor.id,
          requestId: "move-neighbor",
          expectedRevision: neighbor.revision,
          scope: "project" as const,
          projectId: target,
        };
        const staged = yield* peer.setScope(operator, request).pipe(
          Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
            step === "afterStage" ? Effect.fail(interrupted) : Effect.void,
          ),
          Effect.flip,
        );
        assert.deepEqual(
          [staged.reason, staged.message],
          [interrupted.reason, interrupted.message],
        );
        const recovered = yield* restart;
        const transferred = yield* recovered.setScope(operator, request);
        assert.equal(transferred.id, neighbor.id);
        assert.equal(transferred.text, neighbor.text);
        assert.equal(transferred.revision, neighbor.revision + 1);
        assert.equal(transferred.projectId, target);
        assert.deepEqual(yield* peer.setScope(operator, request), transferred);
        const reopened = yield* restart;
        assert.deepEqual(yield* reopened.setScope(operator, request), transferred);
        const denied = yield* reopened.setScope(caller, request).pipe(Effect.flip);
        assert.equal(denied.reason, "unauthorized");
        for (const service of [peer, reopened]) {
          const targets = (yield* service.list({ ...operator, projectIds: [target] }, {})).records;
          assert.deepEqual(
            targets.find((r) => r.id === moved.id),
            moved,
          );
          assert.deepEqual(
            targets.find((r) => r.id === transferred.id),
            transferred,
          );
          assert.equal(targets.length, 2);
          const remaining = ["11223344", "55667788"];
          assert.deepEqual(
            (yield* service.list(caller, {})).records.map((r) => r.lessonId).sort(),
            remaining,
          );
          assert.deepEqual(
            (yield* service.readRegisteredProjectLessons(caller, source, root))
              .map((e) => e.id)
              .sort(),
            remaining,
          );
        }
        assert.equal(yield* fs.readFileString(sourceOverlay), overlay);
        assert.equal(yield* fs.readFileString(seed), seedBytes);
        const reverse = {
          ...request,
          requestId: "return-neighbor",
          projectId: source,
          expectedRevision: transferred.revision,
        };
        const snapshot = Effect.gen(function* () {
          return {
            files: yield* Effect.forEach([seed, sourceOverlay, targetSeed, targetOverlay], (file) =>
              Effect.gen(function* () {
                return (yield* fs.exists(file)) ? yield* fs.readFile(file) : null;
              }),
            ),
            records: yield* sql`SELECT * FROM sim_memory_records ORDER BY record_id`,
          };
        });
        const assertRejected = Effect.fn("SimMemoryRecoveryTest.assertRejected")(function* () {
          const before = yield* snapshot;
          const service = yield* restart;
          const deniedReturn = yield* service.setScope(operator, reverse).pipe(Effect.flip);
          assert.equal(deniedReturn.reason, "concurrent_modification");
          assert.deepEqual(yield* snapshot, before);
        });
        // The restored overlay is covered by the other record, even with the same local ID.
        yield* assertRejected();
        yield* fs.remove(sourceOverlay);
        yield* fs.writeFileString(seed, seedBytes.replace("11111111 Neighbor", "11111111 Changed"));
        yield* assertRejected();
        yield* fs.writeFileString(seed, seedBytes);
        const service = yield* restart;
        const returned = yield* service.setScope(operator, reverse);
        assert.deepEqual(returned, {
          ...transferred,
          projectId: source,
          revision: transferred.revision + 1,
          updatedAt: returned.updatedAt,
        });
        assert.deepEqual(yield* service.setScope(operator, reverse), returned);
        const final = yield* restart;
        assert.deepEqual(yield* final.setScope(operator, reverse), returned);
        const records = (yield* final.list(operator, {})).records;
        assert.deepEqual(
          records.filter((r) => r.id === transferred.id),
          [returned],
        );
        assert.deepEqual(records.filter(matching), [moved]);
        assert.deepEqual(
          (yield* final.readRegisteredProjectLessons(caller, source, root))
            .filter((e) => e.id === neighbor.lessonId)
            .map((e) => e.text),
          ["Neighbor"],
        );
        assert.equal(yield* fs.readFileString(seed), seedBytes);
        return;
      }
      const returned = yield* peer.setScope(operator, {
        id: moved.id,
        requestId: "return",
        expectedRevision: moved.revision,
        scope: "project",
        projectId: source,
      });
      assert.equal(returned.id, original.id);
      yield* checkNeighbor(returned);
      const revised = yield* peer.revise(caller, {
        id: neighbor.id,
        expectedRevision: neighbor.revision,
        requestId: "revise-neighbor",
        mode: "update_in_place",
        fields: { text: "Revised neighbor" },
      });
      assert.equal(revised.revision, neighbor.revision + 1);
      const afterRevision = yield* restart;
      assert.deepEqual(
        (yield* afterRevision.list(caller, {})).records.find((r) => r.id === neighbor.id),
        revised,
      );
      yield* afterRevision.setScope(operator, {
        id: revised.id,
        expectedRevision: revised.revision,
        requestId: "move-revised-neighbor",
        scope: "project",
        projectId: target,
      });
      const remaining = yield* afterRevision.readRegisteredProjectLessons(caller, source, root);
      assert.isFalse(remaining.some((entry) => entry.id === neighbor.lessonId));
      assert.include(yield* fs.readFileString(sourceOverlay), "- 11111111 Keep  original\n");
      assert.equal(yield* fs.readFileString(seed), seedBytes);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["update_in_place", "supersede"] as const)(
  "retains physical seed evidence across %s and SQLite recovery",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, restart, seed, sourceOverlay, repo, sql } = yield* fixture;
      const caller = { ...operator, projectIds: [source] };
      const root = path.dirname(path.dirname(seed));
      const seedBytes = seeded + "- 11111111 Neighbor\n".repeat(2) + "- 11111111  Neighbor\n";
      const overlay = "## 2026-11-26\n\n- 11111111 Keep  original\n- 22222222 Keep original\n";
      yield* fs.writeFileString(seed, seedBytes);
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const owner = (yield* sim.list(caller, {})).records.find((r) => r.lessonId === "22222222")!;
      yield* sim.setScope(operator, {
        id: owner.id,
        requestId: "move",
        expectedRevision: owner.revision,
        scope: "project",
        projectId: target,
      });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const neighbor = (yield* sim.list(caller, {})).records.find((r) => r.text === "Neighbor")!;
      yield* sim.recordObservation(caller, {
        id: neighbor.id,
        requestId: "observe",
        model: "fixture",
        result: "note",
        summary: "Checked the neighbor",
      });
      const getRow = (id: string) => repo.getRecordById(id).pipe(Effect.map(Option.getOrThrow));
      const otherOwner = yield* getRow(owner.id);
      const original = yield* getRow(neighbor.id);
      const request = {
        id: neighbor.id,
        expectedRevision: neighbor.revision,
        requestId: "edit",
        fields: { text: "Revised neighbor" },
        mode,
      };
      const stopped = yield* sim
        .revise(caller, request)
        .pipe(stopMoveAt("afterStage"), Effect.flip);
      assert.equal(stopped.message, interrupted.message);
      const staged = yield* getRow(neighbor.id);
      const intent = JSON.parse(staged.pendingJson!);
      const [patch] = intent.patches;
      assert.equal(patch.projectId, source);
      const aliases = patch.aliases as Array<{
        lessonId: string;
        covered: { layer: string; fingerprint: string; count: number };
      }>;
      for (const alias of aliases) {
        assert.equal(alias.lessonId, neighbor.lessonId);
        assert.equal(alias.covered.layer, "seed");
        assert.match(alias.covered.fingerprint, /^raw:/);
      }
      assert.equal(new Set(aliases.map((alias) => alias.covered.fingerprint)).size, 2);
      assert.deepEqual(aliases.map((alias) => alias.covered.count).sort(), [1, 2]);
      assert.equal(staged.payloadJson, original.payloadJson);
      if (mode === "supersede") {
        yield* sql`CREATE TRIGGER interrupt_replacement BEFORE INSERT ON sim_memory_records
          WHEN NEW.supersedes_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`;
        const failed = yield* sim.revise(caller, request).pipe(Effect.flip);
        assert.equal(failed.reason, "storage_error");
        assert.deepEqual(yield* getRow(neighbor.id), staged);
        assert.isTrue(Option.isNone(yield* repo.getRecordById(intent.next.id)));
        yield* sql`DROP TRIGGER interrupt_replacement`;
      }
      const peer = yield* restart;
      const result = yield* peer.revise(caller, request);
      const committed = yield* getRow(neighbor.id);
      const resultRow = yield* getRow(result.id);
      const reopened = yield* restart;
      assert.deepEqual(yield* reopened.revise(caller, request), result);
      assert.deepEqual(yield* getRow(result.id), resultRow);
      assert.deepEqual(yield* getRow(neighbor.id), committed);
      const payload = JSON.parse(committed.payloadJson!);
      assert.deepEqual(
        payload.hiddenLessons,
        aliases.map((alias) => ({ projectId: source, ...alias })),
      );
      assert.isNull(committed.pendingJson);
      assert.equal(committed.revision, original.revision + 1);
      if (mode === "supersede") {
        assert.equal(committed.status, "superseded");
        assert.equal(committed.lastRequestId, original.lastRequestId);
        assert.deepEqual(payload.receipts, JSON.parse(original.payloadJson!).receipts);
        assert.equal(resultRow.supersedesId, neighbor.id);
        assert.equal(resultRow.revision, 1);
        assert.isUndefined(JSON.parse(resultRow.payloadJson!).hiddenLessons);
      }
      yield* fs.writeFileString(sourceOverlay, overlay);
      const entries = yield* reopened.readRegisteredProjectLessons(caller, source, root);
      assert.isFalse(entries.some((entry) => entry.text === "Neighbor"));
      assert.isFalse((yield* reopened.list(caller, {})).records.some((r) => r.text === "Neighbor"));
      assert.deepEqual(yield* getRow(neighbor.id), committed);
      assert.deepEqual(yield* getRow(owner.id), otherOwner);
      assert.equal(yield* fs.readFileString(seed), seedBytes);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("preserves independent entries shadowed by a restored alias in the merge", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { sim, restart, seed, sourceOverlay } = yield* fixture;
    const overlay = "## 2026-11-26\n\n- 22222222 Keep the original seed\n";
    yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
    yield* fs.writeFileString(sourceOverlay, overlay);
    const original = (yield* sim.list(operator, {})).records.find(
      (record) => record.lessonId === "22222222",
    )!;
    yield* sim.setScope(operator, {
      id: original.id,
      expectedRevision: original.revision,
      requestId: "move",
      scope: "project",
      projectId: target,
    });
    yield* fs.writeFileString(sourceOverlay, overlay);
    yield* fs.writeFileString(seed, seeded + "- 99999999 Keep the original seed\n");
    const peer = yield* restart;
    const caller = { ...operator, projectIds: [source] };
    const visible = yield* peer.readRegisteredProjectLessons(
      caller,
      source,
      path.dirname(path.dirname(seed)),
    );
    assert.deepEqual(
      visible.filter((entry) => entry.text === original.text).map((entry) => entry.id),
      ["99999999"],
    );
    const matches = (yield* peer.list(caller, {})).records.filter(
      (record) => record.text === original.text,
    );
    assert.deepEqual(
      matches.map((record) => record.lessonId),
      ["99999999"],
    );
    assert.equal(
      (yield* peer
        .setScope(operator, {
          id: original.id,
          requestId: "return",
          expectedRevision: original.revision + 1,
          scope: "project",
          projectId: source,
        })
        .pipe(Effect.flip)).reason,
      "concurrent_modification",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("claims one request across instances revising different records", () =>
  Effect.gen(function* () {
    const { sim, restart } = yield* fixture;
    const peer = yield* restart;
    const create = (requestId: string) =>
      sim.create(operator, { requestId, scope: "global", fields: { text: requestId } });
    const left = yield* create("left");
    const right = yield* create("right");
    const update = {
      requestId: "shared",
      expectedRevision: 1,
      mode: "update_in_place" as const,
      fields: { text: "Revised" },
    };
    const winner = { ...update, id: right.id };
    const loser = yield* sim.revise(operator, { ...update, id: left.id }).pipe(
      Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
        step === "beforeStage"
          ? peer.revise(operator, winner).pipe(
              Effect.provideService(Sim.SimMemoryWriteGate, () => Effect.void),
              Effect.asVoid,
            )
          : Effect.void,
      ),
      Effect.flip,
    );
    assert.equal(loser.reason, "invalid_input");
    assert.equal((yield* sim.revise(operator, winner)).revision, 2);
    assert.equal(
      (yield* sim.list(operator, {})).records.find(({ id }) => id === left.id)?.revision,
      1,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("retains both receipts for interleaved same-revision observations", () =>
  Effect.gen(function* () {
    const { sim, restart, repo } = yield* fixture;
    const peer = yield* restart;
    const record = yield* sim.create(operator, {
      requestId: "global",
      scope: "global",
      fields: { text: "Observe" },
    });
    const first = {
      id: record.id,
      model: "original",
      result: "pass" as const,
      summary: "First",
      requestId: "first",
    };
    const second = { ...first, requestId: "second", summary: "Second" };
    yield* sim.recordObservation(operator, second).pipe(
      Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
        step === "beforeStage"
          ? peer.recordObservation(operator, first).pipe(
              Effect.provideService(Sim.SimMemoryWriteGate, () => Effect.void),
              Effect.asVoid,
            )
          : Effect.void,
      ),
    );
    const reopened = yield* restart;
    for (const observation of [first, second]) {
      assert.equal(
        (yield* reopened
          .recordObservation(operator, { ...observation, summary: "Changed" })
          .pipe(Effect.flip)).reason,
        "invalid_input",
      );
      assert.equal(
        (yield* reopened.recordObservation(operator, observation)).revision,
        record.revision,
      );
    }
    assert.equal((yield* repo.listOutcomes({ recordId: record.id })).length, 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "finishes supersession after overlay replacement and preserves revision evidence on replay",
  () =>
    Effect.gen(function* () {
      const { sim, restart, repo } = yield* fixture;
      const original = (yield* sim.list(operator, {})).records.find(
        ({ lessonId }) => lessonId === "11223344",
      )!;
      const observe = {
        id: original.id,
        model: "original",
        result: "fail" as const,
        summary: "Before supersession",
        requestId: "before",
      };
      yield* sim.recordObservation(operator, observe);
      const request = {
        id: original.id,
        expectedRevision: original.revision,
        mode: "supersede" as const,
        requestId: "replace",
        fields: { text: "Replacement lesson" },
      };
      const error = yield* sim.revise(operator, request).pipe(
        Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
          step === "afterOverlay" ? Effect.fail(interrupted) : Effect.void,
        ),
        Effect.flip,
      );
      assert.equal(error.message, interrupted.message);
      assert.isNotNull(Option.getOrThrow(yield* repo.getRecordById(original.id)).pendingJson);
      const next = yield* restart;
      const replacement = yield* next.revise(operator, request);
      assert.equal(replacement.supersedesId, original.id);
      assert.equal(replacement.revision, 1);
      assert.deepEqual(replacement.modelStats, []);
      const sourceRecord = (yield* next.list(operator, {})).records.find(
        ({ id }) => id === original.id,
      );
      assert.equal(sourceRecord?.status, "superseded");
      assert.equal(sourceRecord?.revision, original.revision + 1);
      assert.equal(
        (yield* repo.listOutcomes({ recordId: original.id }))[0]?.revision,
        original.revision,
      );
      yield* next.recordObservation(operator, {
        ...observe,
        id: replacement.id,
        requestId: "after",
        result: "pass",
      });
      const replayed = yield* next.revise(operator, request);
      assert.equal(replayed.id, replacement.id);
      assert.equal(replayed.modelStats[0]?.passes, 1);
      assert.equal((yield* repo.listOutcomes({ recordId: original.id })).length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("checks both original endpoints before recovering a pending request", () =>
  Effect.gen(function* () {
    const { sim, repo } = yield* fixture;
    const original = (yield* sim.list(operator, { projectIds: [source] })).records.find(
      ({ lessonId }) => lessonId === "11223344",
    )!;
    const move = {
      requestId: "authorized-move",
      id: original.id,
      expectedRevision: original.revision,
      scope: "project" as const,
      projectId: target,
    };
    yield* sim.setScope(operator, move).pipe(
      Effect.provideService(Sim.SimMemoryWriteGate, (step) =>
        step === "afterStage" ? Effect.fail(interrupted) : Effect.void,
      ),
      Effect.flip,
    );
    const denied = yield* sim
      .setScope({ ...operator, projectIds: [target] }, move)
      .pipe(Effect.flip);
    assert.equal(denied.reason, "unauthorized");
    const row = Option.getOrThrow(yield* repo.getRecordById(original.id));
    assert.equal(row.projectId, source);
    assert.isNotNull(row.pendingJson);
    assert.equal((yield* sim.setScope(operator, move)).projectId, target);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "rejects same-owner departure when an identical seed copy appends past a covered prefix",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, restart, seed, sourceOverlay, repo } = yield* fixture;
      const caller = { ...operator, projectIds: [source] };
      const root = path.dirname(path.dirname(seed));
      const twoCopies = seeded + "- 11111111 Neighbor\n".repeat(2);
      const overlay = "## 2026-11-26\n\n- 11111111 Keep  original\n- 22222222 Keep original\n";
      yield* fs.writeFileString(seed, twoCopies);
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const owner = (yield* sim.list(caller, {})).records.find((r) => r.lessonId === "22222222")!;
      yield* sim.setScope(operator, {
        id: owner.id,
        requestId: "move-owner",
        expectedRevision: owner.revision,
        scope: "project",
        projectId: target,
      });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const neighbor = (yield* sim.list(caller, {})).records.find(
        (r) => r.lessonId === "11111111",
      )!;
      const revised = yield* sim.revise(caller, {
        id: neighbor.id,
        requestId: "cover-two-copies",
        expectedRevision: neighbor.revision,
        mode: "update_in_place",
        fields: { text: "Neighbor", rootCause: "Covered prefix" },
      });
      yield* fs.writeFileString(seed, twoCopies + "- 11111111 Neighbor\n");
      const conflict = yield* sim
        .setScope(operator, {
          id: revised.id,
          requestId: "move-past-prefix",
          expectedRevision: revised.revision,
          scope: "project",
          projectId: target,
        })
        .pipe(Effect.flip);
      assert.equal(conflict.reason, "concurrent_modification");

      // Restoring the seed to the covered prefix lets the departure succeed without downgrading count.
      yield* fs.writeFileString(seed, twoCopies);
      const peer = yield* restart;
      const moved = yield* peer.setScope(operator, {
        id: revised.id,
        requestId: "move-clean-prefix",
        expectedRevision: revised.revision,
        scope: "project",
        projectId: target,
      });
      assert.equal(moved.projectId, target);
      const stored = Option.getOrThrow(yield* repo.getRecordById(neighbor.id));
      const hidden = JSON.parse(stored.payloadJson!).hiddenLessons as Array<{
        lessonId: string;
        covered?: { layer: string; count?: number };
      }>;
      assert.equal(
        hidden.find((alias) => alias.lessonId === "11111111" && alias.covered?.layer === "seed")
          ?.covered?.count,
        2,
      );
      const entries = yield* peer.readRegisteredProjectLessons(caller, source, root);
      assert.isFalse(entries.some((entry) => entry.id === "11111111"));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([1, 2] as const)(
  "rejects cross-owner tail coverage on covered seed groups with %i appended copies",
  (extraCopies) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, seed, sourceOverlay } = yield* fixture;
      const caller = { ...operator, projectIds: [source] };
      const root = path.dirname(path.dirname(seed));
      const oneCopy = seeded + "- 11111111 Neighbor\n";
      const overlay = "## 2026-11-26\n\n- 11111111 Keep  original\n- 22222222 Keep original\n";
      yield* fs.writeFileString(seed, oneCopy);
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const ownerA = (yield* sim.list(caller, {})).records.find((r) => r.lessonId === "22222222")!;
      yield* sim.setScope(operator, {
        id: ownerA.id,
        requestId: "move-owner-a",
        expectedRevision: ownerA.revision,
        scope: "project",
        projectId: target,
      });
      yield* fs.writeFileString(sourceOverlay, overlay);
      const neighbor1 = (yield* sim.list(caller, {})).records.find(
        (r) => r.lessonId === "11111111",
      )!;
      yield* sim.setScope(operator, {
        id: neighbor1.id,
        requestId: "move-neighbor-1",
        expectedRevision: neighbor1.revision,
        scope: "project",
        projectId: target,
      });
      yield* fs.writeFileString(seed, oneCopy + "- 11111111 Neighbor\n".repeat(extraCopies));
      yield* fs.writeFileString(sourceOverlay, overlay + "- 33333333 Neighbor\n");
      const neighbor2 = (yield* sim.list(caller, {})).records.find(
        (r) => r.lessonId === "33333333",
      )!;
      const renameConflict = yield* sim
        .revise(caller, {
          id: neighbor2.id,
          requestId: "rename-neighbor-2",
          expectedRevision: neighbor2.revision,
          mode: "update_in_place",
          fields: { text: "Updated neighbor 2" },
        })
        .pipe(Effect.flip);
      assert.equal(renameConflict.reason, "concurrent_modification");
      const promoteConflict = yield* sim
        .setScope(operator, {
          id: neighbor2.id,
          requestId: "promote-neighbor-2",
          expectedRevision: neighbor2.revision,
          scope: "global",
        })
        .pipe(Effect.flip);
      assert.equal(promoteConflict.reason, "concurrent_modification");
      const visible = yield* sim.readRegisteredProjectLessons(caller, source, root);
      assert.deepEqual(
        visible.filter((entry) => entry.text === "Neighbor").map((entry) => entry.id),
        ["33333333"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "does not steal covered ownership of foreign-claimed hidden or shadowed seeds on departure",
  () =>
    Effect.gen(function* () {
      const { sim, restart } = yield* fixture;
      const caller = { ...operator, projectIds: [source] };
      const first = (yield* sim.list(caller, {})).records.find((r) => r.lessonId === "11223344")!;
      const second = (yield* sim.list(caller, {})).records.find((r) => r.lessonId === "55667788")!;

      // Trace 2A: original moved -> other created with same text -> other revises/moves -> original returns.
      const movedFirst = yield* sim.setScope(operator, {
        id: first.id,
        requestId: "move-first",
        expectedRevision: first.revision,
        scope: "project",
        projectId: target,
      });
      const duplicateHidden = yield* sim.create(caller, {
        requestId: "create-duplicate-hidden",
        scope: "project",
        projectId: source,
        fields: { text: first.text },
      });
      yield* sim.revise(caller, {
        id: duplicateHidden.id,
        requestId: "revise-duplicate-hidden",
        expectedRevision: duplicateHidden.revision,
        mode: "update_in_place",
        fields: { text: "Updated hidden duplicate" },
      });
      const duplicateHidden2 = yield* sim.create(caller, {
        requestId: "create-duplicate-hidden-2",
        scope: "project",
        projectId: source,
        fields: { text: first.text },
      });
      yield* sim.setScope(operator, {
        id: duplicateHidden2.id,
        requestId: "promote-duplicate-hidden-2",
        expectedRevision: duplicateHidden2.revision,
        scope: "global",
      });
      const returnedFirst = yield* (yield* restart).setScope(operator, {
        id: movedFirst.id,
        requestId: "return-first",
        expectedRevision: movedFirst.revision,
        scope: "project",
        projectId: source,
      });
      assert.equal(returnedFirst.projectId, source);

      // Trace 2B: original revised in place -> other created with old seed text -> departs -> original moves & returns.
      const revisedSecond = yield* sim.revise(caller, {
        id: second.id,
        requestId: "revise-second",
        expectedRevision: second.revision,
        mode: "update_in_place",
        fields: { text: "Different second text" },
      });
      const duplicateShadowed = yield* sim.create(caller, {
        requestId: "create-duplicate-shadowed",
        scope: "project",
        projectId: source,
        fields: { text: second.text },
      });
      yield* sim.revise(caller, {
        id: duplicateShadowed.id,
        requestId: "revise-duplicate-shadowed",
        expectedRevision: duplicateShadowed.revision,
        mode: "update_in_place",
        fields: { text: "Updated shadowed duplicate" },
      });
      const duplicateShadowed2 = yield* sim.create(caller, {
        requestId: "create-duplicate-shadowed-2",
        scope: "project",
        projectId: source,
        fields: { text: second.text },
      });
      yield* sim.setScope(operator, {
        id: duplicateShadowed2.id,
        requestId: "promote-duplicate-shadowed-2",
        expectedRevision: duplicateShadowed2.revision,
        scope: "global",
      });
      const movedSecond = yield* sim.setScope(operator, {
        id: revisedSecond.id,
        requestId: "move-second",
        expectedRevision: revisedSecond.revision,
        scope: "project",
        projectId: target,
      });
      const returnedSecond = yield* (yield* restart).setScope(operator, {
        id: movedSecond.id,
        requestId: "return-second",
        expectedRevision: movedSecond.revision,
        scope: "project",
        projectId: source,
      });
      assert.equal(returnedSecond.projectId, source);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["consecutive", "interleaved"] as const)(
  "keeps overlay removal and covered count aligned on %s multi-copy covered slots",
  (layout) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, restart, seed, sourceOverlay } = yield* fixture;
      const caller = { ...operator, projectIds: [source] };
      const root = path.dirname(path.dirname(seed));
      yield* fs.writeFileString(seed, seeded + "- 11111111 Neighbor\n");
      const ownerOverlay = "## 2026-11-26\n\n- 11111111 Keep  original\n- 22222222 Keep original\n";
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, ownerOverlay);
      const ownerA = (yield* sim.list(caller, {})).records.find((r) => r.lessonId === "22222222")!;
      yield* sim.setScope(operator, {
        id: ownerA.id,
        requestId: "move-owner-a",
        expectedRevision: ownerA.revision,
        scope: "project",
        projectId: target,
      });
      yield* fs.writeFileString(sourceOverlay, ownerOverlay);
      const neighbor = (yield* sim.list(caller, {})).records.find(
        (r) => r.lessonId === "11111111",
      )!;
      const revised = yield* sim.revise(caller, {
        id: neighbor.id,
        requestId: "revise-neighbor",
        expectedRevision: neighbor.revision,
        mode: "update_in_place",
        fields: { text: "Current neighbor" },
      });
      const revisedDoc = parseLessonsDocument(yield* fs.readFileString(sourceOverlay));
      const revisedLesson = revisedDoc.lessons.findLast(
        ({ entry }) => entry.id === "11111111" && entry.text === "Current neighbor",
      )!;
      const revisedBlock = [
        ...revisedDoc.lines.slice(
          revisedLesson.bulletLineIndex,
          revisedLesson.bulletEndLineIndex + 1,
        ),
        ...revisedLesson.metadataLineIndices.map((index) => revisedDoc.lines[index]!),
      ].join("\n");
      const twoCopyOverlay =
        layout === "consecutive"
          ? `## 2026-11-26\n\n${revisedBlock}\n${revisedBlock}\n`
          : `## 2026-11-26\n\n${revisedBlock}\n- 11111111 Keep  original\n${revisedBlock}\n`;
      yield* fs.writeFileString(sourceOverlay, twoCopyOverlay);
      const moved = yield* sim.setScope(operator, {
        id: revised.id,
        requestId: "move-neighbor",
        expectedRevision: revised.revision,
        scope: "project",
        projectId: target,
      });
      const remainingEntries = yield* (yield* restart).readRegisteredProjectLessons(
        caller,
        source,
        root,
      );
      assert.isFalse(remainingEntries.some((entry) => entry.id === "11111111"));
      const postMoveOverlay = (yield* fs.exists(sourceOverlay))
        ? yield* fs.readFileString(sourceOverlay)
        : "";
      const postMoveCopies = parseLessonsDocument(postMoveOverlay).lessons.filter(
        ({ entry }) => entry.id === "11111111" && entry.text === "Current neighbor",
      );
      if (layout === "consecutive") {
        assert.equal(postMoveCopies.length, 0);
        // Restoring the pre-move two-copy overlay must stay covered by count=2 and allow return.
        yield* fs.writeFileString(sourceOverlay, twoCopyOverlay);
        assert.isFalse(
          (yield* (yield* restart).readRegisteredProjectLessons(caller, source, root)).some(
            (entry) => entry.id === "11111111",
          ),
        );
        if (postMoveOverlay === "") {
          yield* fs.remove(sourceOverlay, { force: true });
        } else {
          yield* fs.writeFileString(sourceOverlay, postMoveOverlay);
        }
      } else {
        assert.equal(postMoveCopies.length, 2);
        // Removing ownerA's covered shadow leaves the two physical copies whose rawTotal must match count.
        yield* fs.writeFileString(
          sourceOverlay,
          postMoveOverlay.replace("- 11111111 Keep  original\n", ""),
        );
      }
      const returned = yield* (yield* restart).setScope(operator, {
        id: moved.id,
        requestId: "return-neighbor",
        expectedRevision: moved.revision,
        scope: "project",
        projectId: source,
      });
      assert.equal(returned.projectId, source);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["beneath shadow", "above shadow"] as const)(
  "covers matching seed when revising an un-owned overlay entry %s",
  (position) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sim, restart, seed, sourceOverlay } = yield* fixture;
      const caller = { ...operator, projectIds: [source] };
      const root = path.dirname(path.dirname(seed));
      yield* fs.writeFileString(seed, seeded + "- 11111111 Neighbor\n");
      const ownerOverlay = "## 2026-11-26\n\n- 11111111 Keep  original\n- 22222222 Keep original\n";
      yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
      yield* fs.writeFileString(sourceOverlay, ownerOverlay);
      const ownerA = (yield* sim.list(caller, {})).records.find((r) => r.lessonId === "22222222")!;
      yield* sim.setScope(operator, {
        id: ownerA.id,
        requestId: "move-owner-a",
        expectedRevision: ownerA.revision,
        scope: "project",
        projectId: target,
      });
      yield* fs.writeFileString(
        sourceOverlay,
        position === "beneath shadow"
          ? "## 2026-11-26\n\n- 11111111 Neighbor\n- 11111111 Keep  original\n"
          : "## 2026-11-26\n\n- 11111111 Keep  original\n- 11111111 Neighbor\n",
      );
      const neighbor = (yield* sim.list(caller, {})).records.find(
        (r) => r.lessonId === "11111111",
      )!;
      const revised = yield* sim.revise(caller, {
        id: neighbor.id,
        requestId: "revise-neighbor",
        expectedRevision: neighbor.revision,
        mode: "update_in_place",
        fields: { text: "Revised neighbor" },
      });
      yield* sim.setScope(operator, {
        id: revised.id,
        requestId: "move-neighbor",
        expectedRevision: revised.revision,
        scope: "project",
        projectId: target,
      });
      const peer = yield* restart;
      const entries = yield* peer.readRegisteredProjectLessons(caller, source, root);
      assert.isFalse(entries.some((entry) => entry.id === "11111111"));
      assert.isFalse(
        (yield* peer.list(caller, {})).records.some((record) => record.lessonId === "11111111"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["moved from target", "demoted from global", "created in source"] as const)(
  "rejects unmaterialized legacy mutations against SQL-owned %s slots after unmanaged overlay edits",
  (origin) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { sim, repo, sql, targetSeed, sourceOverlay } = yield* fixture;
      let owner;
      if (origin === "moved from target") {
        yield* fs.writeFileString(targetSeed, "## 2026-11-26\n\n- 99887766 Target seed lesson\n");
        const targetRecord = (yield* sim.list(operator, { projectIds: [target] })).records.find(
          (record) => record.lessonId === "99887766",
        )!;
        owner = yield* sim.setScope(operator, {
          id: targetRecord.id,
          requestId: "move-target-into-source",
          expectedRevision: targetRecord.revision,
          scope: "project",
          projectId: source,
        });
      } else if (origin === "demoted from global") {
        const globalRecord = yield* sim.create(operator, {
          requestId: "create-global-origin",
          scope: "global",
          fields: { text: "Global origin lesson" },
        });
        owner = yield* sim.setScope(operator, {
          id: globalRecord.id,
          requestId: "demote-global-into-source",
          expectedRevision: globalRecord.revision,
          scope: "project",
          projectId: source,
        });
      } else {
        owner = yield* sim.create(operator, {
          requestId: "create-source-origin",
          scope: "project",
          projectId: source,
          fields: { text: "Source origin lesson" },
        });
      }

      const unmanagedOverlay = `## 2026-11-26\n\n${formatLessonBulletLine(owner.lessonId, "Unmanaged edit without simId")}\n`;
      yield* fs.writeFileString(sourceOverlay, unmanagedOverlay);

      const forgedId = simLegacyRecordKey(source, owner.lessonId);
      assert.notEqual(forgedId, owner.id);

      const forgedCalls = [
        sim.revise(operator, {
          id: forgedId,
          requestId: "forged-revise-in-place",
          expectedRevision: 1,
          mode: "update_in_place",
          fields: { text: "Hijacked in place" },
        }),
        sim.revise(operator, {
          id: forgedId,
          requestId: "forged-revise-supersede",
          expectedRevision: 1,
          mode: "supersede",
          fields: { text: "Hijacked supersede" },
        }),
        sim.setStatus(operator, {
          id: forgedId,
          requestId: "forged-set-status",
          expectedRevision: 1,
          status: "retired",
        }),
        sim.setScope(operator, {
          id: forgedId,
          requestId: "forged-set-scope-global",
          expectedRevision: 1,
          scope: "global",
        }),
        sim.setScope(operator, {
          id: forgedId,
          requestId: "forged-set-scope-target",
          expectedRevision: 1,
          scope: "project",
          projectId: target,
        }),
        sim.recordObservation(operator, {
          id: forgedId,
          requestId: "forged-record-observation",
          model: "model-a",
          result: "pass",
          summary: "Hijacked observation",
        }),
      ];

      for (const call of forgedCalls) {
        const failed = yield* call.pipe(Effect.flip);
        assert.equal(failed.reason, "not_found");
      }

      const rows = yield* sql<{ readonly record_id: string }>`
        SELECT record_id FROM sim_memory_records WHERE lesson_id = ${owner.lessonId} ORDER BY record_id
      `;
      assert.deepEqual(rows, [{ record_id: owner.id }]);
      assert.isTrue(Option.isNone(yield* repo.getRecordById(forgedId)));
      assert.equal(yield* fs.readFileString(sourceOverlay), unmanagedOverlay);

      const listed = (yield* sim.list(operator, { projectIds: [source] })).records;
      const reconciled = listed.find((record) => record.id === owner.id);
      assert.isDefined(reconciled);
      assert.equal(reconciled.text, "Unmanaged edit without simId");
      assert.equal(reconciled.revision, owner.revision + 1);
      assert.isUndefined(listed.find((record) => record.id === forgedId));

      const revised = yield* sim.revise(operator, {
        id: owner.id,
        requestId: "legit-revise-after-forged",
        expectedRevision: reconciled.revision,
        mode: "update_in_place",
        fields: { text: "Legitimately revised" },
      });
      assert.equal(revised.revision, reconciled.revision + 1);

      const observed = yield* sim.recordObservation(operator, {
        id: owner.id,
        requestId: "legit-observe-after-forged",
        model: "model-a",
        result: "pass",
        summary: "Legit observation",
      });
      assert.equal(observed.id, owner.id);
      assert.equal(observed.modelStats[0]?.passes, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["unmanaged foreign claim", "foreign simId", "same-id stamped simId"] as const)(
  "rejects raced unmaterialized loadState when %s appears after locateLegacy",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let getCount = 0;
      let hook: Effect.Effect<void> = Effect.void;
      const { sim, restart, repo, sql, sourceOverlay } = yield* makeFixture({
        onProjectGet: (projectId) =>
          projectId === source && ++getCount === 2 ? hook : Effect.void,
      });
      const peer = yield* restart;
      const sourceCaller = { ...operator, projectIds: [source] };

      let lessonId: string;
      let expectedOwnerId: string;
      let targetId: string;
      if (scenario === "same-id stamped simId") {
        lessonId = "11223344";
        targetId = simLegacyRecordKey(source, lessonId);
        expectedOwnerId = targetId;
        hook = peer
          .revise(sourceCaller, {
            id: targetId,
            requestId: "peer-stamp-same-id",
            expectedRevision: 1,
            mode: "update_in_place",
            fields: { text: "Stamped by peer" },
          })
          .pipe(Effect.asVoid, Effect.orDie);
      } else {
        const globalRecord = yield* peer.create(operator, {
          requestId: "raced-global-owner",
          scope: "global",
          fields: { text: "Global raced lesson" },
        });
        lessonId = globalRecord.lessonId;
        expectedOwnerId = globalRecord.id;
        targetId = simLegacyRecordKey(source, lessonId);
        yield* fs.makeDirectory(path.dirname(sourceOverlay), { recursive: true });
        yield* fs.writeFileString(
          sourceOverlay,
          `## 2026-11-26\n\n${formatLessonBulletLine(lessonId, "Unmanaged placeholder")}\n`,
        );
        hook = Effect.gen(function* () {
          yield* fs.remove(sourceOverlay, { force: true });
          yield* peer.setScope(operator, {
            id: globalRecord.id,
            requestId: "peer-demote-raced-owner",
            expectedRevision: globalRecord.revision,
            scope: "project",
            projectId: source,
          });
          if (scenario === "unmanaged foreign claim") {
            yield* fs.writeFileString(
              sourceOverlay,
              `## 2026-11-26\n\n${formatLessonBulletLine(lessonId, "Unmanaged edit after demotion")}\n`,
            );
          }
        }).pipe(Effect.orDie);
      }

      getCount = 0;
      const failed = yield* sim
        .recordObservation(sourceCaller, {
          id: targetId,
          requestId: "raced-legacy-observation",
          model: "model-a",
          result: "pass",
          summary: "Should fail closed in loadState",
        })
        .pipe(Effect.flip);
      assert.equal(failed.reason, "not_found");

      const rows = yield* sql<{ readonly record_id: string }>`
        SELECT record_id FROM sim_memory_records WHERE lesson_id = ${lessonId} ORDER BY record_id
      `;
      assert.deepEqual(rows, [{ record_id: expectedOwnerId }]);
      assert.isTrue(Option.isSome(yield* repo.getRecordById(expectedOwnerId)));
      assert.isDefined(
        (yield* peer.list(operator, { projectIds: [source] })).records.find(
          (record) => record.id === expectedOwnerId,
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "allows recordObservation when a peer materializes the same legacy record without simId between locateLegacy and loadState",
  () =>
    Effect.gen(function* () {
      let getCount = 0;
      let hook: Effect.Effect<void> = Effect.void;
      const { sim, restart } = yield* makeFixture({
        onProjectGet: (projectId) =>
          projectId === source && ++getCount === 2 ? hook : Effect.void,
      });
      const peer = yield* restart;
      const sourceCaller = { ...operator, projectIds: [source] };
      const legacyId = simLegacyRecordKey(source, "11223344");
      hook = peer.list(sourceCaller, { projectIds: [source] }).pipe(Effect.asVoid, Effect.orDie);
      getCount = 0;

      const observed = yield* sim.recordObservation(sourceCaller, {
        id: legacyId,
        requestId: "benign-materialization-race",
        model: "model-a",
        result: "pass",
        summary: "Observed across benign materialization",
      });
      assert.equal(observed.id, legacyId);
      assert.equal(observed.revision, 1);
      assert.equal(observed.modelStats[0]?.passes, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "round-trips optional injectionPolicy through overlay, ledger present, promotion, graduated preservation, and global scope",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { sim, repo, sourceOverlay } = yield* makeFixture();
      const sourceCaller = { ...operator, projectIds: [source] };
      const initialPolicy = {
        status: "candidate" as const,
        providers: ["codex", "claude"],
      };
      const created = yield* sim.create(sourceCaller, {
        requestId: "policy-create",
        scope: "project",
        projectId: source,
        fields: {
          text: "Scoped policy lesson",
          providerInstanceId: ProviderInstanceId.make("source-provider"),
          domain: "coding",
          paths: ["apps/server/src/ws.ts"],
          injectionPolicy: initialPolicy,
        },
      });
      assert.deepEqual(created.injectionPolicy, initialPolicy);
      assert.equal(created.status, "active");
      assert.equal(created.providerInstanceId, "source-provider");

      const overlayRaw = yield* fs.readFileString(sourceOverlay);
      const parsedOverlay = parseLessonsDocument(overlayRaw, false);
      const stored = parsedOverlay.lessons.find((entry) => entry.entry.id === created.lessonId);
      assert.isDefined(stored);
      assert.deepEqual(stored?.rawMetadata?.injectionPolicy, initialPolicy);

      const listed = yield* sim.list(sourceCaller, { projectIds: [source] });
      const listedRecord = listed.records.find((record) => record.id === created.id);
      assert.deepEqual(listedRecord?.injectionPolicy, initialPolicy);
      assert.equal(listedRecord?.providerInstanceId, "source-provider");

      yield* sim.recordObservation(sourceCaller, {
        requestId: "policy-base-fail",
        id: created.id,
        model: "gpt-5.4",
        providerInstanceId: ProviderInstanceId.make("codex"),
        result: "fail",
        summary: "[case=policy-roundtrip exit=1] policy round-trip test exited 1",
      });
      const baseRow = (yield* repo.listOutcomes({
        recordId: created.id,
        revision: created.revision,
      }))[0]!;
      yield* sim.recordObservation(sourceCaller, {
        requestId: "policy-probe-pass",
        id: created.id,
        model: "gpt-5.4",
        providerInstanceId: ProviderInstanceId.make("codex"),
        result: "pass",
        summary: "[case=policy-roundtrip exit=0] policy round-trip test exited 0",
      });
      const probeRow = (yield* repo.listOutcomes({
        recordId: created.id,
        revision: created.revision,
      })).find((row) => row.result === "pass")!;
      yield* repo.recordOutcome({
        recordId: probeRow.recordId,
        revision: probeRow.revision,
        model: probeRow.model,
        ...(probeRow.providerInstanceId === undefined
          ? {}
          : { providerInstanceId: probeRow.providerInstanceId }),
        evidenceKey: probeRow.evidenceKey,
        source: probeRow.source,
        result: probeRow.result,
        summary: probeRow.summary,
        observedAt: DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(baseRow.observedAt), { seconds: 1 }),
        ),
      });
      const promoted = yield* sim.revise(sourceCaller, {
        requestId: "policy-promote",
        id: created.id,
        expectedRevision: created.revision,
        mode: "update_in_place",
        fields: { text: created.text },
        promoteWith: {
          baselineRequestId: "policy-base-fail",
          probeRequestId: "policy-probe-pass",
        },
      });
      assert.equal(promoted.injectionPolicy?.status, "active");
      assert.equal(promoted.injectionPolicy?.verifiedRevision, 2);
      assert.deepEqual(promoted.injectionPolicy?.providers, ["codex", "claude"]);

      const graduatedPolicy = {
        status: "graduated" as const,
        providers: ["codex"],
      };
      const revised = yield* sim.revise(sourceCaller, {
        requestId: "policy-revise",
        id: created.id,
        expectedRevision: promoted.revision,
        mode: "update_in_place",
        fields: {
          text: "Scoped policy lesson updated",
          providerInstanceId: ProviderInstanceId.make("source-provider"),
          domain: "coding",
          paths: ["apps/server/src/ws.ts"],
          injectionPolicy: graduatedPolicy,
        },
      });
      assert.equal(revised.status, "revised");
      assert.deepEqual(revised.injectionPolicy, graduatedPolicy);
      assert.equal(revised.providerInstanceId, "source-provider");

      const omitted = yield* sim.revise(sourceCaller, {
        requestId: "policy-omit-preserves-graduated",
        id: created.id,
        expectedRevision: revised.revision,
        mode: "update_in_place",
        fields: {
          text: "Scoped policy lesson omitted policy",
          providerInstanceId: ProviderInstanceId.make("source-provider"),
          domain: "coding",
          paths: ["apps/server/src/ws.ts"],
        },
      });
      assert.deepEqual(omitted.injectionPolicy, graduatedPolicy);
      const omittedOverlay = parseLessonsDocument(yield* fs.readFileString(sourceOverlay), false);
      const omittedEntry = omittedOverlay.lessons.find(
        (entry) => entry.entry.id === created.lessonId,
      );
      assert.deepEqual(omittedEntry?.rawMetadata?.injectionPolicy, graduatedPolicy);

      const globalRecord = yield* sim.create(operator, {
        requestId: "policy-global",
        scope: "global",
        fields: {
          text: "Global policy lesson",
          providerInstanceId: ProviderInstanceId.make("origin-provider"),
          domain: "testing",
          injectionPolicy: {
            status: "archived",
            providers: ["antigravity"],
          },
        },
      });
      const globalListed = (yield* sim.list(operator, { projectIds: [source] })).records.find(
        (record) => record.id === globalRecord.id,
      );
      assert.deepEqual(globalListed?.injectionPolicy, {
        status: "archived",
        providers: ["antigravity"],
      });
      assert.equal(globalListed?.providerInstanceId, "origin-provider");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "lists malformed injectionPolicy lessons with an invalid marker without raw policy leakage while failing closed on unfixed writes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { seed, sim } = yield* makeFixture();
      const sourceCaller = { ...operator, projectIds: [source] };
      const badLessonId = "bad01234";
      const nullPolicyLessonId = "bad05678";
      const badSeed =
        `${seeded}` +
        `- [${badLessonId}] Lesson with malformed policy\n  <!-- ec_lesson: {"domain":"coding","injectionPolicy":{"status":"bogus-status-raw","evidence":["secret-bad-evidence"]}} -->\n` +
        `- [${nullPolicyLessonId}] Lesson with null policy\n  <!-- ec_lesson: {"domain":"coding","injectionPolicy":null} -->\n`;
      yield* fs.writeFileString(seed, badSeed);
      const listed = yield* sim.list(sourceCaller, { projectIds: [source] });
      const badRecord = listed.records.find((record) => record.lessonId === badLessonId);
      const nullPolicyRecord = listed.records.find(
        (record) => record.lessonId === nullPolicyLessonId,
      );
      assert.isDefined(badRecord);
      assert.isUndefined(badRecord.injectionPolicy);
      assert.equal(badRecord.injectionPolicyInvalid, true);
      assert.notInclude(JSON.stringify(badRecord), "bogus-status-raw");
      assert.notInclude(JSON.stringify(badRecord), "secret-bad-evidence");
      assert.isDefined(nullPolicyRecord);
      assert.isUndefined(nullPolicyRecord.injectionPolicy);
      assert.equal(nullPolicyRecord.injectionPolicyInvalid, true);

      const reviseFailure = yield* sim
        .revise(sourceCaller, {
          requestId: "bad-policy-revise",
          id: simLegacyRecordKey(source, badLessonId),
          expectedRevision: 1,
          mode: "update_in_place",
          fields: { text: "Attempt overwrite without fixing policy" },
        })
        .pipe(Effect.flip);
      assert.equal(reviseFailure.reason, "invalid_input");

      const statusFailure = yield* sim
        .setStatus(sourceCaller, {
          requestId: "bad-policy-retire",
          id: simLegacyRecordKey(source, badLessonId),
          expectedRevision: 1,
          status: "retired",
        })
        .pipe(Effect.flip);
      assert.equal(statusFailure.reason, "invalid_input");

      const scopeFailure = yield* sim
        .setScope(sourceCaller, {
          requestId: "bad-policy-global",
          id: simLegacyRecordKey(source, badLessonId),
          expectedRevision: 1,
          scope: "global",
        })
        .pipe(Effect.flip);
      assert.equal(scopeFailure.reason, "invalid_input");
      assert.equal(yield* fs.readFileString(seed), badSeed);

      const repaired = yield* sim.revise(sourceCaller, {
        requestId: "bad-policy-repair",
        id: simLegacyRecordKey(source, badLessonId),
        expectedRevision: 1,
        mode: "update_in_place",
        fields: {
          text: "Lesson with repaired policy",
          domain: "coding",
          injectionPolicy: { status: "candidate" },
        },
      });
      assert.deepEqual(repaired.injectionPolicy, { status: "candidate" });
      assert.isUndefined(repaired.injectionPolicyInvalid);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces Phase 2 candidate default, rejects unverified active flags, promotes only from distinct same-revision manual fail->pass evidence, and preserves policy controls",
  () =>
    Effect.gen(function* () {
      const { sim, repo, seed } = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const sourceCaller = { ...operator, projectIds: [source] };
      const providerCodex = ProviderInstanceId.make("codex");
      const providerClaude = ProviderInstanceId.make("claude");

      // Legacy policy-less seed entry remains grandfathered (no policy synthesized on list).
      const legacyList = yield* sim.list(sourceCaller, { projectIds: [source] });
      const legacyEntry = legacyList.records.find((r) => r.lessonId === "11223344");
      assert.isDefined(legacyEntry);
      assert.isUndefined(legacyEntry.injectionPolicy);

      // New service create starts as candidate pending proof.
      const created = yield* sim.create(sourceCaller, {
        requestId: "p2-create",
        scope: "project",
        projectId: source,
        fields: {
          text: "Require manual fail then pass before strict activation",
          domain: "coding",
          roles: ["coder"],
          paths: ["apps/server/src/ws.ts"],
          severity: "high",
          injectionPolicy: { status: "candidate", providers: ["codex"] } as never,
        },
      });
      assert.deepEqual(created.injectionPolicy, { status: "candidate", providers: ["codex"] });

      // Caller cannot supply active status or forged verification fields on create.
      for (const forged of [
        { status: "active" },
        { status: "candidate", verifiedRevision: 1 },
        { status: "candidate", lastVerified: "2026-12-01" },
        { status: "candidate", evidence: ["obs:forged"] },
      ]) {
        const rejected = yield* sim
          .create(sourceCaller, {
            requestId: `p2-forged-${JSON.stringify(forged)}`,
            scope: "project",
            projectId: source,
            fields: { text: "Forged policy", injectionPolicy: forged as never },
          })
          .pipe(Effect.flip);
        assert.equal(rejected.reason, "invalid_input");
      }

      // Default create with omitted injectionPolicy also starts as candidate.
      const defaultCreated = yield* sim.create(sourceCaller, {
        requestId: "p2-default-create",
        scope: "project",
        projectId: source,
        fields: { text: "Default candidate lesson", domain: "coding" },
      });
      assert.deepEqual(defaultCreated.injectionPolicy, { status: "candidate" });

      // Ordinary revise on candidate or policy-less entry stays/starts candidate and rejects active flags.
      const activeReviseErr = yield* sim
        .revise(sourceCaller, {
          requestId: "p2-ordinary-active",
          id: created.id,
          expectedRevision: created.revision,
          mode: "update_in_place",
          fields: {
            text: created.text,
            injectionPolicy: { status: "active" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(activeReviseErr.reason, "invalid_input");

      const legacyEdited = yield* sim.revise(sourceCaller, {
        requestId: "p2-legacy-edit",
        id: simLegacyRecordKey(source, "11223344"),
        expectedRevision: 1,
        mode: "update_in_place",
        fields: { text: "Updated legacy seed text" },
      });
      assert.deepEqual(legacyEdited.injectionPolicy, { status: "candidate" });

      // Record invalid/mismatched observations for promotion checks.
      const baseFields = { text: created.text };
      yield* Effect.provide(
        Effect.gen(function* () {
          // Baseline fail with blank/generic summary, then concrete fail.
          yield* sim.recordObservation(sourceCaller, {
            requestId: "p2-generic-fail",
            id: created.id,
            model: "gpt-5.4",
            providerInstanceId: providerCodex,
            result: "fail",
            summary: "fail",
          });
          yield* sim.recordObservation(sourceCaller, {
            requestId: "p2-base-fail",
            id: created.id,
            model: "gpt-5.4",
            providerInstanceId: providerCodex,
            result: "fail",
            summary: "[case=ws-retry exit=1] websocket retry test returned exit code 1",
          });
        }),
        Layer.empty,
      );
      // Same-ms pass tied with baseline fail must be rejected; use repo to insert exact timestamp tie and later pass.
      const baseOutcomes = yield* repo.listOutcomes({
        recordId: created.id,
        revision: created.revision,
      });
      const baseRow = baseOutcomes.find((o) => o.summary.includes("exit code 1"))!;
      const baseObservedAt = DateTime.makeUnsafe(baseRow.observedAt);
      const laterIso = DateTime.formatIso(DateTime.add(baseObservedAt, { seconds: 1 }));
      const earlierIso = DateTime.formatIso(DateTime.subtract(baseObservedAt, { seconds: 1 }));

      // Same-requestId reuse, generic summary, wrong order, model/provider mismatch, missing provider, and shared auto outcome must fail.
      const dupKeyErr = yield* sim
        .revise(sourceCaller, {
          requestId: "p2-promo-dup-key",
          id: created.id,
          expectedRevision: created.revision,
          mode: "update_in_place",
          fields: baseFields,
          promoteWith: { baselineRequestId: "p2-base-fail", probeRequestId: " p2-base-fail " },
        } as never)
        .pipe(Effect.flip);
      assert.equal(dupKeyErr.reason, "invalid_input");

      // Record tied, earlier, wrong-provider, wrong-model, and valid probe passes directly with controlled observedAt.
      const recordManualAt = (
        requestId: string,
        result: "pass" | "fail",
        model: string,
        providerInstanceId: ProviderInstanceId | undefined,
        summary: string,
        observedAt: string,
      ) =>
        Effect.gen(function* () {
          const obs = yield* sim.recordObservation(sourceCaller, {
            requestId,
            id: created.id,
            model,
            ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
            result,
            summary,
          });
          // Override timestamp via repo upsert to test exact ordering deterministically.
          const rows = yield* repo.listOutcomes({
            recordId: created.id,
            revision: created.revision,
          });
          const row = rows.find((r) => r.summary === summary && r.result === result)!;
          yield* repo.recordOutcome({
            recordId: row.recordId,
            revision: row.revision,
            model: row.model,
            ...(row.providerInstanceId === undefined
              ? {}
              : { providerInstanceId: row.providerInstanceId }),
            evidenceKey: row.evidenceKey,
            source: row.source,
            result: row.result,
            summary: row.summary,
            observedAt,
          });
          return obs;
        });

      yield* recordManualAt(
        "p2-tie-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "[case=ws-retry exit=0] tied ms",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-early-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "[case=ws-retry exit=0] earlier",
        earlierIso,
      );
      yield* recordManualAt(
        "p2-wrong-provider",
        "pass",
        "gpt-5.4",
        providerClaude,
        "[case=ws-retry exit=0] claude",
        laterIso,
      );
      yield* recordManualAt(
        "p2-wrong-model",
        "pass",
        "gpt-5.4-mini",
        providerCodex,
        "[case=ws-retry exit=0] mini model",
        laterIso,
      );
      yield* recordManualAt("p2-generic-pass", "pass", "gpt-5.4", providerCodex, "pass", laterIso);
      yield* recordManualAt(
        "p2-repeated-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "passed passed",
        laterIso,
      );
      yield* recordManualAt(
        "p2-repeated-punct-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "Passed. Passed!",
        laterIso,
      );
      yield* recordManualAt(
        "p2-repeated-underscore-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "PASS_PASS",
        laterIso,
      );
      yield* recordManualAt(
        "p2-generic-pair-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "passed / failed",
        laterIso,
      );
      yield* recordManualAt(
        "p2-generic-multi-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "TEST passed, ok!",
        laterIso,
      );
      yield* recordManualAt(
        "p2-generic-na-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "N/A, n/a — none",
        laterIso,
      );
      yield* recordManualAt(
        "p2-repeated-word-base",
        "fail",
        "gpt-5.4",
        providerCodex,
        "failed failed",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-generic-repeat-base",
        "fail",
        "gpt-5.4",
        providerCodex,
        "FAILED, failed!",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-generic-words-base",
        "fail",
        "gpt-5.4",
        providerCodex,
        "pass / fail ok",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-probe-passed-label",
        "pass",
        "gpt-5.4",
        providerCodex,
        "Probe passed",
        laterIso,
      );
      yield* recordManualAt(
        "p2-probe-bare-stage",
        "pass",
        "gpt-5.4",
        providerCodex,
        "Probe check: result passed",
        laterIso,
      );
      yield* recordManualAt(
        "p2-probe-filler-stage",
        "pass",
        "gpt-5.4",
        providerCodex,
        "The probe has passed now",
        laterIso,
      );
      yield* recordManualAt(
        "p2-probe-single-descriptor",
        "pass",
        "gpt-5.4",
        providerCodex,
        "Probe passed: retry ok timeout",
        laterIso,
      );
      yield* recordManualAt(
        "p2-baseline-failed-label",
        "fail",
        "gpt-5.4",
        providerCodex,
        "Baseline failed",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-baseline-bare-stage",
        "fail",
        "gpt-5.4",
        providerCodex,
        "Baseline test run: failed",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-baseline-filler-stage",
        "fail",
        "gpt-5.4",
        providerCodex,
        "The baseline has failed again",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-baseline-single-descriptor",
        "fail",
        "gpt-5.4",
        providerCodex,
        "Baseline failed: retry timeout",
        baseRow.observedAt,
      );
      yield* recordManualAt(
        "p2-same-summary-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "[case=ws-retry exit=1] websocket retry test returned exit code 1",
        laterIso,
      );
      // Shared automatic run outcome must be rejected even with same model/provider and later timestamp.
      const autoRun = {
        threadId: "thread-auto" as never,
        runId: "run-auto" as never,
        model: "gpt-5.4",
        providerInstanceId: providerCodex,
      };
      yield* sim.recordInjection(autoRun, [created.id]).pipe(
        Effect.provideService(Sim.SimMemoryAcceptedSelection, {
          run: autoRun,
          records: [{ recordId: created.id, revision: created.revision }],
        }),
      );
      yield* sim.recordRunOutcome(autoRun, {
        key: "auto-verify-pass",
        source: "verify",
        result: "pass",
        summary: "[case=ws-retry exit=0] automatic verification passed",
        at: laterIso,
      });
      yield* recordManualAt(
        "p2-valid-pass",
        "pass",
        "gpt-5.4",
        providerCodex,
        "[case=ws-retry exit=0] passed after applying rule",
        laterIso,
      );
      // Wrong record observation (on defaultCreated) must not promote created.
      yield* sim.recordObservation(sourceCaller, {
        requestId: "p2-other-record-pass",
        id: defaultCreated.id,
        model: "gpt-5.4",
        providerInstanceId: providerCodex,
        result: "pass",
        summary: "[case=ws-retry exit=0] other record passed",
      });

      for (const [label, probeRequestId] of [
        ["tie", "p2-tie-pass"],
        ["earlier", "p2-early-pass"],
        ["wrong-provider", "p2-wrong-provider"],
        ["wrong-model", "p2-wrong-model"],
        ["generic-pass", "p2-generic-pass"],
        ["repeated-pass", "p2-repeated-pass"],
        ["repeated-punct-pass", "p2-repeated-punct-pass"],
        ["repeated-underscore-pass", "p2-repeated-underscore-pass"],
        ["generic-pair-pass", "p2-generic-pair-pass"],
        ["generic-multi-pass", "p2-generic-multi-pass"],
        ["generic-na-pass", "p2-generic-na-pass"],
        ["probe-passed-label", "p2-probe-passed-label"],
        ["probe-bare-stage", "p2-probe-bare-stage"],
        ["probe-filler-stage", "p2-probe-filler-stage"],
        ["probe-single-descriptor", "p2-probe-single-descriptor"],
        ["same-summary", "p2-same-summary-pass"],
        ["other-record", "p2-other-record-pass"],
        ["auto-run", "auto-verify-pass"],
      ] as const) {
        const err = yield* sim
          .revise(sourceCaller, {
            requestId: `p2-reject-${label}`,
            id: created.id,
            expectedRevision: created.revision,
            mode: "update_in_place",
            fields: baseFields,
            promoteWith: { baselineRequestId: "p2-base-fail", probeRequestId },
          } as never)
          .pipe(Effect.flip);
        assert.equal(err.reason, "invalid_input", `expected invalid_input for ${label}`);
      }

      for (const [label, baselineRequestId] of [
        ["generic-base", "p2-generic-fail"],
        ["repeated-word-base", "p2-repeated-word-base"],
        ["generic-repeat-base", "p2-generic-repeat-base"],
        ["generic-words-base", "p2-generic-words-base"],
        ["baseline-failed-label", "p2-baseline-failed-label"],
        ["baseline-bare-stage", "p2-baseline-bare-stage"],
        ["baseline-filler-stage", "p2-baseline-filler-stage"],
        ["baseline-single-descriptor", "p2-baseline-single-descriptor"],
      ] as const) {
        const err = yield* sim
          .revise(sourceCaller, {
            requestId: `p2-reject-${label}`,
            id: created.id,
            expectedRevision: created.revision,
            mode: "update_in_place",
            fields: baseFields,
            promoteWith: { baselineRequestId, probeRequestId: "p2-valid-pass" },
          } as never)
          .pipe(Effect.flip);
        assert.equal(err.reason, "invalid_input", `expected invalid_input for ${label}`);
      }

      // Unsupported edits, supersede mode, and caller injectionPolicy during promotion must fail.
      for (const [label, overrides] of [
        ["text-change", { fields: { text: "Changed text on promotion" } }],
        ["domain-change", { fields: { text: created.text, domain: "ui" } }],
        ["paths-clear", { fields: { text: created.text, paths: [] } }],
        [
          "caller-policy",
          { fields: { text: created.text, injectionPolicy: { status: "active" } } },
        ],
        ["supersede-mode", { mode: "supersede" as const }],
      ] as const) {
        const err = yield* sim
          .revise(sourceCaller, {
            requestId: `p2-unsupported-${label}`,
            id: created.id,
            expectedRevision: created.revision,
            mode: "update_in_place",
            fields: baseFields,
            promoteWith: { baselineRequestId: "p2-base-fail", probeRequestId: "p2-valid-pass" },
            ...overrides,
          } as never)
          .pipe(Effect.flip);
        assert.equal(err.reason, "invalid_input", `expected invalid_input for ${label}`);
      }

      // Valid promotion preserves fields/restrictions and server-stamps active, verifiedRevision, date, opaque evidence refs.
      const promoteInput = {
        requestId: "p2-promote-ok",
        id: created.id,
        expectedRevision: created.revision,
        mode: "update_in_place" as const,
        fields: { text: created.text },
        promoteWith: { baselineRequestId: "p2-base-fail", probeRequestId: "p2-valid-pass" },
      };
      const promoted = yield* sim.revise(sourceCaller, promoteInput as never);
      assert.equal(promoted.revision, 2);
      assert.equal(promoted.status, "revised");
      assert.equal(promoted.domain, "coding");
      assert.deepEqual(promoted.roles, ["coder"]);
      assert.deepEqual(promoted.paths, ["apps/server/src/ws.ts"]);
      assert.equal(promoted.severity, "high");
      assert.equal(promoted.injectionPolicy?.status, "active");
      assert.equal(promoted.injectionPolicy?.verifiedRevision, 2);
      assert.deepEqual(promoted.injectionPolicy?.providers, ["codex"]);
      assert.match(promoted.injectionPolicy?.lastVerified ?? "", /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(promoted.injectionPolicy?.evidence?.length, 2);
      const serializedPolicy = JSON.stringify(promoted.injectionPolicy);
      assert.notInclude(serializedPolicy, "p2-base-fail");
      assert.notInclude(serializedPolicy, "p2-valid-pass");
      assert.notInclude(serializedPolicy, "ws-retry");
      assert.notInclude(serializedPolicy, "exit code");
      assert.notInclude(serializedPolicy, "applying rule");

      // Exact replay is idempotent; reusing requestId with different promoteWith fails.
      const replayed = yield* sim.revise(sourceCaller, promoteInput as never);
      assert.deepEqual(replayed, promoted);
      const conflictReplay = yield* sim
        .revise(sourceCaller, {
          ...promoteInput,
          promoteWith: { baselineRequestId: "p2-base-fail", probeRequestId: "p2-wrong-model" },
        } as never)
        .pipe(Effect.flip);
      assert.equal(conflictReplay.reason, "invalid_input");

      // Moving a promoted project lesson to global bumps revision and never promotes global scope implicitly.
      const movedGlobal = yield* sim.setScope(operator, {
        requestId: "p2-move-global",
        id: promoted.id,
        expectedRevision: promoted.revision,
        scope: "global",
      });
      assert.equal(movedGlobal.scope, "global");
      assert.equal(movedGlobal.revision, 3);
      assert.notEqual(movedGlobal.injectionPolicy?.verifiedRevision, movedGlobal.revision);

      // Reusing old revision 1 observations on revision 3 must fail.
      const staleProofErr = yield* sim
        .revise(operator, {
          requestId: "p2-stale-proof",
          id: movedGlobal.id,
          expectedRevision: movedGlobal.revision,
          mode: "update_in_place",
          fields: { text: movedGlobal.text },
          promoteWith: { baselineRequestId: "p2-base-fail", probeRequestId: "p2-valid-pass" },
        } as never)
        .pipe(Effect.flip);
      assert.equal(staleProofErr.reason, "invalid_input");

      // Ordinary content edit demotes back to candidate while preserving providers and clearing stale proof.
      const edited = yield* sim.revise(operator, {
        requestId: "p2-edit-after-promote",
        id: movedGlobal.id,
        expectedRevision: movedGlobal.revision,
        mode: "update_in_place",
        fields: { text: "Edited text requires fresh evidence" },
      });
      assert.deepEqual(edited.injectionPolicy, { status: "candidate", providers: ["codex"] });

      // Archived/graduated controls survive omitted injectionPolicy on revise and supersede, and block direct promotion.
      const archived = yield* sim.create(operator, {
        requestId: "p2-create-archived",
        scope: "global",
        fields: {
          text: "Archived policy rule",
          injectionPolicy: { status: "archived", providers: ["codex"] },
        },
      });
      const archivedEdited = yield* sim.revise(operator, {
        requestId: "p2-archived-edit-omit",
        id: archived.id,
        expectedRevision: archived.revision,
        mode: "update_in_place",
        fields: { text: "Archived policy rule edited" },
      });
      assert.deepEqual(archivedEdited.injectionPolicy, {
        status: "archived",
        providers: ["codex"],
      });
      const archivedSuperseded = yield* sim.revise(operator, {
        requestId: "p2-archived-supersede-omit",
        id: archivedEdited.id,
        expectedRevision: archivedEdited.revision,
        mode: "supersede",
        fields: { text: "Archived policy rule replaced" },
      });
      assert.deepEqual(archivedSuperseded.injectionPolicy, {
        status: "archived",
        providers: ["codex"],
      });
      const promoteArchivedErr = yield* sim
        .revise(operator, {
          requestId: "p2-promote-archived",
          id: archivedSuperseded.id,
          expectedRevision: archivedSuperseded.revision,
          mode: "update_in_place",
          fields: { text: archivedSuperseded.text },
          promoteWith: { baselineRequestId: "p2-base-fail", probeRequestId: "p2-valid-pass" },
        } as never)
        .pipe(Effect.flip);
      assert.equal(promoteArchivedErr.reason, "invalid_input");

      // Seed file on disk must never be edited.
      assert.equal(yield* fs.readFileString(seed), seeded);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "requires matching human-attested measurement prefixes for promotion while keeping ordinary observations unrestricted",
  () =>
    Effect.gen(function* () {
      const { sim, repo } = yield* makeFixture();
      const sourceCaller = { ...operator, projectIds: [source] };
      const providerCodex = ProviderInstanceId.make("codex");
      const maxCaseId = "a".repeat(64);
      const tooLongCaseId = "a".repeat(65);
      const maxSafeInt = String(Number.MAX_SAFE_INTEGER);
      const unsafeInt = "9007199254740992";

      const makeCandidate = (requestId: string, text: string) =>
        sim.create(sourceCaller, {
          requestId,
          scope: "project",
          projectId: source,
          fields: { text, domain: "coding" },
        });

      const recordPair = (
        recordId: string,
        revision: number,
        prefix: string,
        baselineSummary: string,
        probeSummary: string,
      ) =>
        Effect.gen(function* () {
          const baselineRequestId = `${prefix}-base`;
          const probeRequestId = `${prefix}-probe`;
          const beforeBaseKeys = new Set(
            (yield* repo.listOutcomes({ recordId, revision })).map((row) => row.evidenceKey),
          );
          yield* sim.recordObservation(sourceCaller, {
            requestId: baselineRequestId,
            id: recordId,
            model: "gpt-5.4",
            providerInstanceId: providerCodex,
            result: "fail",
            summary: baselineSummary,
          });
          const rowsAfterBase = yield* repo.listOutcomes({ recordId, revision });
          const baseRow = rowsAfterBase.find((row) => !beforeBaseKeys.has(row.evidenceKey))!;
          const beforeProbeKeys = new Set(rowsAfterBase.map((row) => row.evidenceKey));
          const laterIso = DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(baseRow.observedAt), { seconds: 1 }),
          );
          yield* sim.recordObservation(sourceCaller, {
            requestId: probeRequestId,
            id: recordId,
            model: "gpt-5.4",
            providerInstanceId: providerCodex,
            result: "pass",
            summary: probeSummary,
          });
          const rowsAfterProbe = yield* repo.listOutcomes({ recordId, revision });
          const probeRow = rowsAfterProbe.find((row) => !beforeProbeKeys.has(row.evidenceKey))!;
          yield* repo.recordOutcome({
            recordId: probeRow.recordId,
            revision: probeRow.revision,
            model: probeRow.model,
            ...(probeRow.providerInstanceId === undefined
              ? {}
              : { providerInstanceId: probeRow.providerInstanceId }),
            evidenceKey: probeRow.evidenceKey,
            source: probeRow.source,
            result: probeRow.result,
            summary: probeRow.summary,
            observedAt: laterIso,
          });
          return { baselineRequestId, probeRequestId };
        });

      const target = yield* makeCandidate(
        "pm-target",
        "Require anchored measurement prefix before promotion",
      );

      const rejectedPairs = [
        [
          "generic-no-details",
          "Baseline failed: no details available",
          "Probe passed: no details available",
        ],
        [
          "prefix-not-at-start-base",
          "Baseline failed: [case=ws-retry exit=1]",
          "[case=ws-retry exit=0]",
        ],
        [
          "prefix-not-at-start-probe",
          "[case=ws-retry exit=1]",
          "Probe passed: [case=ws-retry exit=0]",
        ],
        [
          "missing-space-after-bracket",
          "[case=ws-retry exit=1]details",
          "[case=ws-retry exit=0]details",
        ],
        ["missing-closing-bracket", "[case=ws-retry exit=1", "[case=ws-retry exit=0]"],
        ["reversed-kv-order", "[exit=1 case=ws-retry]", "[case=ws-retry exit=0]"],
        ["uppercase-case-key", "[CASE=ws-retry exit=1]", "[case=ws-retry exit=0]"],
        ["uppercase-metric-key", "[case=ws-retry EXIT=1]", "[case=ws-retry exit=0]"],
        ["singular-failure-metric", "[case=ws-retry failure=1]", "[case=ws-retry failure=0]"],
        ["space-after-case-eq", "[case= ws-retry exit=1]", "[case=ws-retry exit=0]"],
        ["space-after-metric-eq", "[case=ws-retry exit= 1]", "[case=ws-retry exit=0]"],
        ["trailing-colon-in-bracket", "[case=ws-retry exit=1:]", "[case=ws-retry exit=0]"],
        ["empty-case-id", "[case= exit=1]", "[case= exit=0]"],
        ["punctuation-start-case-id", "[case=-ws exit=1]", "[case=-ws exit=0]"],
        ["non-ascii-case-id", "[case=ws_ünicode exit=1]", "[case=ws_ünicode exit=0]"],
        ["case-id-over-64", `[case=${tooLongCaseId} exit=1]`, `[case=${tooLongCaseId} exit=0]`],
        ["negative-value", "[case=ws-retry exit=-1]", "[case=ws-retry exit=0]"],
        ["plus-sign-value", "[case=ws-retry exit=+1]", "[case=ws-retry exit=0]"],
        ["decimal-value", "[case=ws-retry exit=1.5]", "[case=ws-retry exit=0]"],
        ["leading-zero-baseline", "[case=ws-retry exit=01]", "[case=ws-retry exit=0]"],
        ["double-zero-probe", "[case=ws-retry exit=1]", "[case=ws-retry exit=00]"],
        ["unsafe-int-baseline", `[case=ws-retry exit=${unsafeInt}]`, "[case=ws-retry exit=0]"],
        ["zero-baseline", "[case=ws-retry exit=0] zero baseline", "[case=ws-retry exit=0]"],
        ["nonzero-probe", "[case=ws-retry exit=2]", "[case=ws-retry exit=1] still failing"],
        [
          "reversed-results",
          "[case=ws-retry exit=0] reversed baseline",
          "[case=ws-retry exit=1] reversed probe",
        ],
        [
          "different-case-id",
          "[case=ws-retry exit=1] base",
          "[case=ws-other exit=0] different case",
        ],
        ["case-id-case-mismatch", "[case=ws-retry exit=1] lower", "[case=WS-retry exit=0] upper"],
        [
          "metric-mismatch-exit-failures",
          "[case=ws-retry exit=1] exit base",
          "[case=ws-retry failures=0] failures probe",
        ],
        [
          "metric-mismatch-failures-exit",
          "[case=ws-retry failures=2] failures base",
          "[case=ws-retry exit=0] exit probe",
        ],
      ] as const;

      for (const [label, baselineSummary, probeSummary] of rejectedPairs) {
        const pair = yield* recordPair(
          target.id,
          target.revision,
          `pm-rej-${label}`,
          baselineSummary,
          probeSummary,
        );
        const err = yield* sim
          .revise(sourceCaller, {
            requestId: `pm-promote-rej-${label}`,
            id: target.id,
            expectedRevision: target.revision,
            mode: "update_in_place",
            fields: { text: target.text },
            promoteWith: pair,
          })
          .pipe(Effect.flip);
        assert.equal(err.reason, "invalid_input", `expected invalid_input for ${label}`);
      }

      // Ordinary observations remain unrestricted (no measurement prefix required).
      const freeformObs = yield* sim.recordObservation(sourceCaller, {
        requestId: "pm-freeform-note",
        id: target.id,
        model: "gpt-5.4",
        providerInstanceId: providerCodex,
        result: "note",
        summary: "Baseline failed: no details available",
      });
      assert.equal(freeformObs.revision, target.revision);

      // Valid minimal exit pair (no human details) promotes.
      const exitNoDetails = yield* makeCandidate(
        "pm-valid-exit-min",
        "Exit metric promotion without trailing details",
      );
      const exitPair = yield* recordPair(
        exitNoDetails.id,
        exitNoDetails.revision,
        "pm-exit-min",
        "[case=ws-retry exit=1]",
        "[case=ws-retry exit=0]",
      );
      const exitPromoted = yield* sim.revise(sourceCaller, {
        requestId: "pm-promote-exit-min",
        id: exitNoDetails.id,
        expectedRevision: exitNoDetails.revision,
        mode: "update_in_place",
        fields: { text: exitNoDetails.text },
        promoteWith: exitPair,
      });
      assert.equal(exitPromoted.injectionPolicy?.status, "active");

      // Valid failures pair with human details and boundary case ID/integer values promotes.
      const failuresCandidate = yield* makeCandidate(
        "pm-valid-failures",
        "Failures metric promotion with boundary case ID and max safe integer",
      );
      const failuresPair = yield* recordPair(
        failuresCandidate.id,
        failuresCandidate.revision,
        "pm-failures-max",
        `[case=${maxCaseId} failures=${maxSafeInt}] baseline failures`,
        `[case=${maxCaseId} failures=0] probe passed`,
      );
      const failuresPromoted = yield* sim.revise(sourceCaller, {
        requestId: "pm-promote-failures",
        id: failuresCandidate.id,
        expectedRevision: failuresCandidate.revision,
        mode: "update_in_place",
        fields: { text: failuresCandidate.text },
        promoteWith: failuresPair,
      });
      assert.equal(failuresPromoted.injectionPolicy?.status, "active");
    }).pipe(Effect.provide(NodeServices.layer)),
);
