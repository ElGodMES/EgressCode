import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, RunId, ThreadId } from "@egresscode/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { computeRegisteredProjectLessonOverlayPath } from "../mcp/projectLessonStorage.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Repository from "../persistence/SimMemoryRepository.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Sim from "./SimMemoryService.ts";

it("counts covered occurrences within one snapshot and preserves separate identities", () => {
  const alpha = { lessonId: "a", covered: { layer: "seed", fingerprint: "x" } } as const;
  const beta = { ...alpha, lessonId: "b" };
  const overlay = { ...alpha, covered: { ...alpha.covered, layer: "overlay" } } as const;
  const other = { ...alpha, covered: { ...alpha.covered, fingerprint: "y" } };
  const snapshot = Sim.countCoveredAliases([alpha, beta, alpha, other, overlay]);
  assert.deepEqual(
    snapshot.map((alias) => alias.covered?.count),
    [2, 1, 1, 1],
  );
  assert.deepEqual(Sim.countCoveredAliases(snapshot), snapshot);
});

it("compares physical counts with the latest owner and layer evidence", () => {
  const seed = { layer: "seed", fingerprint: "x" } as const;
  const primary = ProjectId.make("first-project");
  const secondary = ProjectId.make("second-project");
  const alias = { lessonId: "a", covered: seed };
  const previous = [
    { projectId: primary, ...alias },
    { projectId: secondary, ...alias },
  ] as const;
  const snapshot = [alias, alias];
  const saved = Sim.mergeHiddenLessons(previous, primary, snapshot);
  assert.deepEqual(Sim.mergeHiddenLessons(saved, primary, snapshot), saved);
  assert.deepEqual(saved, [
    previous[1],
    { projectId: primary, ...alias, covered: { ...seed, count: 2 } },
  ]);
  const latest = saved.find((entry) => entry.projectId === primary)?.covered;
  assert.isDefined(latest);
  const entries = [
    { owner: "first", ...latest },
    { owner: "second", ...latest, layer: "overlay" as const },
  ];
  const occurrence = (count: number) => ({
    raw: "x",
    legacy: "legacy",
    rawIndex: count,
    legacyIndex: count,
    rawTotal: count,
  });
  const matches = (count: number, owner: string) =>
    Sim.coveredOccurrenceMatches(entries, "seed", occurrence(count), owner);
  assert.isTrue(matches(2, "first"));
  assert.isFalse(matches(3, "first"));
  assert.isFalse(matches(2, "second"));
  assert.isFalse(matches(1, "first"));
  const legacy = [{ owner: "first", ...seed }];
  assert.isTrue(Sim.coveredOccurrenceMatches(legacy, "seed", occurrence(1), "first"));
  assert.isFalse(Sim.coveredOccurrenceMatches(legacy, "seed", occurrence(2), "first"));
  assert.isTrue(Sim.coveredOccurrenceMatches(entries, "overlay", occurrence(2), "second"));
  assert.isTrue(Sim.coveredOccurrenceMatches(entries, "seed", occurrence(2)));
  assert.isFalse(Sim.coveredOccurrenceMatches(entries, "seed", occurrence(3)));
  const legacyDigest = [{ owner: "first", ...seed, fingerprint: "legacy" }];
  assert.isTrue(Sim.coveredOccurrenceMatches(legacyDigest, "seed", occurrence(1)));
  assert.isFalse(Sim.coveredOccurrenceMatches(legacyDigest, "seed", occurrence(2)));
  assert.isFalse(Sim.coveredOccurrenceMatches(legacyDigest, "seed", occurrence(1), "first"));
  assert.isFalse(
    Sim.coveredOccurrenceMatches(
      [...entries, { owner: "second", ...seed }],
      "seed",
      occurrence(2),
      "first",
    ),
  );
});

const p = ProjectId.make("primary");
const q = ProjectId.make("secondary");

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const projects = yield* Effect.forEach([p, q], (projectId) =>
    Effect.gen(function* () {
      const workspaceRoot = path.join(stateDir, projectId);
      yield* fs.makeDirectory(path.join(workspaceRoot, ".agents"), { recursive: true });
      return { projectId, workspaceRoot } as ProjectStore.ProjectRow;
    }),
  );
  const base = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, { stateDir } as ServerConfig.ServerConfig["Service"]),
    Layer.succeed(ProjectStore.ProjectStoreV2, {
      get: (id) =>
        Effect.succeed(Option.fromUndefinedOr(projects.find((row) => row.projectId === id))),
      list: (options) =>
        Effect.succeed(
          projects.filter((row) => options?.projectIds?.includes(row.projectId) ?? true),
        ),
      apply: () => Effect.die("Unexpected project apply"),
      findActiveByWorkspaceRoot: () => Effect.die("Unexpected project root lookup"),
      getShell: () => Effect.die("Unexpected project shell lookup"),
      listShells: () => Effect.die("Unexpected project shell list"),
    }),
    Repository.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
    NodeServices.layer,
  );
  const context = yield* Layer.build(Sim.layer.pipe(Layer.provideMerge(base)));
  return {
    sim: Context.get(context, Sim.SimMemoryService),
    repo: Context.get(context, Repository.SimMemoryRepository),
    stateDir,
  };
});

const operator = { canRead: true, canOperate: true, canManageGlobal: true, projectIds: [p, q] };
const privateOperator = { ...operator, canManageGlobal: false, projectIds: [p] };
const stranger = { ...privateOperator, projectIds: [q] };
const fields = { text: "Run scoped checks", rootCause: "The repository is large" };
const create = { requestId: "create", scope: "project" as const, projectId: p, fields };

it.live("projects requested-model provenance separately from source and outcome evidence", () =>
  Effect.gen(function* () {
    const { sim, stateDir } = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const overlay = computeRegisteredProjectLessonOverlayPath(stateDir, p, path);
    yield* fs.makeDirectory(path.dirname(overlay), { recursive: true });
    const lesson = "## 2026-11-10\n\n- [requested] Use the original disk snapshot.\n";
    yield* fs.writeFileString(overlay, lesson);
    const before = (yield* sim.list(operator, { projectIds: [p] })).records[0]!;
    assert.isUndefined(before.requestedModel);
    yield* fs.writeFileString(
      overlay,
      lesson + '  <!-- ec_lesson: {"requestedModel":"requested-codex"} -->\n',
    );
    const after = (yield* sim.list(operator, { projectIds: [p] })).records[0]!;
    assert.equal(after.id, before.id);
    assert.equal(after.requestedModel, "requested-codex");
    assert.isUndefined(after.model);
    assert.deepEqual(after.modelStats, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("checks project access before replay and keeps original receipts after later edits", () =>
  Effect.gen(function* () {
    const { sim } = yield* fixture;
    const first = yield* sim.create(privateOperator, create);
    const changed = yield* sim.revise(privateOperator, {
      requestId: "update",
      id: first.id,
      expectedRevision: first.revision,
      mode: "update_in_place",
      fields: { text: "Run repository checks" },
    });
    assert.equal((yield* sim.create(privateOperator, create)).id, changed.id);
    const noAccess = yield* sim.create(stranger, create).pipe(Effect.flip);
    assert.equal(noAccess.reason, "unauthorized");
    const reused = yield* sim
      .create(privateOperator, { ...create, fields: { text: "Other" } })
      .pipe(Effect.flip);
    assert.equal(reused.reason, "invalid_input");
    const listed = yield* sim.list(stranger, { projectIds: [p, q] });
    assert.deepEqual(listed.records, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps run evidence revision- and model-specific and aliases one attempt", () =>
  Effect.gen(function* () {
    const { sim } = yield* fixture;
    const first = yield* sim.create(operator, create);
    const run = { threadId: ThreadId.make("thread"), runId: RunId.make("run"), model: "original" };
    const ref = { recordId: first.id, revision: first.revision };
    const record = sim
      .recordInjection(run, [first.id])
      .pipe(Effect.provideService(Sim.SimMemoryAcceptedSelection, { run, records: [ref] }));
    yield* sim.recordInjection(run, [first.id]);
    assert.deepEqual((yield* sim.list(operator, {})).records[0]?.modelStats, []);
    yield* record;
    yield* record;
    const attempt = {
      key: "attempt",
      result: "fail" as const,
      summary: "Scoped check failed",
      at: "2026-11-28T10:00:00.000Z",
    };
    yield* sim.recordRunOutcome({ ...run, model: "reviewer" }, { ...attempt, source: "review" });
    yield* sim.recordRunOutcome(run, { ...attempt, source: "verify" });
    yield* sim.recordRunOutcome(run, { ...attempt, source: "receipt" });
    const row = (yield* sim.list(operator, {})).records[0]!;
    assert.deepEqual(
      row.modelStats.map(({ model, fails, injections, transferStatus }) => [
        model,
        fails,
        injections,
        transferStatus,
      ]),
      [["original", 1, 1, "regressed"]],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "publishes only the intended body and preserves private evidence history across a round trip",
  () =>
    Effect.gen(function* () {
      const { sim, repo } = yield* fixture;
      const first = yield* sim.create(operator, create);
      const unrelated = yield* sim.create(operator, {
        ...create,
        requestId: "private-only",
        fields: { text: "Other private project instructions" },
      });
      const observation = {
        requestId: "observation",
        id: first.id,
        model: "baseline",
        result: "fail" as const,
        summary: "Private attempt details",
      };
      const observed = yield* sim.recordObservation(privateOperator, observation);
      assert.equal(observed.revision, first.revision);
      assert.equal(observed.status, first.status);
      assert.equal(observed.modelStats[0]?.lastObservedSummary, observation.summary);
      yield* sim.recordObservation(privateOperator, observation);
      const mismatch = yield* sim
        .recordObservation(operator, { ...observation, summary: "different summary" })
        .pipe(Effect.flip);
      assert.equal(mismatch.reason, "invalid_input");
      const promote = {
        requestId: "promote",
        id: first.id,
        expectedRevision: first.revision,
        scope: "global" as const,
      };
      assert.equal(
        (yield* sim.setScope(privateOperator, promote).pipe(Effect.flip)).reason,
        "unauthorized",
      );
      const global = yield* sim.setScope(operator, promote);
      assert.equal(global.id, first.id);
      assert.deepEqual(
        (yield* sim.list(stranger, { projectIds: [p] })).records.map(({ id, scope, text }) => [
          id,
          scope,
          text,
        ]),
        [[first.id, "global", fields.text]],
      );
      assert.isFalse(JSON.stringify(yield* sim.list(stranger, {})).includes(observation.summary));
      const demote = {
        requestId: "demote",
        id: first.id,
        expectedRevision: global.revision,
        scope: "project" as const,
        projectId: p,
      };
      const demoted = yield* sim.setScope(operator, demote);
      assert.equal(demoted.id, first.id);
      assert.equal(demoted.projectId, p);
      assert.deepEqual((yield* sim.list(stranger, {})).records, []);
      assert.sameMembers(
        (yield* sim.list(operator, {})).records.map(({ id }) => id),
        [first.id, unrelated.id],
      );
      assert.equal((yield* repo.listOutcomes({ recordId: first.id })).length, 1);
      assert.equal(
        (yield* sim.setScope({ ...operator, projectIds: [q] }, promote).pipe(Effect.flip)).reason,
        "unauthorized",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "serializes concurrent revisions and replays a superseding revision without changing lineage",
  () =>
    Effect.gen(function* () {
      const { sim } = yield* fixture;
      const first = yield* sim.create(operator, create);
      const start = {
        id: first.id,
        expectedRevision: first.revision,
        mode: "update_in_place" as const,
      };
      const results = yield* Effect.forEach(
        ["Left", "Right"],
        (side) =>
          Effect.result(
            sim.revise(operator, {
              ...start,
              requestId: side,
              fields: { text: `${side} revision` },
            }),
          ),
        { concurrency: "unbounded" },
      );
      const left = results[0]!;
      const right = results[1]!;
      const updated =
        left._tag === "Success"
          ? left.success
          : right._tag === "Success"
            ? right.success
            : assert.fail("Expected a revision winner");
      assert.deepEqual(
        results.flatMap((result) => (result._tag === "Failure" ? [result.failure.reason] : [])),
        ["revision_conflict"],
      );
      const replacement = {
        requestId: "replacement",
        id: first.id,
        expectedRevision: updated.revision,
        mode: "supersede" as const,
        fields: { text: updated.text, rootCause: "New evidence changed the explanation" },
      };
      const successor = yield* sim.revise(operator, replacement);
      assert.equal(successor.supersedesId, first.id);
      const old = (yield* sim.list(operator, {})).records.find(({ id }) => id === first.id);
      assert.equal(old?.status, "superseded");
      const retire = {
        requestId: "retirement",
        id: successor.id,
        expectedRevision: successor.revision,
        status: "retired" as const,
      };
      const retired = yield* sim.setStatus(operator, retire);
      assert.equal(retired.status, "retired");
      assert.equal((yield* sim.revise(operator, replacement)).id, retired.id);
      assert.equal(
        (yield* sim.setStatus(operator, {
          ...retire,
          requestId: "restore",
          expectedRevision: retired.revision,
          status: "active",
        })).status,
        "active",
      );
      const reuse = yield* sim
        .setStatus(operator, { ...retire, requestId: create.requestId })
        .pipe(Effect.flip);
      assert.equal(reuse.reason, "invalid_input");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "uses the submitted revision for late acceptance and only adapts after an explicit failed predecessor",
  () =>
    Effect.gen(function* () {
      const { sim, repo } = yield* fixture;
      const first = yield* sim.create(operator, create);
      const run = {
        threadId: ThreadId.make("thread"),
        runId: RunId.make("old-run"),
        model: "evaluated",
      };
      const oldRefs = [{ recordId: first.id, revision: first.revision }];
      const revision = yield* sim.revise(operator, {
        requestId: "next-revision",
        id: first.id,
        expectedRevision: first.revision,
        mode: "update_in_place",
        fields: { text: "Revise how verification is scoped" },
      });
      const secondRun = { ...run, runId: RunId.make("new-run") };
      const event = {
        source: "verify" as const,
        key: "attempt",
        result: "fail" as const,
        summary: "Matched evidence",
        at: "2026-11-28T10:00:00.000Z",
      };
      yield* sim
        .recordInjection(run, [first.id])
        .pipe(Effect.provideService(Sim.SimMemoryAcceptedSelection, { run, records: oldRefs }));
      yield* sim.recordRunOutcome(run, event);
      yield* sim.recordInjection(secondRun, [revision.id]).pipe(
        Effect.provideService(Sim.SimMemoryAcceptedSelection, {
          run: secondRun,
          records: [{ recordId: revision.id, revision: revision.revision }],
        }),
      );
      const current = () =>
        sim
          .list(operator, {})
          .pipe(
            Effect.map(
              ({ records }) => records.find(({ id }) => id === revision.id)?.modelStats[0],
            ),
          );
      assert.equal((yield* current())?.transferStatus, "untested");
      const pass = { ...event, result: "pass" as const, at: "2026-11-28T11:00:00.000Z" };
      yield* sim.recordRunOutcome(secondRun, pass);
      assert.equal((yield* current())?.transferStatus, "adapted");
      yield* sim.recordRunOutcome(secondRun, { ...pass, key: "independent" });
      yield* sim.recordRunOutcome(secondRun, { ...pass, source: "checklist" });
      assert.equal((yield* current())?.passes, 2);
      const historical = yield* repo.getModelStats({
        recordId: first.id,
        revision: first.revision,
      });
      assert.equal(historical[0]?.transferStatus, "regressed");
      yield* sim.recordRunOutcome(run, { ...pass, key: "later-pass" });
      assert.equal(
        (yield* repo.getModelStats({ recordId: first.id, revision: first.revision }))[0]
          ?.transferStatus,
        "confirmed",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
