import * as NodeSqlite from "node:sqlite";
import { vi } from "vite-plus/test";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  SimMemoryRecordObservationInput,
  SimModelStat,
  ThreadId,
} from "@egresscode/contracts";

import { PersistenceDecodeError } from "./Errors.ts";
import { runMigrations } from "./Migrations.ts";
import * as SimMemoryRepository from "./SimMemoryRepository.ts";
import * as Sqlite from "./Sqlite.ts";

const makeTestLayer = () => SimMemoryRepository.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

const decodeSimModelStat = Schema.decodeUnknownSync(SimModelStat);
const decodeRecordObservationInput = Schema.decodeUnknownSync(SimMemoryRecordObservationInput);
const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);
const projectId = (value: string) => ProjectId.make(value);
const providerInstanceId = (value: string) => ProviderInstanceId.make(value);
const threadId = (value: string) => ThreadId.make(value);
const runId = (value: string) => RunId.make(value);

const GLOBAL_PAYLOAD = JSON.stringify({ text: "Prefer scoped verification." });

const seedOriginCollision = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* SimMemoryRepository.SimMemoryRepository;
  const updatedAt = "2026-11-27T16:10:00.000Z";
  yield* sql`
    INSERT INTO sim_memory_records (
      record_id, lesson_id, origin_project_id, project_id, scope, status,
      supersedes_id, revision, content_hash, updated_at
    ) VALUES
      ('winner', 'shared', 'p', 'p', 'project', 'active', NULL, 1, 'winner-hash', ${updatedAt}),
      ('loser', 'shared', ' p ', 'p', 'project', 'active', NULL, 1, 'loser-hash', ${updatedAt}),
      ('child', 'child', 'p', 'p', 'project', 'active', 'loser', 1, 'child-hash', ${updatedAt})
  `;
  yield* sql`
    INSERT INTO sim_memory_injections (
      thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
    ) VALUES ('thread', 'run', 'provider', 'model', 'loser', 1, ${updatedAt})
  `;
  yield* sql`
    INSERT INTO sim_memory_model_outcomes (
      record_id, revision, provider_instance_id, model, evidence_key, source, result, summary, observed_at
    ) VALUES ('loser', 1, 'provider', 'model', 'evidence', 'verify', 'pass', 'original', ${updatedAt})
  `;
  const snapshot = Effect.gen(function* () {
    return {
      records: yield* sql`SELECT * FROM sim_memory_records ORDER BY record_id`,
      injections: yield* sql`SELECT * FROM sim_memory_injections ORDER BY record_id`,
      outcomes: yield* sql`SELECT * FROM sim_memory_model_outcomes ORDER BY record_id`,
    };
  });
  const existing = Option.getOrThrow(yield* repo.getRecordById("loser"));
  return { repo, updatedAt, existing, snapshot, before: yield* snapshot };
});

it.effect("returns a retryable revision when a replacement reuses the source lesson", () =>
  Effect.gen(function* () {
    const repo = yield* SimMemoryRepository.SimMemoryRepository;
    const updatedAt = "2026-11-27T16:10:00.000Z";
    yield* repo.insertRecord({
      recordId: "A",
      lessonId: "shared",
      originProjectId: projectId("p"),
      projectId: projectId("p"),
      scope: "project",
      status: "active",
      contentHash: "original",
      payloadJson: null,
      updatedAt,
    });
    const original = Option.getOrThrow(yield* repo.getRecordById("A"));
    const replacement = { ...original, recordId: "replacement" };
    const result = yield* repo.supersedeRecordCas({
      supersededId: "A",
      expectedRevision: 1,
      updatedAt,
      replacement,
    });
    if (result.status !== "already_exists") assert.fail("Expected an origin conflict");
    assert.deepEqual(result.existing, original);
    assert.deepEqual(result.existing, Option.getOrThrow(yield* repo.getRecordById("A")));
    const retry = yield* repo.supersedeRecordCas({
      supersededId: "A",
      expectedRevision: result.existing.revision,
      updatedAt,
      replacement: { ...replacement, lessonId: "fresh" },
    });
    assert.equal(retry.status, "superseded");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("preserves evidence and lineage when a replacement reuses the source lesson", () =>
  Effect.gen(function* () {
    const { repo, updatedAt, snapshot, before } = yield* seedOriginCollision;
    const original = Option.getOrThrow(yield* repo.getRecordById("winner"));
    const result = yield* repo.supersedeRecordCas({
      supersededId: "winner",
      expectedRevision: 1,
      updatedAt,
      replacement: { ...original, recordId: "replacement" },
    });
    assert.deepEqual(yield* snapshot, before);
    assert.deepEqual(result, { status: "already_exists", existing: original });
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("preserves an occupied replacement ID during supersession of its collision winner", () =>
  Effect.gen(function* () {
    const { repo, updatedAt, existing, snapshot, before } = yield* seedOriginCollision;
    const result = yield* repo.supersedeRecordCas({
      supersededId: "winner",
      expectedRevision: 1,
      updatedAt,
      replacement: { ...existing, lessonId: "unused" },
    });
    assert.deepEqual(result, { status: "already_exists", existing });
    assert.deepEqual(yield* snapshot, before);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each(["replacement", "winner"])(
  "rejects a shadowed source before checking replacement ID %s or its origin",
  (recordId) =>
    Effect.gen(function* () {
      const { repo, updatedAt, existing, snapshot, before } = yield* seedOriginCollision;
      const error = yield* Effect.flip(
        repo.supersedeRecordCas({
          supersededId: existing.recordId,
          expectedRevision: existing.revision,
          updatedAt,
          replacement: { ...existing, recordId },
        }),
      );
      assert.equal(error._tag, "PersistenceSqlError");
      assert.include(
        error.message,
        "UNIQUE constraint failed: sim_memory_records.origin_project_id",
      );
      assert.deepEqual(yield* snapshot, before);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each([
  { fields: { revision: 0 }, message: "Invalid record revision: 0" },
  { fields: { projectId: null }, message: "project scope requires projectId" },
])(
  "validates a conflicting insert and replacement before reporting a conflict: $message",
  ({ fields, message }) =>
    Effect.gen(function* () {
      const { repo, updatedAt, snapshot, before } = yield* seedOriginCollision;
      const original = Option.getOrThrow(yield* repo.getRecordById("winner"));
      const invalid = { ...original, ...fields };
      const insertError = yield* Effect.flip(repo.insertRecord(invalid));
      assert.equal(insertError._tag, "PersistenceSqlError");
      assert.include(insertError.message, message);
      for (const replacement of [
        { ...invalid, recordId: "replacement" },
        { ...invalid, recordId: "loser", lessonId: "unused" },
      ]) {
        const replacementError = yield* Effect.flip(
          repo.supersedeRecordCas({
            supersededId: original.recordId,
            expectedRevision: original.revision,
            updatedAt,
            replacement,
          }),
        );
        assert.equal(replacementError._tag, "PersistenceSqlError");
        assert.include(replacementError.message, message);
        assert.deepEqual(yield* snapshot, before);
      }
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each(["lessonId", "contentHash"] as const)(
  "rejects an empty %s before repairing the update target's collision group",
  (field) =>
    Effect.gen(function* () {
      const { repo, updatedAt, snapshot, before } = yield* seedOriginCollision;
      const error = yield* Effect.flip(
        repo.updateRecordCas({ recordId: "winner", expectedRevision: 1, updatedAt, [field]: "" }),
      );
      assert.equal(error._tag, "PersistenceSqlError");
      assert.equal(error.operation, "SimMemoryRepository.updateRecordCas");
      assert.include(error.message, "must be non-empty");
      assert.deepEqual(yield* snapshot, before);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("preserves the healthy padded record when the canonical slot has an empty hash", () =>
  Effect.gen(function* () {
    const { repo, updatedAt, snapshot, before } = yield* seedOriginCollision;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE sim_memory_records SET lesson_id = 'L' WHERE lesson_id = 'shared'`;
    yield* sql`UPDATE sim_memory_records SET content_hash = '' WHERE record_id = 'winner'`;
    yield* sql`UPDATE sim_memory_records SET supersedes_id = 'winner' WHERE record_id = 'child'`;
    const select = repo.getRecordByOriginProjectLesson({
      originProjectId: projectId("p"),
      lessonId: "L",
    });
    assert.equal(Option.getOrThrow(yield* select).recordId, "loser");
    const listed = yield* repo.listRecords({ projectIds: [projectId("p")] });
    assert.deepEqual(
      listed.filter((row) => row.lessonId === "L").map((row) => row.recordId),
      ["loser"],
    );
    const diagnostics = yield* repo.listMalformedIdentityRows();
    assert.deepEqual(diagnostics.find((row) => row.recordId === "winner")?.reasons, [
      "empty_content_hash",
    ]);
    const update = yield* repo.updateRecordCas({
      recordId: "loser",
      expectedRevision: 1,
      updatedAt,
      contentHash: "revised",
    });
    assert.equal(update.status, "updated");
    assert.equal(Option.getOrThrow(yield* select).revision, 2);
    const after = yield* snapshot;
    assert.deepEqual(after.injections, before.injections);
    assert.deepEqual(after.outcomes, before.outcomes);
    assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
    assert.deepEqual(
      yield* sql`SELECT record_id FROM sim_memory_records WHERE origin_project_id = 'p' AND lesson_id = 'L'`,
      [{ record_id: "loser" }],
    );
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each([
  { column: "payload_json", reason: "invalid_payload_json" },
  { column: "pending_json", reason: "invalid_pending_json" },
] as const)(
  "preserves the healthy padded record when the canonical slot has invalid UTF-8 in $column",
  ({ column, reason }) =>
    Effect.gen(function* () {
      const { repo, updatedAt, snapshot, before } = yield* seedOriginCollision;
      const sql = yield* SqlClient.SqlClient;
      const loserPayload = JSON.stringify({ text: "healthy-loser" });
      yield* sql`UPDATE sim_memory_records SET lesson_id = 'L' WHERE lesson_id = 'shared'`;
      yield* sql`UPDATE sim_memory_records SET payload_json = ${loserPayload} WHERE record_id = 'loser'`;
      yield* sql`UPDATE sim_memory_records SET supersedes_id = 'winner' WHERE record_id = 'child'`;
      if (column === "payload_json") {
        yield* sql`
          UPDATE sim_memory_records
          SET payload_json = CAST(X'7B2274657874223A22FF227D' AS TEXT)
          WHERE record_id = 'winner'
        `;
      } else {
        yield* sql`
          UPDATE sim_memory_records
          SET pending_json = CAST(X'7B2274657874223A22FF227D' AS TEXT)
          WHERE record_id = 'winner'
        `;
      }
      const select = repo.getRecordByOriginProjectLesson({
        originProjectId: projectId("p"),
        lessonId: "L",
      });
      const selected = Option.getOrThrow(yield* select);
      assert.equal(selected.recordId, "loser");
      assert.equal(selected.payloadJson, loserPayload);
      const listed = yield* repo.listRecords({ projectIds: [projectId("p")] });
      assert.deepEqual(
        listed.filter((row) => row.lessonId === "L").map((row) => row.recordId),
        ["loser"],
      );
      const diagnostics = yield* repo.listMalformedIdentityRows();
      assert.deepEqual(diagnostics.find((row) => row.recordId === "winner")?.reasons, [reason]);
      const update = yield* repo.updateRecordCas({
        recordId: "loser",
        expectedRevision: 1,
        updatedAt,
        contentHash: "revised",
      });
      assert.equal(update.status, "updated");
      if (update.status === "updated") {
        assert.equal(update.record.payloadJson, loserPayload);
        assert.equal(update.record.revision, 2);
      }
      assert.equal(Option.getOrThrow(yield* repo.getRecordById("child")).supersedesId, "winner");
      const diagnosticsAfter = yield* repo.listMalformedIdentityRows();
      assert.deepEqual(diagnosticsAfter.find((row) => row.recordId === "winner")?.reasons, [
        reason,
      ]);
      const after = yield* snapshot;
      assert.deepEqual(after.injections, before.injections);
      assert.deepEqual(after.outcomes, before.outcomes);
      assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
      assert.deepEqual(
        yield* sql`SELECT record_id FROM sim_memory_records WHERE origin_project_id = 'p' AND lesson_id = 'L'`,
        [{ record_id: "loser" }],
      );
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "accepts genuine UTF-8 U+FFFD in payload_json and pending_json during collision repair",
  () =>
    Effect.gen(function* () {
      const { repo, updatedAt } = yield* seedOriginCollision;
      const sql = yield* SqlClient.SqlClient;
      const fffdPayload = JSON.stringify({ text: "\uFFFD" });
      const fffdPending = JSON.stringify({ pending: "\uFFFD" });
      yield* sql`UPDATE sim_memory_records SET lesson_id = 'L' WHERE lesson_id = 'shared'`;
      yield* sql`
      UPDATE sim_memory_records
      SET payload_json = ${fffdPayload}, pending_json = ${fffdPending}
      WHERE record_id = 'winner'
    `;
      const select = repo.getRecordByOriginProjectLesson({
        originProjectId: projectId("p"),
        lessonId: "L",
      });
      const selected = Option.getOrThrow(yield* select);
      assert.equal(selected.recordId, "winner");
      assert.equal(selected.payloadJson, fffdPayload);
      assert.equal(selected.pendingJson, fffdPending);
      assert.isUndefined(
        (yield* repo.listMalformedIdentityRows()).find((row) => row.recordId === "winner"),
      );
      const update = yield* repo.updateRecordCas({
        recordId: "winner",
        expectedRevision: 1,
        updatedAt,
        contentHash: "revised-winner",
      });
      assert.equal(update.status, "updated");
      if (update.status === "updated") {
        assert.equal(update.record.recordId, "winner");
        assert.equal(update.record.payloadJson, fffdPayload);
        assert.equal(update.record.pendingJson, fffdPending);
      }
      assert.deepEqual(
        yield* sql`SELECT record_id FROM sim_memory_records WHERE origin_project_id = 'p' AND lesson_id = 'L'`,
        [{ record_id: "winner" }],
      );
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("reconciles outcome aliases without decoding unrelated observations", () =>
  Effect.gen(function* () {
    const { repo, updatedAt } = yield* seedOriginCollision;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO sim_memory_model_outcomes (
        record_id, revision, provider_instance_id, model, evidence_key, source, result, summary, observed_at
      ) VALUES
        ('loser', 1, ' provider ', ' model ', ' key ', 'manual', 'note', 'padded', ${updatedAt}),
        ('loser', 1, CAST(' provider ' AS BLOB), CAST(' model ' AS BLOB), CAST(' key ' AS BLOB),
         'verify', 'pass', 'blob', ${updatedAt}),
        ('loser', 1, 'provider', 'model', 'key-extra', 'verify', 'pass', 'unrelated', ${updatedAt}),
        ('loser', 1, 'other', 'model', 'key', 'verify', 'pass', 'unrelated', ${updatedAt}),
        ('loser', 1, 'provider', 'other', 'key', 'verify', 'pass', 'unrelated', ${updatedAt})
    `;
    using decoder = vi.spyOn(TextDecoder.prototype, "decode");
    const written = yield* repo.recordOutcome({
      recordId: "loser",
      revision: 1,
      providerInstanceId: providerInstanceId("provider"),
      model: "model",
      evidenceKey: "key",
      source: "manual",
      result: "note",
      summary: "incoming",
      observedAt: updatedAt,
    });
    assert.notInclude(
      decoder.mock.results.map((result) => result.value),
      "unrelated",
    );
    assert.equal(written.summary, "blob");
    yield* sql`
      UPDATE sim_memory_model_outcomes SET provider_instance_id = CAST(${"\u2003\t"} AS BLOB)
      WHERE summary = 'blob'
    `;
    const noProvider = yield* repo.recordOutcome({
      recordId: "loser",
      revision: 1,
      model: "model",
      evidenceKey: "key",
      source: "manual",
      result: "note",
      summary: "incoming",
      observedAt: updatedAt,
    });
    assert.equal(noProvider.summary, "blob");
    assert.deepEqual(
      yield* sql`
      SELECT provider_instance_id, model, evidence_key FROM sim_memory_model_outcomes
      WHERE summary IN ('padded', 'blob', 'incoming')
    `,
      [{ provider_instance_id: "", model: "model", evidence_key: "key" }],
    );

    const encodeEnvelope = (value: string): Uint8Array => {
      const magic = [0x00, 0x45, 0x43, 0x53, 0x49, 0x4d, 0x55, 0x31, 0x36, 0x01];
      const bytes = new Uint8Array(14 + value.length * 2);
      bytes.set(magic, 0);
      new DataView(bytes.buffer).setUint32(10, value.length, false);
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        bytes[14 + i * 2] = code >> 8;
        bytes[14 + i * 2 + 1] = code & 0xff;
      }
      return bytes;
    };
    const canonicalBlob = encodeEnvelope("\uD800");
    const malformedLength = encodeEnvelope(" \uD800 ");
    new DataView(malformedLength.buffer).setUint32(10, 1, false);
    yield* sql`
      INSERT INTO sim_memory_model_outcomes (
        record_id, revision, provider_instance_id, model, evidence_key, source, result, summary, observed_at
      ) VALUES
        ('loser', 1, ' provider ', ${encodeEnvelope("\u2003\uD800\t")}, ${encodeEnvelope(" \uD800 ")},
         'verify', 'pass', 'padded-blob-alias', ${updatedAt}),
        ('loser', 1, 'provider', ${canonicalBlob}, ${encodeEnvelope("\uD800-other")},
         'verify', 'pass', 'unrelated-blob-hyphen', ${updatedAt}),
        ('loser', 1, 'provider', ${canonicalBlob}, ${encodeEnvelope("\uD800 other ")},
         'verify', 'pass', 'unrelated-blob-space', ${updatedAt}),
        ('loser', 1, 'provider', ${canonicalBlob}, ${encodeEnvelope("other \uD800")},
         'verify', 'pass', 'unrelated-blob-prefix', ${updatedAt}),
        ('loser', 1, 'provider', ${encodeEnvelope("\uD800-other")}, ${canonicalBlob},
         'verify', 'pass', 'unrelated-blob-model', ${updatedAt}),
        ('loser', 1, 'provider', ${canonicalBlob}, ${malformedLength},
         'verify', 'pass', 'unrelated-blob-length', ${updatedAt})
    `;
    using blobDecoder = vi.spyOn(TextDecoder.prototype, "decode");
    const writtenBlob = yield* repo.recordOutcome({
      recordId: "loser",
      revision: 1,
      providerInstanceId: providerInstanceId("provider"),
      model: "\uD800",
      evidenceKey: "\uD800",
      source: "manual",
      result: "note",
      summary: "incoming-blob",
      observedAt: updatedAt,
    });
    const decodedStrings = blobDecoder.mock.results.map((result) => result.value);
    assert.notInclude(decodedStrings, "unrelated-blob-hyphen");
    assert.notInclude(decodedStrings, "unrelated-blob-space");
    assert.notInclude(decodedStrings, "unrelated-blob-prefix");
    assert.notInclude(decodedStrings, "unrelated-blob-model");
    assert.notInclude(decodedStrings, "unrelated-blob-length");
    assert.equal(writtenBlob.summary, "padded-blob-alias");
    assert.equal(writtenBlob.providerInstanceId, providerInstanceId("provider"));
    assert.equal(writtenBlob.model, "\uD800");
    assert.equal(writtenBlob.evidenceKey, "\uD800");
    const blobRows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM sim_memory_model_outcomes
      WHERE summary IN ('padded-blob-alias', 'incoming-blob')
        AND provider_instance_id = 'provider'
        AND model = ${canonicalBlob}
        AND evidence_key = ${canonicalBlob}
    `;
    assert.equal(blobRows[0]?.count, 1);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("releases a lone malformed origin occupant while preserving evidence and lineage", () =>
  Effect.gen(function* () {
    const { repo, existing, snapshot, before } = yield* seedOriginCollision;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE sim_memory_records SET origin_project_id = 'p', lesson_id = 'L', content_hash = '',
        supersedes_id = 'winner' WHERE record_id = 'loser'
    `;
    const fresh = { ...existing, recordId: "fresh", lessonId: "L" };
    assert.equal((yield* repo.insertRecord(fresh)).status, "inserted");
    assert.equal((yield* repo.insertRecord(fresh)).status, "already_exists");
    assert.deepEqual(
      yield* sql`SELECT record_id, origin_project_id, supersedes_id FROM sim_memory_records
        WHERE record_id IN ('child', 'fresh', 'loser') ORDER BY record_id`,
      [
        { record_id: "child", origin_project_id: "p", supersedes_id: "loser" },
        { record_id: "fresh", origin_project_id: "p", supersedes_id: null },
        { record_id: "loser", origin_project_id: null, supersedes_id: "winner" },
      ],
    );
    const after = yield* snapshot;
    assert.deepEqual(after.injections, before.injections);
    assert.deepEqual(after.outcomes, before.outcomes);
    assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each(["move", "supersede"] as const)(
  "recovers a rejected origin slot during a CAS %s",
  (operation) =>
    Effect.gen(function* () {
      const { repo, updatedAt, existing, snapshot } = yield* seedOriginCollision;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE sim_memory_records SET origin_project_id = 'p', lesson_id = 'L',
          supersedes_id = 'winner', content_hash = '' WHERE record_id = 'loser'
      `;
      const write = Effect.fnUntraced(function* (expectedRevision: number) {
        return yield* operation === "move"
          ? repo.updateRecordCas({ recordId: "winner", lessonId: "L", expectedRevision, updatedAt })
          : repo.supersedeRecordCas({
              supersededId: "winner",
              expectedRevision,
              updatedAt,
              replacement: { ...existing, recordId: "fresh", lessonId: "L" },
            });
      });
      const before = yield* snapshot;
      assert.equal((yield* write(2)).status, "revision_conflict");
      assert.deepEqual(yield* snapshot, before);

      yield* sql`UPDATE sim_memory_records SET lesson_id = 'L', origin_project_id = ' p '
        WHERE record_id = 'child'`;
      const padded = yield* snapshot;
      if (operation === "move") {
        assert.include((yield* Effect.flip(write(1))).message, "UNIQUE");
      } else {
        const conflict = yield* write(1);
        if (conflict.status !== "already_exists") assert.fail("Expected a destination conflict");
        assert.equal(conflict.existing.recordId, "child");
      }
      assert.deepEqual(yield* snapshot, padded);
      yield* sql`UPDATE sim_memory_records SET lesson_id = 'child', origin_project_id = 'p'
        WHERE record_id = 'child'`;

      const result = yield* write(1);
      if (operation === "move") {
        if (result.status !== "updated") assert.fail("Expected a successful move");
        assert.equal(result.record.revision, 2);
        assert.equal(result.record.lessonId, "L");
      } else {
        if (result.status !== "superseded") assert.fail("Expected successful supersession");
        assert.equal(result.superseded.revision, 2);
        assert.equal(result.replacement.supersedesId, "winner");
      }
      assert.deepEqual(
        yield* sql`SELECT record_id FROM sim_memory_records WHERE origin_project_id = 'p' AND lesson_id = 'L'`,
        [{ record_id: operation === "move" ? "winner" : "fresh" }],
      );
      const after = yield* snapshot;
      assert.deepEqual(after.injections, before.injections);
      assert.deepEqual(after.outcomes, before.outcomes);
      const loser = before.records.find((row) => row.record_id === "loser");
      assert.deepEqual(
        after.records.find((row) => row.record_id === "loser"),
        {
          ...loser,
          origin_project_id: null,
        },
      );
      assert.deepEqual(
        after.records.find((row) => row.record_id === "child"),
        before.records.find((row) => row.record_id === "child"),
      );
      assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
    }).pipe(Effect.provide(makeTestLayer())),
);

const snapshotLedgerBytes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(
    ["sim_memory_records", "sim_memory_injections", "sim_memory_model_outcomes"],
    (table) =>
      Effect.gen(function* () {
        const columns = yield* sql<{
          name: string;
        }>`SELECT name FROM pragma_table_info(${table}) ORDER BY cid`;
        const values = columns.map(
          ({ name }) => sql`json_array(typeof(${sql(name)}), hex(CAST(${sql(name)} AS BLOB)))`,
        );
        return yield* sql`SELECT rowid, json_array(${sql.csv(values)}) AS cells FROM ${sql(table)} ORDER BY rowid`;
      }),
  );
});

it.effect.each([
  { operation: "insert", failure: "abort" },
  { operation: "move", failure: "abort" },
  { operation: "supersede", failure: "abort" },
  { operation: "repair", failure: "abort" },
  { operation: "repair", failure: "ignore" },
] as const)(
  "restores the released slot and retries $operation after $failure",
  ({ operation, failure }) =>
    Effect.gen(function* () {
      const { repo, updatedAt, existing } = yield* seedOriginCollision;
      const sql = yield* SqlClient.SqlClient;
      const occupantId = operation === "repair" ? "child" : "loser";
      yield* sql`UPDATE sim_memory_records SET origin_project_id = 'p', lesson_id = 'L',
      revision = 1.5 WHERE record_id = ${occupantId}`;
      if (operation === "repair") {
        yield* sql`UPDATE sim_memory_records SET lesson_id = 'L' WHERE record_id = 'loser'`;
        yield* sql`UPDATE sim_memory_records SET origin_project_id = '  p  ', lesson_id = 'L', revision = 2
        WHERE record_id = 'winner'`;
      }
      const fresh = { ...existing, recordId: "fresh", lessonId: "L" };
      const write = Effect.gen(function* () {
        switch (operation) {
          case "insert":
            return (yield* repo.insertRecord(fresh)).status;
          case "move":
            return (yield* repo.updateRecordCas({
              recordId: "winner",
              lessonId: "L",
              expectedRevision: 1,
              updatedAt,
            })).status;
          case "supersede":
            return (yield* repo.supersedeRecordCas({
              supersededId: "winner",
              replacement: fresh,
              expectedRevision: 1,
              updatedAt,
            })).status;
          case "repair":
            return (yield* repo.repairOriginProjectLessonCollisions()).map(
              (entry) => entry.winnerRecordId,
            );
        }
      });
      const event = operation === "insert" || operation === "supersede" ? "INSERT" : "UPDATE";
      const action = failure === "ignore" ? "IGNORE" : "ABORT, 'claim after release'";
      const before = yield* snapshotLedgerBytes;
      yield* sql.unsafe(`CREATE TEMP TRIGGER fail_claim BEFORE ${event} ON sim_memory_records
      WHEN NEW.origin_project_id = 'p' AND NEW.lesson_id = 'L' AND EXISTS (
        SELECT 1 FROM sim_memory_records WHERE record_id = '${occupantId}' AND origin_project_id IS NULL
      ) BEGIN SELECT RAISE(${action}); END`);
      const attempted = yield* Effect.result(write);
      if (attempted._tag === "Success")
        assert.fail(`Claim unexpectedly succeeded: ${JSON.stringify(attempted.success)}`);
      const error = attempted.failure;
      assert.equal(error._tag, "PersistenceSqlError");
      if (failure === "abort") assert.include(error.message, "SQLITE(1811)");
      assert.deepEqual(yield* snapshotLedgerBytes, before);
      yield* sql`DROP TRIGGER fail_claim`;
      const expected = {
        insert: "inserted",
        move: "updated",
        supersede: "superseded",
        repair: ["winner"],
      };
      assert.deepEqual(yield* write, expected[operation]);
      assert.deepEqual(
        yield* sql`SELECT record_id FROM sim_memory_records WHERE origin_project_id = 'p' AND lesson_id = 'L'`,
        [{ record_id: event === "INSERT" ? "fresh" : "winner" }],
      );
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("rolls back origin slot recovery when the final CAS update misses", () =>
  Effect.gen(function* () {
    const { repo, updatedAt, snapshot } = yield* seedOriginCollision;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE sim_memory_records SET origin_project_id = 'p', lesson_id = 'L',
      revision = 1.5 WHERE record_id = 'loser'`;
    const before = yield* snapshot;
    yield* sql`CREATE TEMP TRIGGER skip_move BEFORE UPDATE OF lesson_id ON sim_memory_records
      WHEN OLD.record_id = 'winner' AND NOT EXISTS (
        SELECT 1 FROM sim_memory_records WHERE origin_project_id = 'p' AND lesson_id = 'L'
      ) BEGIN SELECT RAISE(IGNORE); END`;
    const result = yield* repo.updateRecordCas({
      recordId: "winner",
      lessonId: "L",
      expectedRevision: 1,
      updatedAt,
    });
    assert.equal(result.status, "pending_conflict");
    assert.deepEqual(yield* snapshot, before);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each(["update", "supersede"] as const)(
  "returns persisted lineage when the final %s misses after collision repair",
  (operation) =>
    Effect.gen(function* () {
      const { repo, existing, updatedAt } = yield* seedOriginCollision;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE sim_memory_records SET supersedes_id = NULL WHERE record_id = 'child'`;
      yield* sql`UPDATE sim_memory_records SET supersedes_id = 'child' WHERE record_id = 'loser'`;
      const before = yield* snapshotLedgerBytes;
      yield* sql`CREATE TEMP TRIGGER skip_cas BEFORE UPDATE ON sim_memory_records
        WHEN NEW.record_id = 'winner' AND OLD.supersedes_id = 'child' AND NEW.revision = 2
        BEGIN SELECT RAISE(IGNORE); END`;
      const result =
        operation === "update"
          ? yield* repo.updateRecordCas({ recordId: "winner", expectedRevision: 1, updatedAt })
          : yield* repo.supersedeRecordCas({
              supersededId: "winner",
              expectedRevision: 1,
              updatedAt,
              replacement: { ...existing, recordId: "replacement", lessonId: "new" },
            });
      assert.deepEqual(yield* snapshotLedgerBytes, before);
      assert.deepEqual(result, {
        status: "pending_conflict",
        current: Option.getOrThrow(yield* repo.getRecordById("winner")),
      });
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each(["verdict", "malformed outcome", "padded exposure"] as const)(
  "preserves evidence and retries an ignored %s replacement",
  (scenario) =>
    Effect.gen(function* () {
      const { repo, updatedAt } = yield* seedOriginCollision;
      const sql = yield* SqlClient.SqlClient;
      if (scenario === "malformed outcome") {
        yield* sql`UPDATE sim_memory_model_outcomes SET summary = X'FF'`;
      }
      if (scenario === "padded exposure") {
        yield* sql`UPDATE sim_memory_injections SET model = ' model '`;
      }
      const before = yield* snapshotLedgerBytes;
      const table =
        scenario === "padded exposure" ? "sim_memory_injections" : "sim_memory_model_outcomes";
      yield* sql`CREATE TEMP TRIGGER skip_evidence BEFORE INSERT ON ${sql(table)}
        BEGIN SELECT RAISE(IGNORE); END`;
      const write = repo.recordRunOutcomes({
        threadId: threadId("thread"),
        runId: runId("run"),
        model: "model",
        providerInstanceId: providerInstanceId("provider"),
        evidenceKey: "evidence",
        source: "verify",
        result: "fail",
        summary: "Updated verdict",
        observedAt: updatedAt,
      });
      const attempted = yield* Effect.result(write);
      assert.deepEqual(yield* snapshotLedgerBytes, before);
      if (attempted._tag === "Success") assert.fail("Ignored evidence replacement succeeded");
      assert.equal(attempted.failure._tag, "PersistenceSqlError");
      yield* sql`DROP TRIGGER skip_evidence`;
      const outcomes = yield* write;
      assert.lengthOf(outcomes, 1);
      assert.deepEqual(yield* repo.listOutcomes({ recordId: "loser" }), outcomes);
      assert.equal(outcomes[0]?.result, "fail");
      assert.deepEqual(yield* sql`SELECT record_id, model FROM sim_memory_injections`, [
        { record_id: "loser", model: "model" },
      ]);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("restores a malformed exposure when its incoming replacement is ignored", () =>
  Effect.gen(function* () {
    const { repo, updatedAt } = yield* seedOriginCollision;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE sim_memory_injections SET revision = 1.5`;
    const before = yield* snapshotLedgerBytes;
    yield* sql`CREATE TEMP TRIGGER skip_exposure BEFORE INSERT ON sim_memory_injections
      BEGIN SELECT RAISE(IGNORE); END`;
    const write = repo.recordInjections({
      threadId: threadId("thread"),
      runId: runId("run"),
      providerInstanceId: providerInstanceId("provider"),
      model: "model",
      injectedAt: updatedAt,
      records: [{ recordId: "loser", revision: 1 }],
    });
    const attempted = yield* Effect.result(write);
    assert.deepEqual(yield* snapshotLedgerBytes, before);
    if (attempted._tag === "Success") assert.fail("Ignored exposure replacement succeeded");
    assert.equal(attempted.failure._tag, "PersistenceSqlError");
    yield* sql`DROP TRIGGER skip_exposure`;
    assert.deepEqual(yield* write, { insertedRecordIds: ["loser"] });
    assert.deepEqual(yield* sql`SELECT record_id, revision FROM sim_memory_injections`, [
      { record_id: "loser", revision: 1 },
    ]);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("preserves an occupied insert ID in a padded-origin collision", () =>
  Effect.gen(function* () {
    const { repo, existing, snapshot, before } = yield* seedOriginCollision;
    const result = yield* repo.insertRecord(existing);
    assert.deepEqual(result, { status: "already_exists", existing });
    assert.deepEqual(yield* snapshot, before);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("rolls back origin collision repair when moving the winner would create a cycle", () =>
  Effect.gen(function* () {
    const { repo, updatedAt, snapshot, before } = yield* seedOriginCollision;
    const error = yield* Effect.flip(
      repo.updateRecordCas({
        recordId: "winner",
        expectedRevision: 1,
        originProjectId: projectId("destination"),
        supersedesId: "child",
        updatedAt,
      }),
    );
    assert.equal(error._tag, "PersistenceSqlError");
    assert.include(error.message, "Lineage cycle detected");
    assert.deepEqual(yield* snapshot, before);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "rejects same-revision non-pending CAS writes without mutating or repairing collisions",
  () =>
    Effect.gen(function* () {
      const { repo, updatedAt, snapshot, before } = yield* seedOriginCollision;
      const cases = [
        { expectedPendingJson: null as string | null | undefined, contentHash: "changed" },
        {
          expectedPendingJson: null as string | null | undefined,
          payloadJson: JSON.stringify({ text: "changed" }),
        },
        {
          expectedPendingJson: undefined,
          pendingJson: JSON.stringify({ intent: "stage" }),
        },
      ];
      for (const patch of cases) {
        const error = yield* Effect.flip(
          repo.updateRecordCas({
            recordId: "winner",
            expectedRevision: 1,
            nextRevision: 1,
            ...patch,
            updatedAt,
          }),
        );
        assert.equal(error._tag, "PersistenceSqlError");
        assert.equal(error.operation, "SimMemoryRepository.updateRecordCas");
        assert.deepEqual(yield* snapshot, before);
      }
    }).pipe(Effect.provide(makeTestLayer())),
);

it.layer(makeTestLayer())("SimMemoryRepository records and CAS", (it) => {
  it.effect("inserts, fetches, lists with filters, and detects uniqueness conflicts", () =>
    Effect.gen(function* () {
      const repo = yield* SimMemoryRepository.SimMemoryRepository;

      const globalInsert = yield* repo.insertRecord({
        recordId: "rec-global-1",
        lessonId: "lesson-g1",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        contentHash: "hash-g1",
        payloadJson: GLOBAL_PAYLOAD,
        lastRequestId: "req-g1",
        updatedAt: "2026-11-27T10:00:00.000Z",
      });
      assert.equal(globalInsert.status, "inserted");

      const projectInsert = yield* repo.insertRecord({
        recordId: "rec-proj-1",
        lessonId: "lesson-p1",
        originProjectId: projectId("proj-a"),
        projectId: projectId("proj-a"),
        scope: "project",
        status: "active",
        contentHash: "hash-p1",
        payloadJson: null,
        pendingJson: JSON.stringify({ op: "stage" }),
        updatedAt: "2026-11-27T10:01:00.000Z",
      });
      assert.equal(projectInsert.status, "inserted");

      const projectBInsert = yield* repo.insertRecord({
        recordId: "rec-proj-2",
        lessonId: "lesson-p2",
        originProjectId: projectId("proj-b"),
        projectId: projectId("proj-b"),
        scope: "project",
        status: "retired",
        contentHash: "hash-p2",
        payloadJson: null,
        updatedAt: "2026-11-27T10:02:00.000Z",
      });
      assert.equal(projectBInsert.status, "inserted");

      // Duplicate recordId returns already_exists without throwing.
      const dupId = yield* repo.insertRecord({
        recordId: "rec-global-1",
        lessonId: "lesson-other",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        contentHash: "hash-dup",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T10:03:00.000Z",
      });
      assert.equal(dupId.status, "already_exists");
      if (dupId.status === "already_exists") {
        assert.equal(dupId.existing.contentHash, "hash-g1");
      }

      // Duplicate (origin_project_id, lesson_id) returns already_exists.
      const dupOrigin = yield* repo.insertRecord({
        recordId: "rec-proj-1-dup",
        lessonId: "lesson-p1",
        originProjectId: projectId("proj-a"),
        projectId: projectId("proj-a"),
        scope: "project",
        status: "active",
        contentHash: "hash-dup",
        payloadJson: null,
        updatedAt: "2026-11-27T10:04:00.000Z",
      });
      assert.equal(dupOrigin.status, "already_exists");
      if (dupOrigin.status === "already_exists") {
        assert.equal(dupOrigin.existing.recordId, "rec-proj-1");
      }

      // Constraint violation fails cleanly instead of returning already_exists.
      const invalidGlobal = yield* Effect.exit(
        repo.insertRecord({
          recordId: "rec-invalid-global",
          lessonId: "lesson-bad",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-bad",
          payloadJson: null,
          updatedAt: "2026-11-27T10:05:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(invalidGlobal));

      const byOrigin = yield* repo.getRecordByOriginProjectLesson({
        originProjectId: projectId("proj-a"),
        lessonId: "lesson-p1",
      });
      assert.isTrue(Option.isSome(byOrigin));
      if (Option.isSome(byOrigin)) {
        assert.equal(byOrigin.value.recordId, "rec-proj-1");
      }

      const projAWithGlobal = yield* repo.listRecords({
        projectIds: [projectId("proj-a")],
        includeGlobal: true,
      });
      assert.deepEqual(
        projAWithGlobal.map((row) => row.recordId),
        ["rec-proj-1", "rec-global-1"],
      );

      const projAOnly = yield* repo.listRecords({
        projectIds: [projectId("proj-a")],
      });
      assert.deepEqual(
        projAOnly.map((row) => row.recordId),
        ["rec-proj-1"],
      );

      const retiredOnly = yield* repo.listRecords({ statuses: ["retired"] });
      assert.deepEqual(
        retiredOnly.map((row) => row.recordId),
        ["rec-proj-2"],
      );

      const pendingOnly = yield* repo.listRecords({ onlyPending: true });
      assert.deepEqual(
        pendingOnly.map((row) => row.recordId),
        ["rec-proj-1"],
      );

      const emptyProjectSlice = yield* repo.listRecords({ projectIds: [] });
      assert.deepEqual(emptyProjectSlice, []);

      const emptyProjectWithGlobal = yield* repo.listRecords({
        projectIds: [],
        includeGlobal: true,
      });
      assert.deepEqual(
        emptyProjectWithGlobal.map((row) => row.recordId),
        ["rec-global-1"],
      );
    }),
  );

  it.effect("enforces revision and pending-intent CAS on updateRecordCas", () =>
    Effect.gen(function* () {
      const repo = yield* SimMemoryRepository.SimMemoryRepository;

      yield* repo.insertRecord({
        recordId: "rec-cas-1",
        lessonId: "lesson-cas-1",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        contentHash: "hash-v1",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T11:00:00.000Z",
      });

      const missing = yield* repo.updateRecordCas({
        recordId: "rec-missing",
        expectedRevision: 1,
        updatedAt: "2026-11-27T11:00:01.000Z",
      });
      assert.equal(missing.status, "not_found");

      const writers = yield* Effect.forEach(["request-a", "request-b"], (lastRequestId) =>
        repo
          .updateRecordCas({
            recordId: "rec-cas-1",
            expectedRevision: 1,
            nextRevision: 1,
            expectedPendingJson: null,
            lastRequestId,
            updatedAt: "2026-11-27T11:00:00.000Z",
          })
          .pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: (row) => row.status })),
      );
      assert.deepEqual(writers, ["PersistenceSqlError", "PersistenceSqlError"]);
      assert.isNull(Option.getOrThrow(yield* repo.getRecordById("rec-cas-1")).lastRequestId);

      // Phase 1: stage pending intent without bumping revision.
      const pendingPayload = JSON.stringify({ intent: "demote", targetProjectId: "proj-a" });
      const staged = yield* repo.updateRecordCas({
        recordId: "rec-cas-1",
        expectedRevision: 1,
        expectedPendingJson: null,
        nextRevision: 1,
        pendingJson: pendingPayload,
        updatedAt: "2026-11-27T11:01:00.000Z",
      });
      assert.equal(staged.status, "updated");
      if (staged.status === "updated") {
        assert.equal(staged.record.revision, 1);
        assert.equal(staged.record.pendingJson, pendingPayload);
      }

      // Guarded same-revision rollback/clearing succeeds without bumping revision.
      const cleared = yield* repo.updateRecordCas({
        recordId: "rec-cas-1",
        expectedRevision: 1,
        expectedPendingJson: pendingPayload,
        nextRevision: 1,
        pendingJson: null,
        updatedAt: "2026-11-27T11:01:10.000Z",
      });
      assert.equal(cleared.status, "updated");
      if (cleared.status === "updated") {
        assert.equal(cleared.record.revision, 1);
        assert.equal(cleared.record.pendingJson, null);
      }

      // Same-revision writes changing content/metadata or omitting expectedPendingJson must reject.
      const sameRevInvalidCases = [
        {
          expectedPendingJson: null as string | null | undefined,
          contentHash: "hash-same-rev-rejected",
          pendingJson: pendingPayload,
        },
        {
          expectedPendingJson: null as string | null | undefined,
          payloadJson: JSON.stringify({ text: "same-rev-rejected" }),
          pendingJson: pendingPayload,
        },
        {
          expectedPendingJson: null as string | null | undefined,
          status: "retired" as const,
          pendingJson: pendingPayload,
        },
        {
          expectedPendingJson: undefined,
          pendingJson: pendingPayload,
        },
      ];
      for (const patch of sameRevInvalidCases) {
        const err = yield* Effect.flip(
          repo.updateRecordCas({
            recordId: "rec-cas-1",
            expectedRevision: 1,
            nextRevision: 1,
            ...patch,
            updatedAt: "2026-11-27T11:01:15.000Z",
          }),
        );
        assert.equal(err._tag, "PersistenceSqlError");
        assert.equal(err.operation, "SimMemoryRepository.updateRecordCas");
      }
      const unchangedAfterSameRevReject = Option.getOrThrow(yield* repo.getRecordById("rec-cas-1"));
      assert.equal(unchangedAfterSameRevReject.revision, 1);
      assert.equal(unchangedAfterSameRevReject.contentHash, "hash-v1");
      assert.equal(unchangedAfterSameRevReject.payloadJson, GLOBAL_PAYLOAD);
      assert.equal(unchangedAfterSameRevReject.pendingJson, null);

      // Re-stage pending intent to verify pending_conflict and Phase 2 finalization.
      const restaged = yield* repo.updateRecordCas({
        recordId: "rec-cas-1",
        expectedRevision: 1,
        expectedPendingJson: null,
        nextRevision: 1,
        pendingJson: pendingPayload,
        updatedAt: "2026-11-27T11:01:20.000Z",
      });
      assert.equal(restaged.status, "updated");

      // Concurrent writer expecting no pending intent gets pending_conflict.
      const concurrentStage = yield* repo.updateRecordCas({
        recordId: "rec-cas-1",
        expectedRevision: 1,
        expectedPendingJson: null,
        pendingJson: JSON.stringify({ intent: "other" }),
        updatedAt: "2026-11-27T11:01:30.000Z",
      });
      assert.equal(concurrentStage.status, "pending_conflict");
      if (concurrentStage.status === "pending_conflict") {
        assert.equal(concurrentStage.current.pendingJson, pendingPayload);
      }

      // Phase 2: finalize matching pending intent and advance revision.
      const finalized = yield* repo.updateRecordCas({
        recordId: "rec-cas-1",
        expectedRevision: 1,
        expectedPendingJson: pendingPayload,
        status: "revised",
        contentHash: "hash-v2",
        pendingJson: null,
        lastRequestId: "req-cas-2",
        updatedAt: "2026-11-27T11:02:00.000Z",
      });
      assert.equal(finalized.status, "updated");
      if (finalized.status === "updated") {
        assert.equal(finalized.record.revision, 2);
        assert.equal(finalized.record.status, "revised");
        assert.equal(finalized.record.pendingJson, null);
        assert.equal(finalized.record.contentHash, "hash-v2");
        assert.equal(finalized.record.payloadJson, GLOBAL_PAYLOAD);
      }

      // Stale revision fails cleanly with revision_conflict.
      const stale = yield* repo.updateRecordCas({
        recordId: "rec-cas-1",
        expectedRevision: 1,
        status: "retired",
        updatedAt: "2026-11-27T11:03:00.000Z",
      });
      assert.equal(stale.status, "revision_conflict");
      if (stale.status === "revision_conflict") {
        assert.equal(stale.current.revision, 2);
        assert.equal(stale.current.status, "revised");
      }

      // Invalid decreasing nextRevision fails.
      const badBounds = yield* Effect.exit(
        repo.updateRecordCas({
          recordId: "rec-cas-1",
          expectedRevision: 2,
          nextRevision: 1,
          updatedAt: "2026-11-27T11:04:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(badBounds));

      // Two content-edit writers racing on expectedRevision: 1 advance rev 2 and conflict.
      yield* repo.insertRecord({
        recordId: "rec-cas-race",
        lessonId: "lesson-cas-race",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        contentHash: "race-v1",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T11:05:00.000Z",
      });
      const raceFirst = yield* repo.updateRecordCas({
        recordId: "rec-cas-race",
        expectedRevision: 1,
        contentHash: "race-writer-1",
        payloadJson: JSON.stringify({ text: "writer-1" }),
        updatedAt: "2026-11-27T11:05:01.000Z",
      });
      assert.equal(raceFirst.status, "updated");
      if (raceFirst.status === "updated") {
        assert.equal(raceFirst.record.revision, 2);
      }
      const raceSecond = yield* repo.updateRecordCas({
        recordId: "rec-cas-race",
        expectedRevision: 1,
        contentHash: "race-writer-2",
        payloadJson: JSON.stringify({ text: "writer-2" }),
        updatedAt: "2026-11-27T11:05:02.000Z",
      });
      assert.equal(raceSecond.status, "revision_conflict");
      if (raceSecond.status === "revision_conflict") {
        assert.equal(raceSecond.current.revision, 2);
        assert.equal(raceSecond.current.contentHash, "race-writer-1");
      }
    }),
  );

  it.effect("performs atomic supersede lineage writes and rolls back on any failure", () =>
    Effect.gen(function* () {
      const repo = yield* SimMemoryRepository.SimMemoryRepository;

      yield* repo.insertRecord({
        recordId: "rec-old",
        lessonId: "lesson-old",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        contentHash: "hash-old",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T12:00:00.000Z",
      });
      yield* repo.insertRecord({
        recordId: "rec-blocker",
        lessonId: "lesson-blocker",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        contentHash: "hash-blocker",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T12:00:01.000Z",
      });

      // Attach evidence on old record to verify supersede preserves it.
      yield* repo.recordInjections({
        threadId: threadId("th-sup-1"),
        runId: runId("run-sup-1"),
        providerInstanceId: providerInstanceId("prov-1"),
        model: "claude-sonnet",
        injectedAt: "2026-11-27T12:00:10.000Z",
        records: [{ recordId: "rec-old", revision: 1 }],
      });
      yield* repo.recordOutcome({
        recordId: "rec-old",
        revision: 1,
        providerInstanceId: providerInstanceId("prov-1"),
        model: "claude-sonnet",
        evidenceKey: "attempt-old-1",
        threadId: threadId("th-sup-1"),
        runId: runId("run-sup-1"),
        source: "verify",
        result: "fail",
        summary: "Failed before supersede.",
        observedAt: "2026-11-27T12:00:20.000Z",
      });

      // Collision on replacement recordId must roll back old record status/revision.
      const collision = yield* repo.supersedeRecordCas({
        supersededId: "rec-old",
        expectedRevision: 1,
        replacement: {
          recordId: "rec-blocker",
          lessonId: "lesson-new",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-new",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T12:01:00.000Z",
        },
        updatedAt: "2026-11-27T12:01:00.000Z",
      });
      assert.equal(collision.status, "already_exists");

      const afterCollision = yield* repo.getRecordById("rec-old");
      assert.isTrue(Option.isSome(afterCollision));
      if (Option.isSome(afterCollision)) {
        assert.equal(afterCollision.value.status, "active");
        assert.equal(afterCollision.value.revision, 1);
      }

      // SQL constraint error on replacement must also roll back old record.
      const badReplacement = yield* Effect.exit(
        repo.supersedeRecordCas({
          supersededId: "rec-old",
          expectedRevision: 1,
          replacement: {
            recordId: "rec-invalid-new",
            lessonId: "lesson-bad",
            originProjectId: null,
            projectId: null,
            scope: "global",
            status: "active",
            contentHash: "hash-bad",
            payloadJson: null,
            updatedAt: "2026-11-27T12:01:30.000Z",
          },
          updatedAt: "2026-11-27T12:01:30.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(badReplacement));

      const afterBadSql = yield* repo.getRecordById("rec-old");
      assert.isTrue(Option.isSome(afterBadSql));
      if (Option.isSome(afterBadSql)) {
        assert.equal(afterBadSql.value.status, "active");
        assert.equal(afterBadSql.value.revision, 1);
      }

      // Self-supersede must fail and leave old record untouched.
      const selfSupersede = yield* Effect.exit(
        repo.supersedeRecordCas({
          supersededId: "rec-old",
          expectedRevision: 1,
          replacement: {
            recordId: "rec-old",
            lessonId: "lesson-old",
            originProjectId: null,
            projectId: null,
            scope: "global",
            status: "active",
            contentHash: "hash-self",
            payloadJson: GLOBAL_PAYLOAD,
            updatedAt: "2026-11-27T12:01:45.000Z",
          },
          updatedAt: "2026-11-27T12:01:45.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(selfSupersede));

      // Same-revision supersede must fail without mutating the record.
      const sameRevSupersede = yield* Effect.flip(
        repo.supersedeRecordCas({
          supersededId: "rec-old",
          expectedRevision: 1,
          nextSupersededRevision: 1,
          replacement: {
            recordId: "rec-same-rev-new",
            lessonId: "lesson-same-rev-new",
            originProjectId: null,
            projectId: null,
            scope: "global",
            status: "active",
            contentHash: "hash-same-rev-new",
            payloadJson: GLOBAL_PAYLOAD,
            updatedAt: "2026-11-27T12:01:50.000Z",
          },
          updatedAt: "2026-11-27T12:01:50.000Z",
        }),
      );
      assert.equal(sameRevSupersede._tag, "PersistenceSqlError");
      assert.equal(sameRevSupersede.operation, "SimMemoryRepository.supersedeRecordCas");
      assert.include(sameRevSupersede.message, "Invalid CAS revision bounds");
      const afterSameRevSupersede = Option.getOrThrow(yield* repo.getRecordById("rec-old"));
      assert.equal(afterSameRevSupersede.status, "active");
      assert.equal(afterSameRevSupersede.revision, 1);

      // Valid atomic supersede commits both ends.
      const superseded = yield* repo.supersedeRecordCas({
        supersededId: "rec-old",
        expectedRevision: 1,
        supersededLastRequestId: "req-sup-1",
        replacement: {
          recordId: "rec-new",
          lessonId: "lesson-new",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-new",
          payloadJson: JSON.stringify({ text: "Adapted rule after failure." }),
          lastRequestId: "req-sup-1",
          updatedAt: "2026-11-27T12:02:00.000Z",
        },
        updatedAt: "2026-11-27T12:02:00.000Z",
      });
      assert.equal(superseded.status, "superseded");
      if (superseded.status === "superseded") {
        assert.equal(superseded.superseded.status, "superseded");
        assert.equal(superseded.superseded.revision, 2);
        assert.equal(superseded.replacement.recordId, "rec-new");
        assert.equal(superseded.replacement.supersedesId, "rec-old");
        assert.equal(superseded.replacement.revision, 1);
      }

      // Already-superseded record cannot be superseded again.
      const secondSupersede = yield* repo.supersedeRecordCas({
        supersededId: "rec-old",
        expectedRevision: 2,
        replacement: {
          recordId: "rec-new-2",
          lessonId: "lesson-new-2",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-new-2",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T12:03:00.000Z",
        },
        updatedAt: "2026-11-27T12:03:00.000Z",
      });
      assert.equal(secondSupersede.status, "already_superseded");

      // Preserved evidence on rec-old remains queryable.
      const oldOutcomes = yield* repo.listOutcomes({ recordId: "rec-old", revision: 1 });
      assert.equal(oldOutcomes.length, 1);
      assert.equal(oldOutcomes[0]?.result, "fail");
    }),
  );
});

it.layer(makeTestLayer())("SimMemoryRepository exposure, precedence, and ordering", (it) => {
  it.effect(
    "deduplicates exposure per accepted run/record and preserves original accepted revision",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-exp-1",
          lessonId: "lesson-exp-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T13:00:00.000Z",
        });

        const first = yield* repo.recordInjections({
          threadId: threadId("th-1"),
          runId: runId("run-1"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "gpt-5",
          injectedAt: "2026-11-27T13:00:10.000Z",
          records: [
            { recordId: "rec-exp-1", revision: 1 },
            { recordId: "rec-exp-1", revision: 1 },
          ],
        });
        assert.deepEqual(first.insertedRecordIds, ["rec-exp-1"]);

        // Replay with a newer revision must NOT increment or overwrite original revision 1.
        const replay = yield* repo.recordInjections({
          threadId: threadId("th-1"),
          runId: runId("run-1"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "gpt-5",
          injectedAt: "2026-11-27T13:05:00.000Z",
          records: [{ recordId: "rec-exp-1", revision: 2 }],
        });
        assert.deepEqual(replay.insertedRecordIds, []);

        const runInjections = yield* repo.listInjectionsForRun({
          threadId: threadId("th-1"),
          runId: runId("run-1"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "gpt-5",
        });
        assert.equal(runInjections.length, 1);
        assert.equal(runInjections[0]?.revision, 1);
        assert.equal(runInjections[0]?.injectedAt, "2026-11-27T13:00:10.000Z");

        // Distinct run, providerInstanceId (including absent), and model count independently.
        yield* repo.recordInjections({
          threadId: threadId("th-1"),
          runId: runId("run-2"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "gpt-5",
          injectedAt: "2026-11-27T13:01:00.000Z",
          records: [{ recordId: "rec-exp-1", revision: 1 }],
        });
        yield* repo.recordInjections({
          threadId: threadId("th-1"),
          runId: runId("run-1"),
          model: "gpt-5",
          injectedAt: "2026-11-27T13:01:00.000Z",
          records: [{ recordId: "rec-exp-1", revision: 1 }],
        });
        yield* repo.recordInjections({
          threadId: threadId("th-1"),
          runId: runId("run-1"),
          providerInstanceId: providerInstanceId("prov-b"),
          model: "gpt-5",
          injectedAt: "2026-11-27T13:01:00.000Z",
          records: [{ recordId: "rec-exp-1", revision: 1 }],
        });

        const stats = yield* repo.getModelStats({ recordId: "rec-exp-1", revision: 1 });
        assert.equal(stats.length, 3);
        for (const stat of stats) {
          decodeSimModelStat(stat);
        }

        const absentProv = stats.find((s) => s.providerInstanceId === undefined);
        const provA = stats.find((s) => s.providerInstanceId === providerInstanceId("prov-a"));
        const provB = stats.find((s) => s.providerInstanceId === providerInstanceId("prov-b"));
        assert.equal(absentProv?.injections, 1);
        assert.equal(absentProv?.transferStatus, "untested");
        assert.equal(provA?.injections, 2);
        assert.equal(provB?.injections, 1);
      }),
  );

  it.effect(
    "deduplicates evidence keys across sources with explicit verdict precedence and timestamp-then-key ordering",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-prec-1",
          lessonId: "lesson-prec-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-p",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T14:00:00.000Z",
        });

        // 1. Receipt recorded pass, then authoritative verify overrides with fail (even with earlier timestamp).
        yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-1",
          threadId: threadId("th-p1"),
          runId: runId("run-p1"),
          source: "receipt",
          result: "pass",
          summary: "Mirrored task receipt pass.",
          observedAt: "2026-11-27T14:01:00.000Z",
        });
        const overridden = yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-1",
          threadId: threadId("th-p1"),
          runId: runId("run-p1"),
          source: "verify",
          result: "fail",
          summary: "Authoritative verify failure.",
          observedAt: "2026-11-27T14:00:30.000Z",
        });
        assert.equal(overridden.source, "verify");
        assert.equal(overridden.result, "fail");
        assert.equal(overridden.summary, "Authoritative verify failure.");

        // 2. Later checklist bookkeeping cannot overwrite verify verdict.
        const ignoredChecklist = yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-1",
          threadId: threadId("th-p1"),
          runId: runId("run-p1"),
          source: "checklist",
          result: "pass",
          summary: "Mirrored checklist completion.",
          observedAt: "2026-11-27T14:02:00.000Z",
        });
        assert.equal(ignoredChecklist.source, "verify");
        assert.equal(ignoredChecklist.result, "fail");

        // 3. Mirrored bookkeeping with same verdict is skipped (keeps original receipt provenance).
        yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-2",
          source: "receipt",
          result: "pass",
          summary: "Receipt pass.",
          observedAt: "2026-11-27T14:03:00.000Z",
        });
        const mirrored = yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-2",
          source: "checklist",
          result: "pass",
          summary: "Checklist duplicate pass.",
          observedAt: "2026-11-27T14:04:00.000Z",
        });
        assert.equal(mirrored.source, "receipt");
        assert.equal(mirrored.summary, "Receipt pass.");

        // 4. Within same tier, explicit verdict outranks retry/note; fail breaks exact timestamp ties.
        yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-3",
          source: "review",
          result: "retry",
          summary: "Reviewer requested retry.",
          observedAt: "2026-11-27T14:05:00.000Z",
        });
        const promotedToVerdict = yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-3",
          source: "verify",
          result: "pass",
          summary: "Verify explicit pass.",
          observedAt: "2026-11-27T14:05:00.000Z",
        });
        assert.equal(promotedToVerdict.result, "pass");

        const failBreaksTie = yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "attempt-3",
          source: "review",
          result: "fail",
          summary: "Review explicit fail at same timestamp.",
          observedAt: "2026-11-27T14:05:00.000Z",
        });
        assert.equal(failBreaksTie.result, "fail");
        assert.equal(failBreaksTie.source, "review");

        // 5. Latest by (observed_at DESC, evidence_key DESC) across distinct keys at equal timestamp.
        yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "tie-key-a",
          source: "verify",
          result: "fail",
          summary: "Tie key A fail.",
          observedAt: "2026-11-27T14:10:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-prec-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "claude-sonnet",
          evidenceKey: "tie-key-b",
          source: "verify",
          result: "pass",
          summary: "Tie key B pass.",
          observedAt: "2026-11-27T14:10:00.000Z",
        });

        const stats = yield* repo.getModelStats({ recordId: "rec-prec-1", revision: 1 });
        assert.equal(stats.length, 1);
        const stat = stats[0]!;
        decodeSimModelStat(stat);
        // Outcomes: attempt-1 (fail), attempt-2 (pass), attempt-3 (fail), tie-key-a (fail), tie-key-b (pass)
        assert.equal(stat.passes, 2);
        assert.equal(stat.fails, 3);
        assert.equal(stat.retries, 0);
        assert.equal(stat.transferStatus, "confirmed");
        assert.equal(stat.lastObservedSummary, "Tie key B pass.");
        assert.equal(stat.lastObservedAt, "2026-11-27T14:10:00.000Z");
      }),
  );
});

it.layer(makeTestLayer())("SimMemoryRepository aggregation and transferStatus lifecycle", (it) => {
  it.effect(
    "aggregates exposure and outcomes separately without Cartesian multiplication and handles fail->pass, notes, retries, and out-of-order late events",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-agg-1",
          lessonId: "lesson-agg-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-agg-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T15:00:00.000Z",
        });

        // 3 distinct accepted runs inject rec-agg-1 rev 1.
        for (const n of [1, 2, 3]) {
          yield* repo.recordInjections({
            threadId: threadId("th-agg"),
            runId: runId(`run-agg-${n}`),
            providerInstanceId: providerInstanceId("prov-main"),
            model: "gpt-5",
            injectedAt: `2026-11-27T15:00:0${n}.000Z`,
            records: [{ recordId: "rec-agg-1", revision: 1 }],
          });
        }

        // First fail -> regressed.
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-main"),
          model: "gpt-5",
          evidenceKey: "ev-1",
          source: "verify",
          result: "fail",
          summary: "Initial regression.",
          observedAt: "2026-11-27T15:01:00.000Z",
        });
        const afterFail = yield* repo.getModelStats({ recordId: "rec-agg-1", revision: 1 });
        assert.equal(afterFail[0]?.transferStatus, "regressed");
        assert.equal(afterFail[0]?.injections, 3);
        assert.equal(afterFail[0]?.fails, 1);

        // Retry + manual note do not clear regressed, but note updates latest summary/timestamp.
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-main"),
          model: "gpt-5",
          evidenceKey: "ev-2",
          source: "verify",
          result: "retry",
          summary: "Transient retry.",
          observedAt: "2026-11-27T15:02:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-main"),
          model: "gpt-5",
          evidenceKey: "manual-note-1",
          source: "manual",
          result: "note",
          summary: "Investigating root cause.",
          observedAt: "2026-11-27T15:03:00.000Z",
        });
        const afterNote = yield* repo.getModelStats({ recordId: "rec-agg-1", revision: 1 });
        assert.equal(afterNote[0]?.transferStatus, "regressed");
        assert.equal(afterNote[0]?.retries, 1);
        assert.equal(afterNote[0]?.fails, 1);
        assert.equal(afterNote[0]?.passes, 0);
        assert.equal(afterNote[0]?.lastObservedSummary, "Investigating root cause.");
        assert.equal(afterNote[0]?.lastObservedAt, "2026-11-27T15:03:00.000Z");

        // Later pass on same revision -> confirmed (fail->pass on same revision).
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-main"),
          model: "gpt-5",
          evidenceKey: "ev-3",
          source: "verify",
          result: "pass",
          summary: "Passed on same revision.",
          observedAt: "2026-11-27T15:05:00.000Z",
        });

        // Late-arriving older fail at T=15:04 increments fails but must NOT override T=15:05 pass.
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-main"),
          model: "gpt-5",
          evidenceKey: "ev-late-fail",
          source: "review",
          result: "fail",
          summary: "Late review fail from earlier run.",
          observedAt: "2026-11-27T15:04:00.000Z",
        });

        // Subsequent manual note updates summary/timestamp without losing confirmed status.
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-main"),
          model: "gpt-5",
          evidenceKey: "manual-note-2",
          source: "manual",
          result: "note",
          summary: "Follow-up operator note.",
          observedAt: "2026-11-27T15:06:00.000Z",
        });

        const settled = yield* repo.getModelStats({ recordId: "rec-agg-1", revision: 1 });
        assert.equal(settled.length, 1);
        const stat = settled[0]!;
        decodeSimModelStat(stat);
        // 3 injections and 6 outcome rows must NOT cross-multiply.
        assert.equal(stat.injections, 3);
        assert.equal(stat.passes, 1);
        assert.equal(stat.fails, 2);
        assert.equal(stat.retries, 1);
        assert.equal(stat.transferStatus, "confirmed");
        assert.equal(stat.lastObservedSummary, "Follow-up operator note.");
        assert.equal(stat.lastObservedAt, "2026-11-27T15:06:00.000Z");

        // Model with ONLY manual note and retry (no pass/fail) stays untested.
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          model: "claude-haiku",
          evidenceKey: "haiku-retry",
          source: "verify",
          result: "retry",
          summary: "Retried command.",
          observedAt: "2026-11-27T15:07:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-agg-1",
          revision: 1,
          model: "claude-haiku",
          evidenceKey: "haiku-note",
          source: "manual",
          result: "note",
          summary: "Manual observation only.",
          observedAt: "2026-11-27T15:08:00.000Z",
        });
        const withNoteOnly = yield* repo.getModelStats({ recordId: "rec-agg-1", revision: 1 });
        const haiku = withNoteOnly.find((s) => s.model === "claude-haiku")!;
        decodeSimModelStat(haiku);
        assert.equal(haiku.providerInstanceId, undefined);
        assert.equal(haiku.injections, 0);
        assert.equal(haiku.passes, 0);
        assert.equal(haiku.fails, 0);
        assert.equal(haiku.retries, 1);
        assert.equal(haiku.transferStatus, "untested");
        assert.equal(haiku.lastObservedSummary, "Manual observation only.");
        assert.equal(haiku.lastObservedAt, "2026-11-27T15:08:00.000Z");
      }),
  );

  it.effect(
    "computes adapted on revised pass after earlier fail (both in-place and supersede), isolates late rev-1 run outcomes, and handles replays",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-rev-1",
          lessonId: "lesson-rev-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-r1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T16:00:00.000Z",
        });

        // Run 1 injects rev 1 for prov-a / model-a.
        yield* repo.recordInjections({
          threadId: threadId("th-rev"),
          runId: runId("run-r1"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-a",
          injectedAt: "2026-11-27T16:00:10.000Z",
          records: [{ recordId: "rec-rev-1", revision: 1 }],
        });

        // Revise rec-rev-1 in place to rev 2 BEFORE run-r1's outcome arrives (late event test).
        const revised = yield* repo.updateRecordCas({
          recordId: "rec-rev-1",
          expectedRevision: 1,
          status: "revised",
          contentHash: "hash-r2",
          payloadJson: JSON.stringify({ text: "Refined guidance rev 2." }),
          updatedAt: "2026-11-27T16:01:00.000Z",
        });
        assert.equal(revised.status, "updated");

        // Late outcome for run-r1 must attribute strictly to rev 1, NOT rev 2.
        const lateOutcomes = yield* repo.recordRunOutcomes({
          threadId: threadId("th-rev"),
          runId: runId("run-r1"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-a",
          evidenceKey: "attempt-r1",
          source: "verify",
          result: "fail",
          summary: "Late fail from rev 1 run.",
          observedAt: "2026-11-27T16:01:30.000Z",
        });
        assert.equal(lateOutcomes.length, 1);
        assert.equal(lateOutcomes[0]?.revision, 1);

        // Replay of run-r1 outcome must not double-count.
        yield* repo.recordRunOutcomes({
          threadId: threadId("th-rev"),
          runId: runId("run-r1"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-a",
          evidenceKey: "attempt-r1",
          source: "verify",
          result: "fail",
          summary: "Late fail from rev 1 run.",
          observedAt: "2026-11-27T16:01:30.000Z",
        });

        // Current revision (rev 2) has no exposure/outcomes yet; rev 1 fail must NOT leak into rev 2.
        const rev2Before = yield* repo.getModelStats({ recordId: "rec-rev-1" });
        assert.deepEqual(rev2Before, []);

        // Inject rev 2 into model-a (which failed rev 1) and model-b (which never failed rev 1).
        yield* repo.recordInjections({
          threadId: threadId("th-rev"),
          runId: runId("run-r2-a"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-a",
          injectedAt: "2026-11-27T16:02:00.000Z",
          records: [{ recordId: "rec-rev-1", revision: 2 }],
        });
        yield* repo.recordInjections({
          threadId: threadId("th-rev"),
          runId: runId("run-r2-b"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-b",
          injectedAt: "2026-11-27T16:02:01.000Z",
          records: [{ recordId: "rec-rev-1", revision: 2 }],
        });

        // Before verdicts on rev 2, both models are untested (rev 1 fail does not mark rev 2 regressed).
        const rev2Untested = yield* repo.getModelStats({ recordId: "rec-rev-1", revision: 2 });
        assert.equal(rev2Untested.length, 2);
        assert.equal(rev2Untested[0]?.transferStatus, "untested");
        assert.equal(rev2Untested[1]?.transferStatus, "untested");

        // Record pass on rev 2 for both models, plus replay for model-a.
        yield* repo.recordRunOutcomes({
          threadId: threadId("th-rev"),
          runId: runId("run-r2-a"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-a",
          evidenceKey: "attempt-r2-a",
          source: "verify",
          result: "pass",
          summary: "Passed after rev 2 revision.",
          observedAt: "2026-11-27T16:03:00.000Z",
        });
        yield* repo.recordRunOutcomes({
          threadId: threadId("th-rev"),
          runId: runId("run-r2-a"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-a",
          evidenceKey: "attempt-r2-a",
          source: "receipt",
          result: "pass",
          summary: "Mirrored receipt pass.",
          observedAt: "2026-11-27T16:03:05.000Z",
        });
        yield* repo.recordRunOutcomes({
          threadId: threadId("th-rev"),
          runId: runId("run-r2-b"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-b",
          evidenceKey: "attempt-r2-b",
          source: "verify",
          result: "pass",
          summary: "Passed cleanly on first attempt.",
          observedAt: "2026-11-27T16:03:10.000Z",
        });

        const rev2Stats = yield* repo.getModelStats({ recordId: "rec-rev-1" });
        const modelAStat = rev2Stats.find((s) => s.model === "model-a")!;
        const modelBStat = rev2Stats.find((s) => s.model === "model-b")!;
        assert.equal(modelAStat.injections, 1);
        assert.equal(modelAStat.passes, 1);
        assert.equal(modelAStat.fails, 0);
        assert.equal(modelAStat.transferStatus, "adapted");
        assert.equal(modelAStat.lastObservedSummary, "Passed after rev 2 revision.");
        assert.equal(modelBStat.injections, 1);
        assert.equal(modelBStat.passes, 1);
        assert.equal(modelBStat.transferStatus, "confirmed");

        // Per-revision history keeps rev 1 (regressed) and rev 2 (adapted / confirmed) separate.
        const history = yield* repo.listRevisionModelStats("rec-rev-1");
        assert.deepEqual(
          history.map((entry) => entry.revision),
          [1, 2],
        );
        assert.equal(history[0]?.stats[0]?.transferStatus, "regressed");
        assert.equal(history[0]?.stats[0]?.fails, 1);
        assert.equal(
          history[1]?.stats.find((s) => s.model === "model-a")?.transferStatus,
          "adapted",
        );

        // Supersede lineage: replacement passing after ancestor fail also yields adapted.
        const supResult = yield* repo.supersedeRecordCas({
          supersededId: "rec-rev-1",
          expectedRevision: 2,
          replacement: {
            recordId: "rec-rev-2",
            lessonId: "lesson-rev-2",
            originProjectId: null,
            projectId: null,
            scope: "global",
            status: "active",
            contentHash: "hash-sup-2",
            payloadJson: JSON.stringify({ text: "Superseding rule." }),
            updatedAt: "2026-11-27T16:04:00.000Z",
          },
          updatedAt: "2026-11-27T16:04:00.000Z",
        });
        assert.equal(supResult.status, "superseded");

        yield* repo.recordOutcome({
          recordId: "rec-rev-2",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-a",
          evidenceKey: "attempt-sup-a",
          source: "verify",
          result: "pass",
          summary: "Superseding rule passed for model-a.",
          observedAt: "2026-11-27T16:05:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-rev-2",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-a"),
          model: "model-b",
          evidenceKey: "attempt-sup-b",
          source: "verify",
          result: "pass",
          summary: "Superseding rule passed for model-b.",
          observedAt: "2026-11-27T16:05:01.000Z",
        });

        const batched = yield* repo.getModelStatsForRecords([
          { recordId: "rec-rev-1", revision: 1 },
          { recordId: "rec-rev-2", revision: 1 },
        ]);
        assert.equal(batched.get("rec-rev-1")?.get(1)?.[0]?.transferStatus, "regressed");
        assert.equal(
          batched
            .get("rec-rev-2")
            ?.get(1)
            ?.find((s) => s.model === "model-a")?.transferStatus,
          "adapted",
        );
        assert.equal(
          batched
            .get("rec-rev-2")
            ?.get(1)
            ?.find((s) => s.model === "model-b")?.transferStatus,
          "confirmed",
        );

        // Run with no recorded injections produces empty outcomes without error.
        const unattributed = yield* repo.recordRunOutcomes({
          threadId: threadId("th-unknown"),
          runId: runId("run-unknown"),
          model: "model-a",
          evidenceKey: "attempt-none",
          source: "verify",
          result: "pass",
          summary: "No injected records.",
          observedAt: "2026-11-27T16:06:00.000Z",
        });
        assert.deepEqual(unattributed, []);
      }),
  );

  it.effect(
    "covers adversarial edge cases: multi-hop lineage adapted, batch FK rollback, duplicate targets, manual precedence, and half-null run refs",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        // Multi-hop supersede lineage R1 -> R2 -> R3: R1 fails, R2 untested, R3 passes => adapted.
        yield* repo.insertRecord({
          recordId: "rec-hop-1",
          lessonId: "lesson-hop-1",
          originProjectId: projectId("proj-hop"),
          projectId: projectId("proj-hop"),
          scope: "project",
          status: "active",
          contentHash: "hash-hop-1",
          payloadJson: null,
          updatedAt: "2026-11-27T17:00:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-hop-1",
          revision: 1,
          model: "model-hop",
          evidenceKey: "hop-fail",
          source: "verify",
          result: "fail",
          summary: "Hop 1 failed.",
          observedAt: "2026-11-27T17:00:10.000Z",
        });

        // Origin-project/lesson uniqueness collision on supersede rolls back rec-hop-1 cleanly.
        const originCollision = yield* repo.supersedeRecordCas({
          supersededId: "rec-hop-1",
          expectedRevision: 1,
          replacement: {
            recordId: "rec-hop-2-dup-lesson",
            lessonId: "lesson-hop-1",
            originProjectId: projectId("proj-hop"),
            projectId: projectId("proj-hop"),
            scope: "project",
            status: "active",
            contentHash: "hash-hop-dup",
            payloadJson: null,
            updatedAt: "2026-11-27T17:00:20.000Z",
          },
          updatedAt: "2026-11-27T17:00:20.000Z",
        });
        assert.equal(originCollision.status, "already_exists");
        const hop1Unchanged = yield* repo.getRecordById("rec-hop-1");
        assert.isTrue(Option.isSome(hop1Unchanged));
        if (Option.isSome(hop1Unchanged)) {
          assert.equal(hop1Unchanged.value.status, "active");
          assert.equal(hop1Unchanged.value.revision, 1);
        }

        const hop2 = yield* repo.supersedeRecordCas({
          supersededId: "rec-hop-1",
          expectedRevision: 1,
          replacement: {
            recordId: "rec-hop-2",
            lessonId: "lesson-hop-2",
            originProjectId: projectId("proj-hop"),
            projectId: projectId("proj-hop"),
            scope: "project",
            status: "active",
            contentHash: "hash-hop-2",
            payloadJson: null,
            updatedAt: "2026-11-27T17:01:00.000Z",
          },
          updatedAt: "2026-11-27T17:01:00.000Z",
        });
        assert.equal(hop2.status, "superseded");

        const hop3 = yield* repo.supersedeRecordCas({
          supersededId: "rec-hop-2",
          expectedRevision: 1,
          replacement: {
            recordId: "rec-hop-3",
            lessonId: "lesson-hop-3",
            originProjectId: projectId("proj-hop"),
            projectId: projectId("proj-hop"),
            scope: "project",
            status: "active",
            contentHash: "hash-hop-3",
            payloadJson: null,
            updatedAt: "2026-11-27T17:02:00.000Z",
          },
          updatedAt: "2026-11-27T17:02:00.000Z",
        });
        assert.equal(hop3.status, "superseded");

        // Manual verdict overrides verify/receipt on same key; subsequent verify cannot downgrade manual.
        yield* repo.recordOutcome({
          recordId: "rec-hop-3",
          revision: 1,
          model: "model-hop",
          evidenceKey: "hop-3-key",
          source: "verify",
          result: "fail",
          summary: "Verify reported fail.",
          observedAt: "2026-11-27T17:03:00.000Z",
        });
        const manualOverride = yield* repo.recordOutcome({
          recordId: "rec-hop-3",
          revision: 1,
          model: "model-hop",
          evidenceKey: "hop-3-key",
          source: "manual",
          result: "pass",
          summary: "Manual operator pass.",
          observedAt: "2026-11-27T17:03:01.000Z",
        });
        assert.equal(manualOverride.source, "manual");
        assert.equal(manualOverride.result, "pass");
        const verifyAfterManual = yield* repo.recordOutcome({
          recordId: "rec-hop-3",
          revision: 1,
          model: "model-hop",
          evidenceKey: "hop-3-key",
          source: "verify",
          result: "fail",
          summary: "Late verify fail.",
          observedAt: "2026-11-27T17:04:00.000Z",
        });
        assert.equal(verifyAfterManual.source, "manual");
        assert.equal(verifyAfterManual.result, "pass");

        // Duplicate target entries in getModelStatsForRecords must not double-count.
        const dedupedBatch = yield* repo.getModelStatsForRecords([
          { recordId: "rec-hop-3", revision: 1 },
          { recordId: "rec-hop-3", revision: 1 },
        ]);
        assert.equal(dedupedBatch.get("rec-hop-3")?.size, 1);
        assert.equal(dedupedBatch.get("rec-hop-3")?.get(1)?.length, 1);
        assert.equal(dedupedBatch.get("rec-hop-3")?.get(1)?.[0]?.passes, 1);
        assert.equal(dedupedBatch.get("rec-hop-3")?.get(1)?.[0]?.transferStatus, "adapted");

        // Missing record stats & empty targets return empty results cleanly.
        assert.deepEqual(yield* repo.getModelStats({ recordId: "rec-does-not-exist" }), []);
        assert.equal((yield* repo.getModelStatsForRecords([])).size, 0);

        // Batch injection with an unknown FK rolls back the entire batch atomically.
        const failedBatch = yield* Effect.exit(
          repo.recordInjections({
            threadId: threadId("th-fk"),
            runId: runId("run-fk"),
            model: "model-hop",
            injectedAt: "2026-11-27T17:05:00.000Z",
            records: [
              { recordId: "rec-hop-3", revision: 1 },
              { recordId: "rec-missing-fk", revision: 1 },
            ],
          }),
        );
        assert.isTrue(Exit.isFailure(failedBatch));
        const afterFkRollback = yield* repo.listInjectionsForRun({
          threadId: threadId("th-fk"),
          runId: runId("run-fk"),
          model: "model-hop",
        });
        assert.deepEqual(afterFkRollback, []);

        // Half-null (threadId without runId) violates CHECK constraint cleanly.
        const halfNull = yield* Effect.exit(
          repo.recordOutcome({
            recordId: "rec-hop-3",
            revision: 1,
            model: "model-hop",
            evidenceKey: "half-null",
            threadId: threadId("th-only"),
            runId: null,
            source: "verify",
            result: "pass",
            summary: "Invalid partial run ref.",
            observedAt: "2026-11-27T17:06:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(halfNull));
      }),
  );
});

it.layer(makeTestLayer())("SimMemoryRepository review regressions", (it) => {
  it.effect(
    "resolves same-key conflicts deterministically regardless of delivery order and preserves explicit verdicts over notes/retries",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-order-1",
          lessonId: "lesson-order-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-order-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T18:00:00.000Z",
        });

        const pass01 = {
          source: "verify" as const,
          result: "pass" as const,
          summary: "Pass at 01.",
          observedAt: "2026-11-27T18:01:00.000Z",
        };
        const fail02 = {
          source: "verify" as const,
          result: "fail" as const,
          summary: "Fail at 02.",
          observedAt: "2026-11-27T18:02:00.000Z",
        };
        const pass03 = {
          source: "verify" as const,
          result: "pass" as const,
          summary: "Pass at 03.",
          observedAt: "2026-11-27T18:03:00.000Z",
        };

        const permutations = [
          { key: "perm-p1-p3-f2", events: [pass01, pass03, fail02] },
          { key: "perm-p1-f2-p3", events: [pass01, fail02, pass03] },
          { key: "perm-p3-f2-p1", events: [pass03, fail02, pass01] },
          { key: "perm-f2-p3-p1", events: [fail02, pass03, pass01] },
        ] as const;

        for (const perm of permutations) {
          let lastRow: SimMemoryRepository.SimMemoryOutcomeRow | undefined;
          for (const event of perm.events) {
            lastRow = yield* repo.recordOutcome({
              recordId: "rec-order-1",
              revision: 1,
              model: "model-perm",
              evidenceKey: perm.key,
              ...event,
            });
          }
          assert.equal(lastRow?.result, "pass");
          assert.equal(lastRow?.observedAt, "2026-11-27T18:03:00.000Z");
          assert.equal(lastRow?.summary, "Pass at 03.");
        }

        // Verify fail + manual note/retry must preserve explicit fail in both delivery orders.
        yield* repo.recordOutcome({
          recordId: "rec-order-1",
          revision: 1,
          model: "model-note-a",
          evidenceKey: "same-key-note",
          source: "verify",
          result: "fail",
          summary: "Verify failed.",
          observedAt: "2026-11-27T18:10:00.000Z",
        });
        const afterManualNote = yield* repo.recordOutcome({
          recordId: "rec-order-1",
          revision: 1,
          model: "model-note-a",
          evidenceKey: "same-key-note",
          source: "manual",
          result: "note",
          summary: "Operator note on failure.",
          observedAt: "2026-11-27T18:11:00.000Z",
        });
        assert.equal(afterManualNote.source, "verify");
        assert.equal(afterManualNote.result, "fail");
        const afterManualRetry = yield* repo.recordOutcome({
          recordId: "rec-order-1",
          revision: 1,
          model: "model-note-a",
          evidenceKey: "same-key-note",
          source: "manual",
          result: "retry",
          summary: "Operator retry note.",
          observedAt: "2026-11-27T18:12:00.000Z",
        });
        assert.equal(afterManualRetry.source, "verify");
        assert.equal(afterManualRetry.result, "fail");

        // Reversed delivery: manual note arrives first, then verify fail replaces it.
        yield* repo.recordOutcome({
          recordId: "rec-order-1",
          revision: 1,
          model: "model-note-b",
          evidenceKey: "same-key-note",
          source: "manual",
          result: "note",
          summary: "Operator note before verify.",
          observedAt: "2026-11-27T18:11:00.000Z",
        });
        const verifyAfterNote = yield* repo.recordOutcome({
          recordId: "rec-order-1",
          revision: 1,
          model: "model-note-b",
          evidenceKey: "same-key-note",
          source: "verify",
          result: "fail",
          summary: "Verify failed.",
          observedAt: "2026-11-27T18:10:00.000Z",
        });
        assert.equal(verifyAfterNote.source, "verify");
        assert.equal(verifyAfterNote.result, "fail");

        // Lower-tier explicit verdict (receipt pass) also outranks manual note in both orders.
        yield* repo.recordOutcome({
          recordId: "rec-order-1",
          revision: 1,
          model: "model-note-c",
          evidenceKey: "same-key-receipt",
          source: "manual",
          result: "note",
          summary: "Manual note.",
          observedAt: "2026-11-27T18:15:00.000Z",
        });
        const receiptOverNote = yield* repo.recordOutcome({
          recordId: "rec-order-1",
          revision: 1,
          model: "model-note-c",
          evidenceKey: "same-key-receipt",
          source: "receipt",
          result: "pass",
          summary: "Receipt pass.",
          observedAt: "2026-11-27T18:14:00.000Z",
        });
        assert.equal(receiptOverNote.source, "receipt");
        assert.equal(receiptOverNote.result, "pass");

        const stats = yield* repo.getModelStats({ recordId: "rec-order-1", revision: 1 });
        const statA = stats.find((s) => s.model === "model-note-a");
        const statB = stats.find((s) => s.model === "model-note-b");
        const statC = stats.find((s) => s.model === "model-note-c");
        assert.equal(statA?.fails, 1);
        assert.equal(statA?.transferStatus, "regressed");
        assert.equal(statB?.fails, 1);
        assert.equal(statB?.transferStatus, "regressed");
        assert.equal(statC?.passes, 1);
        assert.equal(statC?.transferStatus, "confirmed");
      }),
  );

  it.effect(
    "validates positive integer revisions in recordInjections, rolls back atomically, and allows corrected replay",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-val-1",
          lessonId: "lesson-val-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-val-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T19:00:00.000Z",
        });
        yield* repo.insertRecord({
          recordId: "rec-val-2",
          lessonId: "lesson-val-2",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-val-2",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T19:00:01.000Z",
        });

        for (const badRevision of [
          1.5,
          0,
          -1,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.MAX_SAFE_INTEGER + 1,
        ]) {
          const exit = yield* Effect.exit(
            repo.recordInjections({
              threadId: threadId("th-val"),
              runId: runId("run-val"),
              model: "gpt-5",
              injectedAt: "2026-11-27T19:01:00.000Z",
              records: [
                { recordId: "rec-val-1", revision: 1 },
                { recordId: "rec-val-2", revision: badRevision },
              ],
            }),
          );
          assert.isTrue(Exit.isFailure(exit));

          // Neither valid nor invalid entries may persist after rollback.
          const afterFailure = yield* repo.listInjectionsForRun({
            threadId: threadId("th-val"),
            runId: runId("run-val"),
            model: "gpt-5",
          });
          assert.deepEqual(afterFailure, []);
        }

        const unsafeOutcomeExit = yield* Effect.exit(
          repo.recordOutcome({
            recordId: "rec-val-1",
            revision: Number.MAX_SAFE_INTEGER + 1,
            model: "gpt-5",
            evidenceKey: "unsafe-rev",
            source: "verify",
            result: "pass",
            summary: "Unsafe revision must fail.",
            observedAt: "2026-11-27T19:01:30.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(unsafeOutcomeExit));

        // Corrected replay succeeds and commits both records cleanly.
        const replay = yield* repo.recordInjections({
          threadId: threadId("th-val"),
          runId: runId("run-val"),
          model: "gpt-5",
          injectedAt: "2026-11-27T19:02:00.000Z",
          records: [
            { recordId: "rec-val-1", revision: 1 },
            { recordId: "rec-val-2", revision: 1 },
          ],
        });
        assert.deepEqual(replay.insertedRecordIds, ["rec-val-1", "rec-val-2"]);

        const committed = yield* repo.listInjectionsForRun({
          threadId: threadId("th-val"),
          runId: runId("run-val"),
          model: "gpt-5",
        });
        assert.equal(committed.length, 2);
        assert.equal(committed[0]?.revision, 1);
        assert.equal(committed[1]?.revision, 1);
      }),
  );

  it.effect(
    "normalizes offset timestamps to UTC instants for upserts, stats ordering, and evidence-key tie-breaks",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-tz-1",
          lessonId: "lesson-tz-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-tz-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T12:00:00+02:00",
        });
        const inserted = yield* repo.getRecordById("rec-tz-1");
        assert.isTrue(Option.isSome(inserted));
        if (Option.isSome(inserted)) {
          assert.equal(inserted.value.updatedAt, "2026-11-27T10:00:00.000Z");
        }

        // 12:30+02:00 is 10:30Z, which is earlier than 11:00Z.
        const failEarlier = yield* repo.recordOutcome({
          recordId: "rec-tz-1",
          revision: 1,
          model: "model-tz-distinct",
          evidenceKey: "ev-offset-fail",
          source: "verify",
          result: "fail",
          summary: "Earlier failure at 10:30Z.",
          observedAt: "2026-11-27T12:30:00+02:00",
        });
        assert.equal(failEarlier.observedAt, "2026-11-27T10:30:00.000Z");

        const passLater = yield* repo.recordOutcome({
          recordId: "rec-tz-1",
          revision: 1,
          model: "model-tz-distinct",
          evidenceKey: "ev-utc-pass",
          source: "verify",
          result: "pass",
          summary: "Later pass at 11:00Z.",
          observedAt: "2026-11-27T11:00:00Z",
        });
        assert.equal(passLater.observedAt, "2026-11-27T11:00:00.000Z");

        // Same-key upsert with offset timestamps picks 11:00Z pass over 12:30+02:00 fail.
        yield* repo.recordOutcome({
          recordId: "rec-tz-1",
          revision: 1,
          model: "model-tz-same-a",
          evidenceKey: "same-tz",
          source: "verify",
          result: "pass",
          summary: "Later pass at 11:00Z.",
          observedAt: "2026-11-27T11:00:00Z",
        });
        const keptPass = yield* repo.recordOutcome({
          recordId: "rec-tz-1",
          revision: 1,
          model: "model-tz-same-a",
          evidenceKey: "same-tz",
          source: "verify",
          result: "fail",
          summary: "Earlier fail at 10:30Z.",
          observedAt: "2026-11-27T12:30:00+02:00",
        });
        assert.equal(keptPass.result, "pass");
        assert.equal(keptPass.observedAt, "2026-11-27T11:00:00.000Z");

        // Equal instant across distinct offsets (12:30+02:00 == 05:30-05:00): evidence_key DESC breaks ties.
        yield* repo.recordOutcome({
          recordId: "rec-tz-1",
          revision: 1,
          model: "model-tz-tie",
          evidenceKey: "key-a",
          source: "verify",
          result: "fail",
          summary: "Key A at 10:30Z.",
          observedAt: "2026-11-27T12:30:00+02:00",
        });
        yield* repo.recordOutcome({
          recordId: "rec-tz-1",
          revision: 1,
          model: "model-tz-tie",
          evidenceKey: "key-b",
          source: "verify",
          result: "pass",
          summary: "Key B at 10:30Z.",
          observedAt: "2026-11-27T05:30:00-05:00",
        });

        // Pre-existing raw SQL row with non-normalized offset also compares by instant on read.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-tz-1', 1, '', 'model-tz-raw', 'raw-fail',
            NULL, NULL, 'verify', 'fail', 'Raw offset fail at 10:30Z.', '2026-11-27T12:30:00+02:00'
          )
        `;
        yield* repo.recordOutcome({
          recordId: "rec-tz-1",
          revision: 1,
          model: "model-tz-raw",
          evidenceKey: "utc-pass",
          source: "verify",
          result: "pass",
          summary: "UTC pass at 11:00Z.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });

        const stats = yield* repo.getModelStats({ recordId: "rec-tz-1", revision: 1 });
        const distinctStat = stats.find((s) => s.model === "model-tz-distinct");
        assert.equal(distinctStat?.transferStatus, "confirmed");
        assert.equal(distinctStat?.lastObservedSummary, "Later pass at 11:00Z.");
        assert.equal(distinctStat?.lastObservedAt, "2026-11-27T11:00:00.000Z");

        const tieStat = stats.find((s) => s.model === "model-tz-tie");
        assert.equal(tieStat?.transferStatus, "confirmed");
        assert.equal(tieStat?.lastObservedSummary, "Key B at 10:30Z.");
        assert.equal(tieStat?.lastObservedAt, "2026-11-27T10:30:00.000Z");

        const rawStat = stats.find((s) => s.model === "model-tz-raw");
        assert.equal(rawStat?.transferStatus, "confirmed");
        assert.equal(rawStat?.lastObservedSummary, "UTC pass at 11:00Z.");
        assert.equal(rawStat?.lastObservedAt, "2026-11-27T11:00:00.000Z");
      }),
  );

  it.effect(
    "preserves sub-millisecond precision across same-key upserts, distinct keys, and stats",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-subms-1",
          lessonId: "lesson-subms-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-subms-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T11:00:00.0001Z",
        });

        // Same-key verify fail at .0001Z vs pass at .0009Z: pass wins in both arrival orders.
        yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-order-a",
          evidenceKey: "same-subms",
          source: "verify",
          result: "fail",
          summary: "Earlier sub-ms fail.",
          observedAt: "2026-11-27T11:00:00.0001Z",
        });
        const orderAFinal = yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-order-a",
          evidenceKey: "same-subms",
          source: "verify",
          result: "pass",
          summary: "Later sub-ms pass.",
          observedAt: "2026-11-27T11:00:00.0009Z",
        });
        assert.equal(orderAFinal.result, "pass");
        assert.equal(orderAFinal.observedAt, "2026-11-27T11:00:00.0009Z");

        yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-order-b",
          evidenceKey: "same-subms",
          source: "verify",
          result: "pass",
          summary: "Later sub-ms pass.",
          observedAt: "2026-11-27T11:00:00.0009Z",
        });
        const orderBFinal = yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-order-b",
          evidenceKey: "same-subms",
          source: "verify",
          result: "fail",
          summary: "Earlier sub-ms fail.",
          observedAt: "2026-11-27T11:00:00.0001Z",
        });
        assert.equal(orderBFinal.result, "pass");
        assert.equal(orderBFinal.observedAt, "2026-11-27T11:00:00.0009Z");

        // Whole millisecond (.000Z) vs sub-millisecond (.0001Z) in both arrival orders.
        yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-zero-a",
          evidenceKey: "same-zero",
          source: "verify",
          result: "fail",
          summary: "Fail at .000Z.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });
        const zeroAFinal = yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-zero-a",
          evidenceKey: "same-zero",
          source: "verify",
          result: "pass",
          summary: "Pass at .0001Z.",
          observedAt: "2026-11-27T11:00:00.0001Z",
        });
        assert.equal(zeroAFinal.result, "pass");
        assert.equal(zeroAFinal.observedAt, "2026-11-27T11:00:00.0001Z");

        yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-zero-b",
          evidenceKey: "same-zero",
          source: "verify",
          result: "pass",
          summary: "Pass at .0001Z.",
          observedAt: "2026-11-27T11:00:00.0001Z",
        });
        const zeroBFinal = yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-zero-b",
          evidenceKey: "same-zero",
          source: "verify",
          result: "fail",
          summary: "Fail at .000Z.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });
        assert.equal(zeroBFinal.result, "pass");
        assert.equal(zeroBFinal.observedAt, "2026-11-27T11:00:00.0001Z");

        // Distinct evidence keys whose lexical order opposes their sub-ms timestamps.
        yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-distinct",
          evidenceKey: "ev-z-earlier-fail",
          source: "verify",
          result: "fail",
          summary: "Earlier sub-ms fail on lexically higher key.",
          observedAt: "2026-11-27T11:00:00.0001Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-subms-1",
          revision: 1,
          model: "model-subms-distinct",
          evidenceKey: "ev-a-later-pass",
          source: "verify",
          result: "pass",
          summary: "Later sub-ms pass on lexically lower key.",
          observedAt: "2026-11-27T11:00:00.0009Z",
        });

        const stats = yield* repo.getModelStats({ recordId: "rec-subms-1", revision: 1 });
        for (const model of ["model-subms-order-a", "model-subms-order-b"]) {
          const stat = stats.find((s) => s.model === model);
          assert.equal(stat?.passes, 1);
          assert.equal(stat?.fails, 0);
          assert.equal(stat?.transferStatus, "confirmed");
          assert.equal(stat?.lastObservedAt, "2026-11-27T11:00:00.0009Z");
        }
        for (const model of ["model-subms-zero-a", "model-subms-zero-b"]) {
          const stat = stats.find((s) => s.model === model);
          assert.equal(stat?.transferStatus, "confirmed");
          assert.equal(stat?.lastObservedAt, "2026-11-27T11:00:00.0001Z");
        }

        const distinctStat = stats.find((s) => s.model === "model-subms-distinct");
        assert.equal(distinctStat?.passes, 1);
        assert.equal(distinctStat?.fails, 1);
        assert.equal(distinctStat?.transferStatus, "confirmed");
        assert.equal(
          distinctStat?.lastObservedSummary,
          "Later sub-ms pass on lexically lower key.",
        );
        assert.equal(distinctStat?.lastObservedAt, "2026-11-27T11:00:00.0009Z");

        const outcomes = yield* repo.listOutcomes({ recordId: "rec-subms-1", revision: 1 });
        const distinctKeys = outcomes
          .filter((row) => row.model === "model-subms-distinct")
          .map((row) => row.evidenceKey);
        assert.deepEqual(distinctKeys, ["ev-a-later-pass", "ev-z-earlier-fail"]);
      }),
  );

  it.effect(
    "orders pre-existing compact-offset and legacy timestamps consistently across upserts, listings, and stats",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-compact-older', 'lesson-compact-older', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-co', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-11-27T12:30:00+0200'),
            ('rec-compact-mid', 'lesson-compact-mid', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-cm', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-11-27T11:00:00.000Z'),
            ('rec-compact-newer', 'lesson-compact-newer', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-cn', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-11-27T11:00:00.0009Z')
        `;

        const listedRecords = yield* repo.listRecords({ scope: "global" });
        const compactOrder = listedRecords
          .filter((row) => row.recordId.startsWith("rec-compact-"))
          .map((row) => row.recordId);
        assert.deepEqual(compactOrder, [
          "rec-compact-newer",
          "rec-compact-mid",
          "rec-compact-older",
        ]);

        // Distinct keys: pre-existing compact offset 12:30:00+0200 (10:30Z) on lexically higher key
        // vs 11:00Z pass on lexically lower key.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-compact-mid', 1, '', 'model-compact-distinct', 'z-legacy-compact-fail',
            NULL, NULL, 'verify', 'fail', 'Older compact offset fail.', '2026-11-27T12:30:00+0200'
          )
        `;
        yield* repo.recordOutcome({
          recordId: "rec-compact-mid",
          revision: 1,
          model: "model-compact-distinct",
          evidenceKey: "a-utc-pass",
          source: "verify",
          result: "pass",
          summary: "Newer UTC pass.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });

        // Same key: pre-existing compact offset 12:30:00+0200 (10:30Z) replaced by later 11:00Z pass.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-compact-mid', 1, '', 'model-compact-same-replace', 'same-compact-key',
            NULL, NULL, 'verify', 'fail', 'Older compact fail.', '2026-11-27T12:30:00+0200'
          )
        `;
        const replaced = yield* repo.recordOutcome({
          recordId: "rec-compact-mid",
          revision: 1,
          model: "model-compact-same-replace",
          evidenceKey: "same-compact-key",
          source: "verify",
          result: "pass",
          summary: "Newer UTC pass.",
          observedAt: "2026-11-27T11:00:00Z",
        });
        assert.equal(replaced.result, "pass");
        assert.equal(replaced.observedAt, "2026-11-27T11:00:00.000Z");

        // Same key reverse: pre-existing compact offset 13:30:00+0200 (11:30Z) survives older 11:00Z fail.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-compact-mid', 1, '', 'model-compact-same-keep', 'same-compact-key',
            NULL, NULL, 'verify', 'pass', 'Newer compact pass.', '2026-11-27T13:30:00+0200'
          )
        `;
        const kept = yield* repo.recordOutcome({
          recordId: "rec-compact-mid",
          revision: 1,
          model: "model-compact-same-keep",
          evidenceKey: "same-compact-key",
          source: "verify",
          result: "fail",
          summary: "Older UTC fail.",
          observedAt: "2026-11-27T11:00:00Z",
        });
        assert.equal(kept.result, "pass");
        assert.equal(kept.summary, "Newer compact pass.");

        // Mixed legacy spellings (compact positive/negative offsets with sub-ms, lowercase t/z).
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-compact-mid', 1, '', 'model-legacy-mix', 'k3-earliest',
             NULL, NULL, 'verify', 'fail', '10:30:00.0001Z via -0500.', '2026-11-27T05:30:00.0001-0500'),
            ('rec-compact-mid', 1, '', 'model-legacy-mix', 'k2-middle',
             NULL, NULL, 'verify', 'note', '10:30:00.0005Z via lowercase t/z.', '2026-11-27t10:30:00.0005z'),
            ('rec-compact-mid', 1, '', 'model-legacy-mix', 'k1-latest',
             NULL, NULL, 'verify', 'pass', '10:30:00.0009Z via +0200.', '2026-11-27T12:30:00.000900+0200')
        `;

        const stats = yield* repo.getModelStats({ recordId: "rec-compact-mid", revision: 1 });

        const distinctStat = stats.find((s) => s.model === "model-compact-distinct");
        assert.equal(distinctStat?.passes, 1);
        assert.equal(distinctStat?.fails, 1);
        assert.equal(distinctStat?.transferStatus, "confirmed");
        assert.equal(distinctStat?.lastObservedSummary, "Newer UTC pass.");
        assert.equal(distinctStat?.lastObservedAt, "2026-11-27T11:00:00.000Z");

        const keepStat = stats.find((s) => s.model === "model-compact-same-keep");
        assert.equal(keepStat?.transferStatus, "confirmed");
        assert.equal(keepStat?.lastObservedSummary, "Newer compact pass.");
        assert.equal(keepStat?.lastObservedAt, "2026-11-27T11:30:00.000Z");

        const mixStat = stats.find((s) => s.model === "model-legacy-mix");
        assert.equal(mixStat?.transferStatus, "confirmed");
        assert.equal(mixStat?.lastObservedSummary, "10:30:00.0009Z via +0200.");
        assert.equal(mixStat?.lastObservedAt, "2026-11-27T10:30:00.0009Z");

        const outcomes = yield* repo.listOutcomes({ recordId: "rec-compact-mid", revision: 1 });
        assert.deepEqual(
          outcomes
            .filter((row) => row.model === "model-compact-distinct")
            .map((row) => row.evidenceKey),
          ["a-utc-pass", "z-legacy-compact-fail"],
        );
        assert.deepEqual(
          outcomes.filter((row) => row.model === "model-legacy-mix").map((row) => row.evidenceKey),
          ["k1-latest", "k2-middle", "k3-earliest"],
        );
      }),
  );

  it.effect(
    "attributes mixed revisions unambiguously in getModelStatsForRecords and exposes empty revisions explicitly",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-mix-1",
          lessonId: "lesson-mix-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-mix-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T20:00:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-mix-1",
          revision: 1,
          model: "gpt-5",
          evidenceKey: "mix-rev-1-fail",
          source: "verify",
          result: "fail",
          summary: "Rev 1 failed.",
          observedAt: "2026-11-27T20:01:00.000Z",
        });

        yield* repo.updateRecordCas({
          recordId: "rec-mix-1",
          expectedRevision: 1,
          status: "revised",
          contentHash: "hash-mix-2",
          updatedAt: "2026-11-27T20:02:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-mix-1",
          revision: 2,
          model: "gpt-5",
          evidenceKey: "mix-rev-2-pass",
          source: "verify",
          result: "pass",
          summary: "Rev 2 adapted and passed.",
          observedAt: "2026-11-27T20:03:00.000Z",
        });

        yield* repo.updateRecordCas({
          recordId: "rec-mix-1",
          expectedRevision: 2,
          status: "revised",
          contentHash: "hash-mix-3",
          updatedAt: "2026-11-27T20:04:00.000Z",
        });

        const batched = yield* repo.getModelStatsForRecords([
          { recordId: "rec-mix-1", revision: 1 },
          { recordId: "rec-mix-1", revision: 2 },
          { recordId: "rec-mix-1", revision: 3 },
        ]);

        const byRev = batched.get("rec-mix-1");
        assert.isDefined(byRev);
        assert.equal(byRev?.size, 3);
        assert.equal(byRev?.get(1)?.length, 1);
        assert.equal(byRev?.get(1)?.[0]?.transferStatus, "regressed");
        assert.equal(byRev?.get(1)?.[0]?.fails, 1);
        assert.equal(byRev?.get(2)?.length, 1);
        assert.equal(byRev?.get(2)?.[0]?.transferStatus, "adapted");
        assert.equal(byRev?.get(2)?.[0]?.passes, 1);
        assert.deepEqual(byRev?.get(3), []);
        assert.equal(byRev?.get(4), undefined);
      }),
  );

  it.effect("traverses lineage past 64 supersessions and terminates safely on cyclic lineage", () =>
    Effect.gen(function* () {
      const repo = yield* SimMemoryRepository.SimMemoryRepository;
      const sql = yield* SqlClient.SqlClient;

      // Build a 70-hop supersession chain: rec-deep-0 <- rec-deep-1 <- ... <- rec-deep-70.
      yield* repo.insertRecord({
        recordId: "rec-deep-0",
        lessonId: "lesson-deep-0",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        contentHash: "hash-deep-0",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T21:00:00.000Z",
      });
      yield* repo.recordOutcome({
        recordId: "rec-deep-0",
        revision: 1,
        model: "model-deep",
        evidenceKey: "deep-origin-fail",
        source: "verify",
        result: "fail",
        summary: "Origin record failed.",
        observedAt: "2026-11-27T21:00:01.000Z",
      });

      for (let hop = 1; hop <= 70; hop += 1) {
        const prevId = `rec-deep-${hop - 1}`;
        const nextId = `rec-deep-${hop}`;
        const sup = yield* repo.supersedeRecordCas({
          supersededId: prevId,
          expectedRevision: 1,
          replacement: {
            recordId: nextId,
            lessonId: `lesson-deep-${hop}`,
            originProjectId: null,
            projectId: null,
            scope: "global",
            status: "active",
            contentHash: `hash-deep-${hop}`,
            payloadJson: GLOBAL_PAYLOAD,
            updatedAt: `2026-11-27T21:01:${String(hop % 60).padStart(2, "0")}.000Z`,
          },
          updatedAt: `2026-11-27T21:01:${String(hop % 60).padStart(2, "0")}.000Z`,
        });
        assert.equal(sup.status, "superseded");
      }

      yield* repo.recordOutcome({
        recordId: "rec-deep-70",
        revision: 1,
        model: "model-deep",
        evidenceKey: "deep-tip-pass",
        source: "verify",
        result: "pass",
        summary: "Passed 70 supersessions later.",
        observedAt: "2026-11-27T21:05:00.000Z",
      });

      const deepStats = yield* repo.getModelStats({ recordId: "rec-deep-70", revision: 1 });
      assert.equal(deepStats.length, 1);
      assert.equal(deepStats[0]?.transferStatus, "adapted");

      // Corrupt cyclic lineage: 2-node cycle A <-> B and lollipop C -> B <-> A.
      yield* repo.insertRecord({
        recordId: "rec-cyc-a",
        lessonId: "lesson-cyc-a",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "superseded",
        contentHash: "hash-cyc-a",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T21:10:00.000Z",
      });
      yield* repo.insertRecord({
        recordId: "rec-cyc-b",
        lessonId: "lesson-cyc-b",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "superseded",
        supersedesId: "rec-cyc-a",
        contentHash: "hash-cyc-b",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T21:10:01.000Z",
      });
      yield* sql`
          UPDATE sim_memory_records
          SET supersedes_id = 'rec-cyc-b'
          WHERE record_id = 'rec-cyc-a'
        `;
      yield* repo.insertRecord({
        recordId: "rec-cyc-c",
        lessonId: "lesson-cyc-c",
        originProjectId: null,
        projectId: null,
        scope: "global",
        status: "active",
        supersedesId: "rec-cyc-b",
        contentHash: "hash-cyc-c",
        payloadJson: GLOBAL_PAYLOAD,
        updatedAt: "2026-11-27T21:10:02.000Z",
      });

      // Pass on rec-cyc-a with no fail on rec-cyc-b must stay confirmed (not self-ancestor).
      yield* repo.recordOutcome({
        recordId: "rec-cyc-a",
        revision: 1,
        model: "model-cyc-self",
        evidenceKey: "cyc-self-fail",
        source: "verify",
        result: "fail",
        summary: "Initial fail on A rev 1.",
        observedAt: "2026-11-27T21:11:00.000Z",
      });
      yield* repo.recordOutcome({
        recordId: "rec-cyc-a",
        revision: 1,
        model: "model-cyc-self",
        evidenceKey: "cyc-self-pass",
        source: "verify",
        result: "pass",
        summary: "Later pass on A rev 1.",
        observedAt: "2026-11-27T21:11:10.000Z",
      });

      // Lollipop C -> B <-> A: fail on A makes C adapted without hanging.
      yield* repo.recordOutcome({
        recordId: "rec-cyc-a",
        revision: 1,
        model: "model-cyc-lollipop",
        evidenceKey: "cyc-a-fail",
        source: "verify",
        result: "fail",
        summary: "Fail on cycle node A.",
        observedAt: "2026-11-27T21:12:00.000Z",
      });
      yield* repo.recordOutcome({
        recordId: "rec-cyc-c",
        revision: 1,
        model: "model-cyc-lollipop",
        evidenceKey: "cyc-c-pass",
        source: "verify",
        result: "pass",
        summary: "Pass on lollipop tip C.",
        observedAt: "2026-11-27T21:12:10.000Z",
      });

      const cycStats = yield* repo.getModelStatsForRecords([
        { recordId: "rec-cyc-a", revision: 1 },
        { recordId: "rec-cyc-c", revision: 1 },
      ]);
      assert.equal(
        cycStats
          .get("rec-cyc-a")
          ?.get(1)
          ?.find((s) => s.model === "model-cyc-self")?.transferStatus,
        "confirmed",
      );
      assert.equal(
        cycStats
          .get("rec-cyc-c")
          ?.get(1)
          ?.find((s) => s.model === "model-cyc-lollipop")?.transferStatus,
        "adapted",
      );
    }),
  );

  it.effect(
    "normalizes and validates model and providerInstanceId identities across injections, outcomes, and stats",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-model-norm",
          lessonId: "lesson-model-norm",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-model-norm",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T22:00:00.000Z",
        });

        // Padded replay across ASCII and Unicode whitespace deduplicates injections.
        const firstInj = yield* repo.recordInjections({
          threadId: threadId("th-norm"),
          runId: runId("run-norm-1"),
          providerInstanceId: providerInstanceId("prov-a"),
          model: "gpt-5",
          injectedAt: "2026-11-27T22:00:01.000Z",
          records: [{ recordId: "rec-model-norm", revision: 1 }],
        });
        assert.deepEqual(firstInj.insertedRecordIds, ["rec-model-norm"]);

        for (const paddedModel of [" gpt-5 ", "\tgpt-5\n", "\u00A0\u2003gpt-5\u3000\uFEFF"]) {
          const replayInj = yield* repo.recordInjections({
            threadId: threadId("th-norm"),
            runId: runId("run-norm-1"),
            providerInstanceId: " prov-a " as ProviderInstanceId,
            model: paddedModel,
            injectedAt: "2026-11-27T22:00:02.000Z",
            records: [{ recordId: "rec-model-norm", revision: 1 }],
          });
          assert.deepEqual(replayInj.insertedRecordIds, []);
        }

        // First write with padded model normalizes before storing and deduplicates canonical replay.
        const paddedFirst = yield* repo.recordInjections({
          threadId: threadId("th-norm"),
          runId: runId("run-norm-absent"),
          model: "\u00A0gpt-5\u2003",
          injectedAt: "2026-11-27T22:00:03.000Z",
          records: [{ recordId: "rec-model-norm", revision: 1 }],
        });
        assert.deepEqual(paddedFirst.insertedRecordIds, ["rec-model-norm"]);
        const canonicalReplay = yield* repo.recordInjections({
          threadId: threadId("th-norm"),
          runId: runId("run-norm-absent"),
          model: "gpt-5",
          injectedAt: "2026-11-27T22:00:04.000Z",
          records: [{ recordId: "rec-model-norm", revision: 1 }],
        });
        assert.deepEqual(canonicalReplay.insertedRecordIds, []);

        // Distinct provider instance with padded model stays distinct from prov-a and undefined.
        const provBInj = yield* repo.recordInjections({
          threadId: threadId("th-norm"),
          runId: runId("run-norm-b"),
          providerInstanceId: providerInstanceId("prov-b"),
          model: "  gpt-5  ",
          injectedAt: "2026-11-27T22:00:05.000Z",
          records: [{ recordId: "rec-model-norm", revision: 1 }],
        });
        assert.deepEqual(provBInj.insertedRecordIds, ["rec-model-norm"]);

        // Lookups normalize ASCII and Unicode whitespace on model and providerInstanceId.
        const lookedUp = yield* repo.listInjectionsForRun({
          threadId: threadId("th-norm"),
          runId: runId("run-norm-1"),
          providerInstanceId: " prov-a " as ProviderInstanceId,
          model: "\u00A0gpt-5\u3000",
        });
        assert.equal(lookedUp.length, 1);
        assert.equal(lookedUp[0]?.model, "gpt-5");
        assert.equal(lookedUp[0]?.providerInstanceId, providerInstanceId("prov-a"));

        // Padded outcomes merge on the same normalized identity key.
        const outFirst = yield* repo.recordOutcome({
          recordId: "rec-model-norm",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-a"),
          model: " gpt-5 ",
          evidenceKey: "ev-norm-1",
          source: "verify",
          result: "fail",
          summary: "Earlier padded fail.",
          observedAt: "2026-11-27T22:01:00.000Z",
        });
        assert.equal(outFirst.model, "gpt-5");

        const outMerged = yield* repo.recordOutcome({
          recordId: "rec-model-norm",
          revision: 1,
          providerInstanceId: " prov-a " as ProviderInstanceId,
          model: "\u00A0gpt-5\u2003",
          evidenceKey: "ev-norm-1",
          source: "verify",
          result: "pass",
          summary: "Later Unicode-padded pass.",
          observedAt: "2026-11-27T22:02:00.000Z",
        });
        assert.equal(outMerged.model, "gpt-5");
        assert.equal(outMerged.result, "pass");

        // recordRunOutcomes matches normalized injection keys even when called with padded model.
        const runOutcomes = yield* repo.recordRunOutcomes({
          threadId: threadId("th-norm"),
          runId: runId("run-norm-absent"),
          model: "  gpt-5\uFEFF",
          evidenceKey: "ev-run-norm",
          source: "verify",
          result: "pass",
          summary: "Run outcome with padded model.",
          observedAt: "2026-11-27T22:03:00.000Z",
        });
        assert.equal(runOutcomes.length, 1);
        assert.equal(runOutcomes[0]?.model, "gpt-5");

        // Exact contract max length (200 after trimming) succeeds and normalizes.
        const maxLenModel = "m".repeat(200);
        const maxLenOut = yield* repo.recordOutcome({
          recordId: "rec-model-norm",
          revision: 1,
          model: `  ${maxLenModel}\u00A0`,
          evidenceKey: "ev-max-len",
          source: "verify",
          result: "pass",
          summary: "Exact max-length model.",
          observedAt: "2026-11-27T22:03:30.000Z",
        });
        assert.equal(maxLenOut.model, maxLenModel);

        // Blank, whitespace-only, Unicode-whitespace-only, and overlong models reject before persistence.
        for (const badModel of ["", "   ", "\t\n\r", "\u00A0\u2003\u3000\uFEFF", "m".repeat(201)]) {
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                repo.recordInjections({
                  threadId: threadId("th-norm"),
                  runId: runId("run-norm-bad"),
                  model: badModel,
                  injectedAt: "2026-11-27T22:04:00.000Z",
                  records: [{ recordId: "rec-model-norm", revision: 1 }],
                }),
              ),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                repo.recordInjections({
                  threadId: threadId("th-norm"),
                  runId: runId("run-norm-bad"),
                  model: badModel,
                  injectedAt: "2026-11-27T22:04:00.000Z",
                  records: [],
                }),
              ),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                repo.listInjectionsForRun({
                  threadId: threadId("th-norm"),
                  runId: runId("run-norm-bad"),
                  model: badModel,
                }),
              ),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                repo.recordOutcome({
                  recordId: "rec-model-norm",
                  revision: 1,
                  model: badModel,
                  evidenceKey: "ev-bad-model",
                  source: "verify",
                  result: "pass",
                  summary: "Must not persist.",
                  observedAt: "2026-11-27T22:04:00.000Z",
                }),
              ),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                repo.recordRunOutcomes({
                  threadId: threadId("th-norm"),
                  runId: runId("run-norm-1"),
                  model: badModel,
                  evidenceKey: "ev-bad-run-model",
                  source: "verify",
                  result: "pass",
                  summary: "Must not persist.",
                  observedAt: "2026-11-27T22:04:00.000Z",
                }),
              ),
            ),
          );
        }

        // Invalid providerInstanceId also rejects before persistence.
        for (const badProv of [
          "" as ProviderInstanceId,
          "   " as ProviderInstanceId,
          "bad slug!" as ProviderInstanceId,
        ]) {
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                repo.recordInjections({
                  threadId: threadId("th-norm"),
                  runId: runId("run-norm-bad-prov"),
                  providerInstanceId: badProv,
                  model: "gpt-5",
                  injectedAt: "2026-11-27T22:04:10.000Z",
                  records: [{ recordId: "rec-model-norm", revision: 1 }],
                }),
              ),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                repo.recordOutcome({
                  recordId: "rec-model-norm",
                  revision: 1,
                  providerInstanceId: badProv,
                  model: "gpt-5",
                  evidenceKey: "ev-bad-prov",
                  source: "verify",
                  result: "pass",
                  summary: "Must not persist.",
                  observedAt: "2026-11-27T22:04:10.000Z",
                }),
              ),
            ),
          );
        }

        // Stats succeed cleanly with zero duplicate entries and exact provider-instance grouping.
        const stats = yield* repo.getModelStats({ recordId: "rec-model-norm", revision: 1 });
        for (const stat of stats) {
          decodeSimModelStat(stat);
        }
        const gpt5Stats = stats.filter((s) => s.model === "gpt-5");
        assert.equal(gpt5Stats.length, 3);
        const provAStat = gpt5Stats.find(
          (s) => s.providerInstanceId === providerInstanceId("prov-a"),
        );
        const provBStat = gpt5Stats.find(
          (s) => s.providerInstanceId === providerInstanceId("prov-b"),
        );
        const absentStat = gpt5Stats.find((s) => s.providerInstanceId === undefined);
        assert.equal(provAStat?.injections, 1);
        assert.equal(provAStat?.passes, 1);
        assert.equal(provAStat?.fails, 0);
        assert.equal(provAStat?.transferStatus, "confirmed");
        assert.equal(provBStat?.injections, 1);
        assert.equal(provBStat?.transferStatus, "untested");
        assert.equal(absentStat?.injections, 1);
        assert.equal(absentStat?.passes, 1);
        assert.equal(absentStat?.transferStatus, "confirmed");
        assert.isDefined(stats.find((s) => s.model === maxLenModel));
      }),
  );

  it.effect(
    "enforces one calendar-valid instant rule and deterministic malformed-row handling across reads, merges, and stats",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        // Records listing: malformed and calendar-invalid timestamps must sort after valid instants.
        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-cal-valid-feb', 'lesson-cal-1', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-cal-1', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-02-28T10:00:00.000Z'),
            ('rec-cal-space-off', 'lesson-cal-2', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-cal-2', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-02-28 12:30:00 +02:00'),
            ('rec-cal-feb30', 'lesson-cal-3', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-cal-3', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-02-30T11:00:00Z'),
            ('rec-cal-garbage', 'lesson-cal-4', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-cal-4', ${GLOBAL_PAYLOAD}, NULL, NULL, 'not-a-date'),
            ('rec-cal-bare', 'lesson-cal-5', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-cal-5', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-11-27 12:30:00')
        `;

        const listed = yield* repo.listRecords({ scope: "global" });
        const calRecordOrder = listed
          .filter((row) => row.recordId.startsWith("rec-cal-"))
          .map((row) => row.recordId);
        // 12:30 +02:00 = 10:30Z > 10:00Z; all malformed rows sort after valid rows by record_id ASC.
        assert.deepEqual(calRecordOrder, [
          "rec-cal-space-off",
          "rec-cal-valid-feb",
          "rec-cal-bare",
          "rec-cal-feb30",
          "rec-cal-garbage",
        ]);

        // 1. Legacy space-before-offset fail at 12:30:00 +02:00 (10:30Z) replaced by same-key 11:00Z pass.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-cal-valid-feb', 1, '', 'model-space-replace', 'same-space-1',
             NULL, NULL, 'verify', 'fail', 'Space-offset fail at 10:30Z.', '2026-11-27 12:30:00 +02:00'),
            ('rec-cal-valid-feb', 1, '', 'model-space-replace-t', 'same-space-2',
             NULL, NULL, 'verify', 'fail', 'T + space-offset fail at 10:30Z.', '2026-11-27T12:30:00 +02:00'),
            ('rec-cal-valid-feb', 1, '', 'model-space-keep', 'same-space-keep',
             NULL, NULL, 'verify', 'pass', 'Newer space-offset pass at 11:30Z.', '2026-11-27 13:30:00 +02:00')
        `;
        const replacedSpace = yield* repo.recordOutcome({
          recordId: "rec-cal-valid-feb",
          revision: 1,
          model: "model-space-replace",
          evidenceKey: "same-space-1",
          source: "verify",
          result: "pass",
          summary: "Later UTC pass at 11:00Z.",
          observedAt: "2026-11-27T11:00:00Z",
        });
        assert.equal(replacedSpace.result, "pass");
        assert.equal(replacedSpace.observedAt, "2026-11-27T11:00:00.000Z");

        const replacedSpaceT = yield* repo.recordOutcome({
          recordId: "rec-cal-valid-feb",
          revision: 1,
          model: "model-space-replace-t",
          evidenceKey: "same-space-2",
          source: "verify",
          result: "pass",
          summary: "Later UTC pass at 11:00Z.",
          observedAt: "2026-11-27T11:00:00Z",
        });
        assert.equal(replacedSpaceT.result, "pass");
        assert.equal(replacedSpaceT.observedAt, "2026-11-27T11:00:00.000Z");

        const keptSpace = yield* repo.recordOutcome({
          recordId: "rec-cal-valid-feb",
          revision: 1,
          model: "model-space-keep",
          evidenceKey: "same-space-keep",
          source: "verify",
          result: "fail",
          summary: "Older UTC fail at 11:00Z.",
          observedAt: "2026-11-27T11:00:00Z",
        });
        assert.equal(keptSpace.result, "pass");
        assert.equal(keptSpace.summary, "Newer space-offset pass at 11:30Z.");

        // 2. Same-key repair: malformed, calendar-invalid, and timezone-less rows are repaired by valid writes.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-cal-valid-feb', 1, '', 'model-repair-garbage', 'repair-key',
             NULL, NULL, 'manual', 'fail', 'Corrupt manual fail.', 'not-a-date'),
            ('rec-cal-valid-feb', 1, '', 'model-repair-feb30', 'repair-key',
             NULL, NULL, 'verify', 'fail', 'Feb 30 fail.', '2026-02-30T11:00:00Z'),
            ('rec-cal-valid-feb', 1, '', 'model-repair-bare', 'repair-key',
             NULL, NULL, 'verify', 'fail', 'Bare timestamp fail.', '2026-11-27 12:30:00')
        `;
        for (const repairModel of [
          "model-repair-garbage",
          "model-repair-feb30",
          "model-repair-bare",
        ]) {
          const repaired = yield* repo.recordOutcome({
            recordId: "rec-cal-valid-feb",
            revision: 1,
            model: repairModel,
            evidenceKey: "repair-key",
            source: "verify",
            result: "pass",
            summary: "Repaired valid pass.",
            observedAt: "2026-02-28T10:00:00Z",
          });
          assert.equal(repaired.result, "pass");
          assert.equal(repaired.observedAt, "2026-02-28T10:00:00.000Z");
        }

        // 3. Distinct-key ordering: malformed & calendar-invalid rows cannot outrank valid observations.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-cal-valid-feb', 1, '', 'model-distinct-mix', 'z-garbage-fail',
             NULL, NULL, 'verify', 'fail', 'Garbage fail.', 'not-a-date'),
            ('rec-cal-valid-feb', 1, '', 'model-distinct-mix', 'y-feb30-fail',
             NULL, NULL, 'verify', 'fail', 'Feb 30 fail.', '2026-02-30T11:00:00Z'),
            ('rec-cal-valid-feb', 1, '', 'model-distinct-mix', 'x-nonleap-fail',
             NULL, NULL, 'verify', 'fail', 'Non-leap Feb 29 fail.', '2025-02-29T11:00:00Z'),
            ('rec-cal-valid-feb', 1, '', 'model-distinct-mix', 'w-space-offset-fail',
             NULL, NULL, 'verify', 'fail', 'Earlier space-offset fail at 09:30Z.', '2026-02-28 11:30:00 +02:00'),
            ('rec-cal-valid-feb', 1, '', 'model-distinct-mix', 'a-valid-pass',
             NULL, NULL, 'verify', 'pass', 'Valid pass at 10:00Z.', '2026-02-28 10:00:00 Z')
        `;

        // 4. Malformed-only model: never surfaces invalid text as lastObservedAt and decodes cleanly.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-cal-valid-feb', 1, '', 'model-malformed-only', 'k-bad-a',
             NULL, NULL, 'verify', 'pass', 'Malformed pass A.', 'not-a-date'),
            ('rec-cal-valid-feb', 1, '', 'model-malformed-only', 'k-bad-b',
             NULL, NULL, 'verify', 'fail', 'Malformed fail B.', '2026-02-30T11:00:00Z')
        `;

        const stats = yield* repo.getModelStats({ recordId: "rec-cal-valid-feb", revision: 1 });
        for (const stat of stats) {
          decodeSimModelStat(stat);
        }

        const spaceKeepStat = stats.find((s) => s.model === "model-space-keep");
        assert.equal(spaceKeepStat?.transferStatus, "confirmed");
        assert.equal(spaceKeepStat?.lastObservedAt, "2026-11-27T11:30:00.000Z");

        const distinctMixStat = stats.find((s) => s.model === "model-distinct-mix");
        assert.equal(distinctMixStat?.passes, 1);
        assert.equal(distinctMixStat?.fails, 4);
        assert.equal(distinctMixStat?.transferStatus, "confirmed");
        assert.equal(distinctMixStat?.lastObservedSummary, "Valid pass at 10:00Z.");
        assert.equal(distinctMixStat?.lastObservedAt, "2026-02-28T10:00:00.000Z");

        const malformedOnlyStat = stats.find((s) => s.model === "model-malformed-only");
        assert.isDefined(malformedOnlyStat);
        assert.equal(malformedOnlyStat?.passes, 1);
        assert.equal(malformedOnlyStat?.fails, 1);
        assert.equal(malformedOnlyStat?.transferStatus, "regressed");
        assert.equal(malformedOnlyStat?.lastObservedSummary, "Malformed fail B.");
        assert.equal(malformedOnlyStat?.lastObservedAt, undefined);
        assert.isFalse("lastObservedAt" in (malformedOnlyStat ?? {}));

        const outcomes = yield* repo.listOutcomes({ recordId: "rec-cal-valid-feb", revision: 1 });
        assert.deepEqual(
          outcomes
            .filter((row) => row.model === "model-distinct-mix")
            .map((row) => row.evidenceKey),
          [
            "a-valid-pass",
            "w-space-offset-fail",
            "z-garbage-fail",
            "y-feb30-fail",
            "x-nonleap-fail",
          ],
        );
      }),
  );

  it.effect(
    "reconciles legacy dirty, colliding, and invalid SQLite identities across lookups, replay, outcomes, and stats",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-dirty-1",
          lessonId: "lesson-dirty-1",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-dirty-1",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T08:00:00.000Z",
        });

        // 1. Seed dirty Unicode-padded exposure directly in SQLite.
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES (
            'th-dirty', 'run-dirty-1', 'p', ${"\u2003m "}, 'rec-dirty-1', 1, '2026-11-27T10:00:00.000Z'
          )
        `;

        // Canonical lookup must find the dirty exposure and return canonical identity + revision 1.
        const lookedUp = yield* repo.listInjectionsForRun({
          threadId: threadId("th-dirty"),
          runId: runId("run-dirty-1"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
        });
        assert.deepEqual(lookedUp, [
          {
            threadId: threadId("th-dirty"),
            runId: runId("run-dirty-1"),
            providerInstanceId: providerInstanceId("p"),
            model: "m",
            recordId: "rec-dirty-1",
            revision: 1,
            injectedAt: "2026-11-27T10:00:00.000Z",
          },
        ]);

        // Canonical replay on the same run must not insert a duplicate and must preserve revision 1.
        const replay = yield* repo.recordInjections({
          threadId: threadId("th-dirty"),
          runId: runId("run-dirty-1"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
          injectedAt: "2026-11-27T10:05:00.000Z",
          records: [{ recordId: "rec-dirty-1", revision: 2 }],
        });
        assert.deepEqual(replay.insertedRecordIds, []);

        const afterReplayRaw = yield* sql<{
          readonly providerInstanceId: string;
          readonly model: string;
          readonly revision: number;
          readonly injectedAt: string;
        }>`
          SELECT
            provider_instance_id AS "providerInstanceId",
            model AS "model",
            revision AS "revision",
            injected_at AS "injectedAt"
          FROM sim_memory_injections
          WHERE thread_id = 'th-dirty' AND run_id = 'run-dirty-1'
        `;
        assert.deepEqual(afterReplayRaw, [
          {
            providerInstanceId: "p",
            model: "m",
            revision: 1,
            injectedAt: "2026-11-27T10:00:00.000Z",
          },
        ]);

        // 2. Seed pre-existing colliding exposures across dirty/canonical keys with different revisions.
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-dirty', 'run-collide', ' p ', ${"\u2003m "}, 'rec-dirty-1', 1, '2026-11-27T09:00:00.000Z'),
            ('th-dirty', 'run-collide', 'p', 'm', 'rec-dirty-1', 2, '2026-11-27T10:00:00.000Z')
        `;

        const collidedRun = yield* repo.listInjectionsForRun({
          threadId: threadId("th-dirty"),
          runId: runId("run-collide"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
        });
        assert.equal(collidedRun.length, 1);
        assert.equal(collidedRun[0]?.revision, 2);
        assert.equal(collidedRun[0]?.providerInstanceId, providerInstanceId("p"));
        assert.equal(collidedRun[0]?.model, "m");
        assert.equal(collidedRun[0]?.injectedAt, "2026-11-27T10:00:00.000Z");

        // Stats must attribute the collided exposure only to the highest stored revision (rev 2).
        const rev1BeforeOutcomes = yield* repo.getModelStats({
          recordId: "rec-dirty-1",
          revision: 1,
        });
        const rev2BeforeOutcomes = yield* repo.getModelStats({
          recordId: "rec-dirty-1",
          revision: 2,
        });
        assert.equal(rev1BeforeOutcomes.length, 1);
        assert.equal(rev1BeforeOutcomes[0]?.injections, 1);
        assert.equal(rev2BeforeOutcomes.length, 1);
        assert.equal(rev2BeforeOutcomes[0]?.injections, 1);

        // recordRunOutcomes must attach to highest stored revision 2 and reconcile colliding rows.
        const runOutcomes = yield* repo.recordRunOutcomes({
          threadId: threadId("th-dirty"),
          runId: runId("run-collide"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
          evidenceKey: "ev-run-collide",
          source: "verify",
          result: "pass",
          summary: "Run collide pass.",
          observedAt: "2026-11-27T10:10:00.000Z",
        });
        assert.equal(runOutcomes.length, 1);
        assert.equal(runOutcomes[0]?.revision, 2);

        const repairedCollideRows = yield* sql<{ readonly revision: number }>`
          SELECT revision AS "revision"
          FROM sim_memory_injections
          WHERE thread_id = 'th-dirty' AND run_id = 'run-collide'
        `;
        assert.deepEqual(repairedCollideRows, [{ revision: 2 }]);

        // 3. Seed colliding dirty/canonical outcomes on the same evidence_key (manual fail must beat verify pass).
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-dirty-1', 1, ' p ', ${"\u2003m "}, 'ev-collide',
             NULL, NULL, 'manual', 'fail', 'Manual dirty fail wins.', '2026-11-27T10:00:00.000Z'),
            ('rec-dirty-1', 1, 'p', 'm', 'ev-collide',
             NULL, NULL, 'verify', 'pass', 'Verify canonical pass loses.', '2026-11-27T10:05:00.000Z')
        `;

        // 4. Seed earlier-fail lineage with dirty key (m2 -> adapted) and overridden dirty fail (m3 -> confirmed).
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-dirty-1', 1, ' p ', ${"\u2003m2 "}, 'ev-m2-r1',
             NULL, NULL, 'verify', 'fail', 'Dirty rev1 fail.', '2026-11-27T08:00:00.000Z'),
            ('rec-dirty-1', 2, 'p', 'm2', 'ev-m2-r2',
             NULL, NULL, 'verify', 'pass', 'Canonical rev2 pass.', '2026-11-27T09:00:00.000Z'),
            ('rec-dirty-1', 1, ' p ', ${"\u2003m3 "}, 'ev-m3-r1',
             NULL, NULL, 'verify', 'fail', 'Losing dirty rev1 fail.', '2026-11-27T08:00:00.000Z'),
            ('rec-dirty-1', 1, 'p', 'm3', 'ev-m3-r1',
             NULL, NULL, 'manual', 'pass', 'Winning canonical rev1 pass.', '2026-11-27T08:01:00.000Z'),
            ('rec-dirty-1', 2, 'p', 'm3', 'ev-m3-r2',
             NULL, NULL, 'verify', 'pass', 'Canonical rev2 pass.', '2026-11-27T09:00:00.000Z')
        `;

        // 5. Seed invalid stored identities directly in SQLite (blank, whitespace, overlong, bad provider).
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-invalid', 'run-inv-1', 'p', '', 'rec-dirty-1', 1, '2026-11-27T10:00:00.000Z'),
            ('th-invalid', 'run-inv-2', 'p', ${"   \u2003 "}, 'rec-dirty-1', 1, '2026-11-27T10:00:00.000Z'),
            ('th-invalid', 'run-inv-3', 'bad provider!', 'm', 'rec-dirty-1', 1, '2026-11-27T10:00:00.000Z'),
            ('th-invalid', 'run-inv-4', '   ', 'm', 'rec-dirty-1', 99, '2026-11-27T10:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-dirty-1', 1, 'p', '', 'ev-inv-blank',
             NULL, NULL, 'verify', 'fail', 'Blank model row.', '2026-11-27T12:00:00.000Z'),
            ('rec-dirty-1', 1, 'p', ${"x".repeat(201)}, 'ev-inv-long',
             NULL, NULL, 'verify', 'fail', 'Overlong model row.', '2026-11-27T12:00:00.000Z'),
            ('rec-dirty-1', 1, 'bad provider!', 'm', 'ev-inv-prov',
             NULL, NULL, 'verify', 'fail', 'Invalid provider row.', '2026-11-27T12:00:00.000Z')
        `;

        // Stats must succeed without failing on invalid rows and without duplicating ("p", "m").
        const statsRev1 = yield* repo.getModelStats({ recordId: "rec-dirty-1", revision: 1 });
        for (const stat of statsRev1) {
          decodeSimModelStat(stat);
        }
        assert.deepEqual(
          statsRev1.map((stat) => `${stat.providerInstanceId ?? ""}:${stat.model}`),
          ["p:m", "p:m2", "p:m3"],
        );
        const mStat = statsRev1.find((stat) => stat.model === "m");
        assert.equal(mStat?.injections, 1);
        assert.equal(mStat?.passes, 0);
        assert.equal(mStat?.fails, 1);
        assert.equal(mStat?.transferStatus, "regressed");
        assert.equal(mStat?.lastObservedSummary, "Manual dirty fail wins.");

        const statsRev2 = yield* repo.getModelStats({ recordId: "rec-dirty-1", revision: 2 });
        assert.equal(statsRev2.find((stat) => stat.model === "m")?.injections, 1);
        assert.equal(statsRev2.find((stat) => stat.model === "m")?.passes, 1);
        assert.equal(statsRev2.find((stat) => stat.model === "m")?.transferStatus, "adapted");
        assert.equal(statsRev2.find((stat) => stat.model === "m2")?.transferStatus, "adapted");
        assert.equal(statsRev2.find((stat) => stat.model === "m3")?.transferStatus, "confirmed");

        const batchStats = yield* repo.getModelStatsForRecords([
          { recordId: "rec-dirty-1", revision: 1 },
          { recordId: "rec-dirty-1", revision: 2 },
        ]);
        assert.equal(batchStats.get("rec-dirty-1")?.get(1)?.length, 3);
        assert.equal(batchStats.get("rec-dirty-1")?.get(2)?.length, 3);

        const revStats = yield* repo.listRevisionModelStats("rec-dirty-1");
        assert.deepEqual(
          revStats.map((entry) => entry.revision),
          [1, 2],
        );

        const outcomesRev1 = yield* repo.listOutcomes({ recordId: "rec-dirty-1", revision: 1 });
        const collidedOutcomes = outcomesRev1.filter((row) => row.evidenceKey === "ev-collide");
        assert.equal(collidedOutcomes.length, 1);
        assert.equal(collidedOutcomes[0]?.source, "manual");
        assert.equal(collidedOutcomes[0]?.result, "fail");
        assert.equal(collidedOutcomes[0]?.model, "m");
        assert.equal(collidedOutcomes[0]?.providerInstanceId, providerInstanceId("p"));

        // Replaying a weaker write on ev-collide must repair the dirty row and preserve manual fail.
        const preservedOutcome = yield* repo.recordOutcome({
          recordId: "rec-dirty-1",
          revision: 1,
          providerInstanceId: providerInstanceId("p"),
          model: "m",
          evidenceKey: "ev-collide",
          source: "verify",
          result: "pass",
          summary: "Later weaker verify pass.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });
        assert.equal(preservedOutcome.source, "manual");
        assert.equal(preservedOutcome.result, "fail");
        assert.equal(preservedOutcome.model, "m");
        assert.equal(preservedOutcome.providerInstanceId, providerInstanceId("p"));

        const rawCollidedOutcomes = yield* sql<{
          readonly providerInstanceId: string;
          readonly model: string;
          readonly source: string;
          readonly result: string;
        }>`
          SELECT
            provider_instance_id AS "providerInstanceId",
            model AS "model",
            source AS "source",
            result AS "result"
          FROM sim_memory_model_outcomes
          WHERE record_id = 'rec-dirty-1' AND revision = 1 AND evidence_key = 'ev-collide'
        `;
        assert.deepEqual(rawCollidedOutcomes, [
          { providerInstanceId: "p", model: "m", source: "manual", result: "fail" },
        ]);
      }),
  );

  it.effect(
    "rejects embedded NUL timestamps in SQL ordering and repairs them on same-key writes",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-nul-valid', 'lesson-nul-1', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-nul-1', ${GLOBAL_PAYLOAD}, NULL, NULL, '2026-11-27T10:00:00.000Z'),
            ('rec-nul-bad', 'lesson-nul-2', NULL, NULL, 'global', 'active',
             NULL, 1, 'hash-nul-2', ${GLOBAL_PAYLOAD}, NULL, NULL, ${"2026-11-27T12:00:00Z\u0000bad"})
        `;

        const listed = yield* repo.listRecords({ scope: "global" });
        const nulOrder = listed
          .filter((row) => row.recordId.startsWith("rec-nul-"))
          .map((row) => row.recordId);
        assert.deepEqual(nulOrder, ["rec-nul-valid", "rec-nul-bad"]);

        // Distinct-key ordering: valid pass at 10:00Z must outrank embedded-NUL fails at 12:00Z.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-nul-valid', 1, '', 'nul-distinct', 'a-valid-pass',
             NULL, NULL, 'verify', 'pass', 'Valid pass at 10:00Z.', '2026-11-27T10:00:00.000Z'),
            ('rec-nul-valid', 1, '', 'nul-distinct', 'z-nul-bad',
             NULL, NULL, 'verify', 'fail', 'NUL fail Z-bad.', ${"2026-11-27T12:00:00Z\u0000bad"}),
            ('rec-nul-valid', 1, '', 'nul-distinct', 'y-nul-tail',
             NULL, NULL, 'verify', 'fail', 'NUL fail trailing.', ${"2026-11-27T12:00:00Z\u0000"}),
            ('rec-nul-valid', 1, '', 'nul-distinct', 'x-nul-offset',
             NULL, NULL, 'verify', 'fail', 'NUL fail offset.', ${"2026-11-27T14:00:00+02:00\u0000bad"}),
            ('rec-nul-valid', 1, '', 'nul-only', 'k-nul-only',
             NULL, NULL, 'verify', 'fail', 'Only NUL fail.', ${"2026-11-27T12:00:00Z\u0000bad"}),
            ('rec-nul-valid', 1, '', 'nul-repair', 'k-nul-repair',
             NULL, NULL, 'manual', 'fail', 'Corrupt NUL manual fail.', ${"2026-11-27T12:00:00Z\u0000bad"})
        `;

        // Same-key repair: even a weaker valid checklist/note must repair the embedded-NUL row.
        const repaired = yield* repo.recordOutcome({
          recordId: "rec-nul-valid",
          revision: 1,
          model: "nul-repair",
          evidenceKey: "k-nul-repair",
          source: "checklist",
          result: "note",
          summary: "Valid note repairs NUL row.",
          observedAt: "2026-11-27T08:00:00.000Z",
        });
        assert.equal(repaired.source, "checklist");
        assert.equal(repaired.result, "note");
        assert.equal(repaired.summary, "Valid note repairs NUL row.");
        assert.equal(repaired.observedAt, "2026-11-27T08:00:00.000Z");

        const stats = yield* repo.getModelStats({ recordId: "rec-nul-valid", revision: 1 });
        for (const stat of stats) {
          decodeSimModelStat(stat);
        }

        const distinctStat = stats.find((s) => s.model === "nul-distinct");
        assert.equal(distinctStat?.passes, 1);
        assert.equal(distinctStat?.fails, 3);
        assert.equal(distinctStat?.transferStatus, "confirmed");
        assert.equal(distinctStat?.lastObservedSummary, "Valid pass at 10:00Z.");
        assert.equal(distinctStat?.lastObservedAt, "2026-11-27T10:00:00.000Z");

        const nulOnlyStat = stats.find((s) => s.model === "nul-only");
        assert.equal(nulOnlyStat?.fails, 1);
        assert.equal(nulOnlyStat?.transferStatus, "regressed");
        assert.equal(nulOnlyStat?.lastObservedSummary, "Only NUL fail.");
        assert.equal(nulOnlyStat?.lastObservedAt, undefined);
        assert.isFalse("lastObservedAt" in (nulOnlyStat ?? {}));

        const repairedStat = stats.find((s) => s.model === "nul-repair");
        assert.equal(repairedStat?.fails, 0);
        assert.equal(repairedStat?.transferStatus, "untested");
        assert.equal(repairedStat?.lastObservedSummary, "Valid note repairs NUL row.");
        assert.equal(repairedStat?.lastObservedAt, "2026-11-27T08:00:00.000Z");

        const outcomes = yield* repo.listOutcomes({ recordId: "rec-nul-valid", revision: 1 });
        assert.deepEqual(
          outcomes.filter((row) => row.model === "nul-distinct").map((row) => row.evidenceKey),
          ["a-valid-pass", "z-nul-bad", "y-nul-tail", "x-nul-offset"],
        );
      }),
  );

  it.effect(
    "preserves highest stored revision on exposure collision, keeps replay idempotent, and rolls back repair on FK failure",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-rev-hi",
          lessonId: "lesson-rev-hi",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-rev-hi",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T08:00:00.000Z",
        });

        // Colliding exposures: rev 1 at 09:00 and dirty rev 2 at 10:00.
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-hi', 'run-hi-1', 'p', 'm', 'rec-rev-hi', 1, '2026-11-27T09:00:00.000Z'),
            ('th-hi', 'run-hi-1', ' p ', ${"\u2003m "}, 'rec-rev-hi', 2, '2026-11-27T10:00:00.000Z')
        `;

        // Independent FK failure in the same batch must roll back collision repair and keep both raw rows.
        const failedBatch = yield* Effect.exit(
          repo.recordInjections({
            threadId: threadId("th-hi"),
            runId: runId("run-hi-1"),
            providerInstanceId: providerInstanceId("p"),
            model: "m",
            injectedAt: "2026-11-27T10:05:00.000Z",
            records: [
              { recordId: "rec-rev-hi", revision: 1 },
              { recordId: "rec-does-not-exist", revision: 1 },
            ],
          }),
        );
        assert.isTrue(Exit.isFailure(failedBatch));

        const retainedRows = yield* sql<{ readonly revision: number }>`
          SELECT revision AS "revision"
          FROM sim_memory_injections
          WHERE thread_id = 'th-hi' AND run_id = 'run-hi-1'
          ORDER BY revision ASC
        `;
        assert.deepEqual(retainedRows, [{ revision: 1 }, { revision: 2 }]);

        // Lookup selects highest stored revision 2.
        const lookedUp = yield* repo.listInjectionsForRun({
          threadId: threadId("th-hi"),
          runId: runId("run-hi-1"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
        });
        assert.equal(lookedUp.length, 1);
        assert.equal(lookedUp[0]?.revision, 2);
        assert.equal(lookedUp[0]?.injectedAt, "2026-11-27T10:00:00.000Z");

        // Replay reconciles to a single canonical rev 2 row without inserting duplicates.
        const replay = yield* repo.recordInjections({
          threadId: threadId("th-hi"),
          runId: runId("run-hi-1"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
          injectedAt: "2026-11-27T10:06:00.000Z",
          records: [{ recordId: "rec-rev-hi", revision: 3 }],
        });
        assert.deepEqual(replay.insertedRecordIds, []);

        const repairedRows = yield* sql<{
          readonly providerInstanceId: string;
          readonly model: string;
          readonly revision: number;
        }>`
          SELECT
            provider_instance_id AS "providerInstanceId",
            model AS "model",
            revision AS "revision"
          FROM sim_memory_injections
          WHERE thread_id = 'th-hi' AND run_id = 'run-hi-1'
        `;
        assert.deepEqual(repairedRows, [{ providerInstanceId: "p", model: "m", revision: 2 }]);

        // Subsequent run outcomes attach to winning revision 2.
        const attached = yield* repo.recordRunOutcomes({
          threadId: threadId("th-hi"),
          runId: runId("run-hi-1"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
          evidenceKey: "ev-hi-1",
          source: "verify",
          result: "pass",
          summary: "Attached to revision 2.",
          observedAt: "2026-11-27T10:07:00.000Z",
        });
        assert.equal(attached.length, 1);
        assert.equal(attached[0]?.revision, 2);

        // Ordinary replay when only one stored exposure exists stays idempotent on rev 2.
        const secondReplay = yield* repo.recordInjections({
          threadId: threadId("th-hi"),
          runId: runId("run-hi-1"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
          injectedAt: "2026-11-27T10:08:00.000Z",
          records: [{ recordId: "rec-rev-hi", revision: 4 }],
        });
        assert.deepEqual(secondReplay.insertedRecordIds, []);
        const afterSecondReplay = yield* repo.listInjectionsForRun({
          threadId: threadId("th-hi"),
          runId: runId("run-hi-1"),
          providerInstanceId: providerInstanceId("p"),
          model: "m",
        });
        assert.equal(afterSecondReplay[0]?.revision, 2);
      }),
  );

  it.effect(
    "round-trips contract-valid unpaired surrogate, NUL, and prefix-colliding models losslessly without colliding with U+FFFD",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-surrogate",
          lessonId: "lesson-surrogate",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-surrogate",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        const contractValidModels = [
          "x\ud800",
          "x\udc00",
          "x\udc00\ud800",
          "x\ud800a",
          "x\ufffd",
          "x\ud83d\ude80",
          "a\u0000b",
          "__ec_sim_model_u16__:0078d800",
        ] as const;

        for (let i = 0; i < contractValidModels.length; i += 1) {
          const model = contractValidModels[i]!;
          const decodedInput = decodeRecordObservationInput({
            requestId: `req-surr-${i}`,
            id: "rec-surrogate",
            model,
            result: "pass",
            summary: `Observation for variant ${i}.`,
          });
          assert.equal(decodedInput.model, model);

          const inj = yield* repo.recordInjections({
            threadId: threadId("th-surr"),
            runId: runId("run-surr"),
            model: decodedInput.model,
            injectedAt: `2026-11-27T10:0${i}:00.000Z`,
            records: [{ recordId: "rec-surrogate", revision: 1 }],
          });
          assert.deepEqual(inj.insertedRecordIds, ["rec-surrogate"]);

          const lookedUp = yield* repo.listInjectionsForRun({
            threadId: threadId("th-surr"),
            runId: runId("run-surr"),
            model: decodedInput.model,
          });
          assert.equal(lookedUp.length, 1);
          assert.equal(lookedUp[0]?.model, model);

          const runOutcomes = yield* repo.recordRunOutcomes({
            threadId: threadId("th-surr"),
            runId: runId("run-surr"),
            model: decodedInput.model,
            evidenceKey: "ev-surr-shared",
            source: "verify",
            result: i === 0 ? "fail" : "pass",
            summary: `Outcome for variant ${i}.`,
            observedAt: `2026-11-27T10:1${i}:00.000Z`,
          });
          assert.equal(runOutcomes.length, 1);
          assert.equal(runOutcomes[0]?.model, model);
          assert.equal(runOutcomes[0]?.result, i === 0 ? "fail" : "pass");
        }

        // Earlier-fail lineage on x\ud800 must adapt x\ud800 on rev 2 without affecting x\ufffd.
        yield* repo.recordOutcome({
          recordId: "rec-surrogate",
          revision: 2,
          model: "x\ud800",
          evidenceKey: "ev-surr-rev2",
          source: "verify",
          result: "pass",
          summary: "Rev 2 pass for unpaired surrogate.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });
        yield* repo.recordOutcome({
          recordId: "rec-surrogate",
          revision: 2,
          model: "x\ufffd",
          evidenceKey: "ev-surr-rev2",
          source: "verify",
          result: "pass",
          summary: "Rev 2 pass for genuine replacement char.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });

        const rev1Stats = yield* repo.getModelStats({ recordId: "rec-surrogate", revision: 1 });
        for (const stat of rev1Stats) {
          decodeSimModelStat(stat);
        }
        assert.equal(rev1Stats.length, contractValidModels.length);
        assert.deepEqual(new Set(rev1Stats.map((s) => s.model)), new Set(contractValidModels));
        assert.equal(rev1Stats.find((s) => s.model === "x\ud800")?.transferStatus, "regressed");
        assert.equal(rev1Stats.find((s) => s.model === "x\ufffd")?.transferStatus, "confirmed");

        const rev2Stats = yield* repo.getModelStats({ recordId: "rec-surrogate", revision: 2 });
        assert.equal(rev2Stats.find((s) => s.model === "x\ud800")?.transferStatus, "adapted");
        assert.equal(rev2Stats.find((s) => s.model === "x\ufffd")?.transferStatus, "confirmed");

        const outcomesRev1 = yield* repo.listOutcomes({ recordId: "rec-surrogate", revision: 1 });
        assert.equal(outcomesRev1.length, contractValidModels.length);
        assert.deepEqual(new Set(outcomesRev1.map((o) => o.model)), new Set(contractValidModels));
      }),
  );

  it.effect(
    "isolates malformed UTF-8 identity bytes (78FF) from genuine U+FFFD so write results agree with immediate reads",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-utf8-raw",
          lessonId: "lesson-utf8-raw",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-utf8-raw",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        // Seed malformed raw UTF-8 TEXT bytes 0x78 0xFF (which Node decodes lossily to "x\ufffd")
        // plus a dirty-but-valid Unicode-padded genuine "x\ufffd" row on a separate key.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-utf8-raw', 1, '', CAST(X'78FF' AS TEXT), 'ev-same-key',
             NULL, NULL, 'manual', 'fail', 'Malformed 78FF manual fail.', '2026-11-27T10:01:00.000Z'),
            ('rec-utf8-raw', 1, '', ${"\u2003x\ufffd "}, 'ev-padded-fffd',
             NULL, NULL, 'verify', 'pass', 'Dirty padded genuine U+FFFD.', '2026-11-27T10:02:00.000Z')
        `;

        // Write a verify pass for genuine "x\ufffd" on the same evidence key as the 78FF row.
        const written = yield* repo.recordOutcome({
          recordId: "rec-utf8-raw",
          revision: 1,
          model: "x\ufffd",
          evidenceKey: "ev-same-key",
          source: "verify",
          result: "pass",
          summary: "Genuine U+FFFD pass.",
          observedAt: "2026-11-27T10:03:00.000Z",
        });
        assert.equal(written.model, "x\ufffd");
        assert.equal(written.result, "pass");

        // Immediate read must agree with the write result and must not collapse 78FF into genuine x\ufffd.
        const warnings: unknown[] = [];
        const warningLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        const listed = yield* repo
          .listOutcomes({ recordId: "rec-utf8-raw", revision: 1 })
          .pipe(Effect.provide(Logger.layer([warningLogger])));
        const sameKeyListed = listed.filter((row) => row.evidenceKey === "ev-same-key");
        assert.equal(sameKeyListed.length, 1);
        assert.equal(sameKeyListed[0]?.model, "x\ufffd");
        assert.equal(sameKeyListed[0]?.result, "pass");
        assert.isAbove(warnings.length, 0);

        // Stats for genuine x\ufffd must reflect the two valid passes and expose the isolated 78FF diagnostic.
        const withDiagnostics = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-utf8-raw",
          revision: 1,
        });
        assert.equal(withDiagnostics.stats.length, 1);
        assert.equal(withDiagnostics.stats[0]?.model, "x\ufffd");
        assert.equal(withDiagnostics.stats[0]?.passes, 2);
        assert.equal(withDiagnostics.stats[0]?.fails, 0);
        assert.equal(withDiagnostics.stats[0]?.transferStatus, "confirmed");
        assert.equal(withDiagnostics.diagnostics.length, 1);
        assert.equal(withDiagnostics.diagnostics[0]?.table, "sim_memory_model_outcomes");
        assert.equal(withDiagnostics.diagnostics[0]?.evidenceKey, "ev-same-key");
        assert.equal(withDiagnostics.diagnostics[0]?.modelStorageType, "text");
        assert.deepEqual(withDiagnostics.diagnostics[0]?.reasons, ["invalid_utf8_model"]);

        // Reconciling the dirty padded genuine U+FFFD row repairs by rowid without touching 78FF.
        const repairedPadded = yield* repo.recordOutcome({
          recordId: "rec-utf8-raw",
          revision: 1,
          model: "x\ufffd",
          evidenceKey: "ev-padded-fffd",
          source: "checklist",
          result: "note",
          summary: "Weaker note triggers repair of padded U+FFFD.",
          observedAt: "2026-11-27T10:04:00.000Z",
        });
        assert.equal(repairedPadded.result, "pass");
        assert.equal(repairedPadded.model, "x\ufffd");

        const rawHexKeys = yield* sql<{ readonly evidenceKey: string; readonly hexKey: string }>`
          SELECT
            evidence_key AS "evidenceKey",
            hex(CAST(model AS BLOB)) AS "hexKey"
          FROM sim_memory_model_outcomes
          WHERE record_id = 'rec-utf8-raw' AND revision = 1
          ORDER BY evidence_key ASC, hexKey ASC
        `;
        assert.deepEqual(rawHexKeys, [
          { evidenceKey: "ev-padded-fffd", hexKey: "78EFBFBD" },
          { evidenceKey: "ev-same-key", hexKey: "78EFBFBD" },
          { evidenceKey: "ev-same-key", hexKey: "78FF" },
        ]);
      }),
  );

  it.effect(
    "validates BLOB and blank TEXT identity rows per row, retains valid stats, and exposes deterministic diagnostics",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-storage-classes",
          lessonId: "lesson-storage-classes",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-storage-classes",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        yield* repo.recordInjections({
          threadId: threadId("th-cls"),
          runId: runId("run-cls-ok"),
          providerInstanceId: providerInstanceId("p"),
          model: "good-model",
          injectedAt: "2026-11-27T10:01:00.000Z",
          records: [{ recordId: "rec-storage-classes", revision: 1 }],
        });
        yield* repo.recordOutcome({
          recordId: "rec-storage-classes",
          revision: 1,
          providerInstanceId: providerInstanceId("p"),
          model: "good-model",
          evidenceKey: "ev-good",
          source: "verify",
          result: "pass",
          summary: "Valid outcome survives malformed siblings.",
          observedAt: "2026-11-27T10:02:00.000Z",
        });

        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-cls', 'run-cls-blob', 'p', X'6D', 'rec-storage-classes', 1, '2026-11-27T10:01:00.000Z'),
            ('th-cls', 'run-cls-blank', 'p', '', 'rec-storage-classes', 1, '2026-11-27T10:01:00.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-storage-classes', 1, 'p', X'DEADBEEF', 'ev-blob-model',
             NULL, NULL, 'verify', 'fail', 'Blob model row.', '2026-11-27T10:03:00.000Z'),
            ('rec-storage-classes', 1, 'p', '', 'ev-blank-model',
             NULL, NULL, 'verify', 'fail', 'Blank text model row.', '2026-11-27T10:04:00.000Z'),
            ('rec-storage-classes', 1, X'70', '', 'ev-blob-prov-blank-model',
             NULL, NULL, 'verify', 'fail', 'Blob provider and blank model.', '2026-11-27T10:05:00.000Z'),
            ('rec-storage-classes', 1, 'p', X'00454353494D55313601FF', 'ev-bad-encoded',
             NULL, NULL, 'verify', 'fail', 'Corrupt encoded payload.', '2026-11-27T10:06:00.000Z')
        `;

        const warnings: unknown[] = [];
        const warningLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });

        const stats = yield* repo
          .getModelStats({ recordId: "rec-storage-classes", revision: 1 })
          .pipe(Effect.provide(Logger.layer([warningLogger])));
        assert.equal(stats.length, 1);
        assert.equal(stats[0]?.model, "good-model");
        assert.equal(stats[0]?.injections, 1);
        assert.equal(stats[0]?.passes, 1);
        assert.equal(stats[0]?.fails, 0);
        assert.equal(stats[0]?.transferStatus, "confirmed");
        assert.isAbove(warnings.length, 0);

        const listedOutcomes = yield* repo.listOutcomes({
          recordId: "rec-storage-classes",
          revision: 1,
        });
        assert.deepEqual(
          listedOutcomes.map((row) => row.evidenceKey),
          ["ev-good"],
        );

        const revStats = yield* repo.listRevisionModelStats("rec-storage-classes");
        assert.equal(revStats.length, 1);
        assert.equal(revStats[0]?.stats.length, 1);
        assert.equal(revStats[0]?.stats[0]?.model, "good-model");

        const withDiagnostics = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-storage-classes",
          revision: 1,
        });
        assert.equal(withDiagnostics.stats.length, 1);
        assert.equal(withDiagnostics.diagnostics.length, 6);

        const blobOutcomeDiag = withDiagnostics.diagnostics.find(
          (d) => d.table === "sim_memory_model_outcomes" && d.evidenceKey === "ev-blob-model",
        );
        assert.equal(blobOutcomeDiag?.modelStorageType, "blob");
        assert.deepEqual(blobOutcomeDiag?.reasons, ["non_text_model"]);

        const blankOutcomeDiag = withDiagnostics.diagnostics.find(
          (d) => d.table === "sim_memory_model_outcomes" && d.evidenceKey === "ev-blank-model",
        );
        assert.equal(blankOutcomeDiag?.modelStorageType, "text");
        assert.deepEqual(blankOutcomeDiag?.reasons, ["invalid_model"]);

        const mixedDiag = withDiagnostics.diagnostics.find(
          (d) =>
            d.table === "sim_memory_model_outcomes" && d.evidenceKey === "ev-blob-prov-blank-model",
        );
        assert.equal(mixedDiag?.providerStorageType, "blob");
        assert.equal(mixedDiag?.modelStorageType, "text");
        assert.deepEqual(mixedDiag?.reasons, ["invalid_model"]);

        const badEncodedDiag = withDiagnostics.diagnostics.find(
          (d) => d.table === "sim_memory_model_outcomes" && d.evidenceKey === "ev-bad-encoded",
        );
        assert.equal(badEncodedDiag?.modelStorageType, "blob");
        assert.deepEqual(badEncodedDiag?.reasons, ["invalid_encoded_model"]);

        const allMalformed = yield* repo.listMalformedIdentityRows({
          recordId: "rec-storage-classes",
          revision: 1,
        });
        assert.deepEqual(allMalformed, withDiagnostics.diagnostics);
      }),
  );

  it.effect(
    "isolates malformed UTF-8, BLOB, and blank evidence keys from genuine U+FFFD across writes, reads, stats, and lineage",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-ev-utf8",
          lessonId: "lesson-ev-utf8",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          revision: 2,
          contentHash: "hash-ev-utf8",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-ev-utf8', 1, '', 'gpt-5', CAST(X'78FF' AS TEXT),
             NULL, NULL, 'manual', 'fail', 'Malformed 78FF evidence key fail.', '2026-11-27T10:01:00.000Z'),
            ('rec-ev-utf8', 1, '', 'gpt-5', X'DEADBEEF',
             NULL, NULL, 'manual', 'fail', 'Blob evidence key fail.', '2026-11-27T10:01:30.000Z'),
            ('rec-ev-utf8', 1, '', 'gpt-5', '',
             NULL, NULL, 'manual', 'fail', 'Blank evidence key fail.', '2026-11-27T10:01:45.000Z'),
            ('rec-ev-utf8', 1, '', 'gpt-5', ${"\u2003ev-padded "},
             NULL, NULL, 'verify', 'pass', 'Dirty padded valid evidence key.', '2026-11-27T10:02:00.000Z')
        `;

        const written = yield* repo.recordOutcome({
          recordId: "rec-ev-utf8",
          revision: 1,
          model: "gpt-5",
          evidenceKey: "x\ufffd",
          source: "verify",
          result: "pass",
          summary: "Genuine U+FFFD evidence key pass.",
          observedAt: "2026-11-27T10:03:00.000Z",
        });
        assert.equal(written.evidenceKey, "x\ufffd");
        assert.equal(written.result, "pass");

        const warnings: unknown[] = [];
        const warningLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        const listed = yield* repo
          .listOutcomes({ recordId: "rec-ev-utf8", revision: 1 })
          .pipe(Effect.provide(Logger.layer([warningLogger])));
        assert.deepEqual(
          listed.map((row) => ({ evidenceKey: row.evidenceKey, result: row.result })),
          [
            { evidenceKey: "x\ufffd", result: "pass" },
            { evidenceKey: "ev-padded", result: "pass" },
          ],
        );
        assert.isAbove(warnings.length, 0);

        const rev1 = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-ev-utf8",
          revision: 1,
        });
        assert.equal(rev1.stats.length, 1);
        assert.equal(rev1.stats[0]?.passes, 2);
        assert.equal(rev1.stats[0]?.fails, 0);
        assert.equal(rev1.stats[0]?.transferStatus, "confirmed");
        assert.equal(rev1.diagnostics.length, 3);
        const reasonsByType = rev1.diagnostics.map((d) => ({
          storageType: d.evidenceKeyStorageType,
          reasons: d.reasons,
        }));
        assert.deepEqual(
          new Set(reasonsByType.map((entry) => `${entry.storageType}:${entry.reasons.join(",")}`)),
          new Set([
            "text:invalid_utf8_evidence_key",
            "blob:non_text_evidence_key",
            "text:invalid_evidence_key",
          ]),
        );

        yield* repo.recordOutcome({
          recordId: "rec-ev-utf8",
          revision: 2,
          model: "gpt-5",
          evidenceKey: "rev2-pass",
          source: "verify",
          result: "pass",
          summary: "Rev 2 pass without any valid earlier fail.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });
        const rev2 = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-ev-utf8",
          revision: 2,
        });
        assert.equal(rev2.stats.length, 1);
        assert.equal(rev2.stats[0]?.transferStatus, "confirmed");

        const repaired = yield* repo.recordOutcome({
          recordId: "rec-ev-utf8",
          revision: 1,
          model: "gpt-5",
          evidenceKey: "ev-padded",
          source: "checklist",
          result: "note",
          summary: "Weaker note triggers canonical evidence-key repair.",
          observedAt: "2026-11-27T10:04:00.000Z",
        });
        assert.equal(repaired.evidenceKey, "ev-padded");
        assert.equal(repaired.result, "pass");

        const rawEvRows = yield* sql<{ readonly t: string; readonly h: string }>`
          SELECT
            typeof(evidence_key) AS "t",
            hex(CAST(evidence_key AS BLOB)) AS "h"
          FROM sim_memory_model_outcomes
          WHERE record_id = 'rec-ev-utf8' AND revision = 1
          ORDER BY t ASC, h ASC
        `;
        assert.isTrue(rawEvRows.some((r) => r.t === "text" && r.h === "78FF"));
        assert.isTrue(rawEvRows.some((r) => r.t === "text" && r.h === "78EFBFBD"));
        assert.isTrue(rawEvRows.some((r) => r.t === "text" && r.h === "65762D706164646564"));

        const malformed = yield* repo.listMalformedIdentityRows({
          recordId: "rec-ev-utf8",
          revision: 1,
        });
        assert.deepEqual(malformed, rev1.diagnostics);
      }),
  );

  it.effect(
    "preserves distinct unpaired-surrogate and U+FFFD evidence keys and request IDs losslessly across write, replay, ordering, and stats",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        const surrInput = decodeRecordObservationInput({
          requestId: "a\ud800",
          id: "rec-ev-surr",
          model: "gpt-5",
          result: "fail",
          summary: "Unpaired surrogate requestId.",
        });
        const fffdInput = decodeRecordObservationInput({
          requestId: "a\ufffd",
          id: "rec-ev-surr",
          model: "gpt-5",
          result: "pass",
          summary: "Replacement char requestId.",
        });
        assert.equal(surrInput.requestId, "a\ud800");
        assert.equal(fffdInput.requestId, "a\ufffd");

        yield* repo.insertRecord({
          recordId: "rec-ev-surr",
          lessonId: "lesson-ev-surr",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-ev-surr",
          payloadJson: GLOBAL_PAYLOAD,
          lastRequestId: surrInput.requestId,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        const loadedRecord = yield* repo.getRecordById("rec-ev-surr");
        assert.isTrue(Option.isSome(loadedRecord));
        if (Option.isSome(loadedRecord)) {
          assert.equal(loadedRecord.value.lastRequestId, "a\ud800");
        }

        const outSurr = yield* repo.recordOutcome({
          recordId: "rec-ev-surr",
          revision: 1,
          model: "gpt-5",
          evidenceKey: surrInput.requestId,
          source: "verify",
          result: "fail",
          summary: "Fail on a\\ud800.",
          observedAt: "2026-11-27T10:05:00.000Z",
        });
        const outFffd = yield* repo.recordOutcome({
          recordId: "rec-ev-surr",
          revision: 1,
          model: "gpt-5",
          evidenceKey: fffdInput.requestId,
          source: "verify",
          result: "pass",
          summary: "Pass on a\\ufffd.",
          observedAt: "2026-11-27T10:05:00.000Z",
        });
        assert.equal(outSurr.evidenceKey, "a\ud800");
        assert.equal(outSurr.result, "fail");
        assert.equal(outFffd.evidenceKey, "a\ufffd");
        assert.equal(outFffd.result, "pass");

        const rawDistinct = yield* sql<{ readonly t: string; readonly h: string }>`
          SELECT
            typeof(evidence_key) AS "t",
            hex(CAST(evidence_key AS BLOB)) AS "h"
          FROM sim_memory_model_outcomes
          WHERE record_id = 'rec-ev-surr' AND revision = 1
          ORDER BY t ASC, h ASC
        `;
        assert.equal(rawDistinct.length, 2);

        const replaySurr = yield* repo.recordOutcome({
          recordId: "rec-ev-surr",
          revision: 1,
          model: "gpt-5",
          evidenceKey: "a\ud800",
          source: "checklist",
          result: "note",
          summary: "Weaker replay on a\\ud800.",
          observedAt: "2026-11-27T10:06:00.000Z",
        });
        assert.equal(replaySurr.evidenceKey, "a\ud800");
        assert.equal(replaySurr.result, "fail");

        const replayFffd = yield* repo.recordOutcome({
          recordId: "rec-ev-surr",
          revision: 1,
          model: "gpt-5",
          evidenceKey: "a\ufffd",
          source: "checklist",
          result: "note",
          summary: "Weaker replay on a\\ufffd.",
          observedAt: "2026-11-27T10:06:00.000Z",
        });
        assert.equal(replayFffd.evidenceKey, "a\ufffd");
        assert.equal(replayFffd.result, "pass");

        const listed = yield* repo.listOutcomes({ recordId: "rec-ev-surr", revision: 1 });
        assert.deepEqual(
          listed.map((o) => ({ evidenceKey: o.evidenceKey, result: o.result })),
          [
            { evidenceKey: "a\ufffd", result: "pass" },
            { evidenceKey: "a\ud800", result: "fail" },
          ],
        );

        const statsWithDiag = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-ev-surr",
          revision: 1,
        });
        assert.deepEqual(statsWithDiag.diagnostics, []);
        assert.equal(statsWithDiag.stats.length, 1);
        assert.equal(statsWithDiag.stats[0]?.passes, 1);
        assert.equal(statsWithDiag.stats[0]?.fails, 1);
        assert.equal(statsWithDiag.stats[0]?.transferStatus, "confirmed");
      }),
  );

  it.effect(
    "keeps pre-existing sentinel-looking TEXT literals literal alongside newly written surrogate models and evidence keys",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-legacy-lit",
          lessonId: "lesson-legacy-lit",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          contentHash: "hash-legacy-lit",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        const legacyLiteralModel = "__ec_sim_model_u16__:0078d800";
        const legacyBadLookalike = "__ec_sim_model_u16__:nothex";
        const legacyLiteralEvidence = "__ec_sim_model_u16__:0061d800";
        const binaryMagicLiteral = "\u0000ECSIMU16\u0001\u0000\u0000\u0000\u0002\u0000x";

        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-lit', 'run-lit-1', '', ${legacyLiteralModel}, 'rec-legacy-lit', 1, '2026-11-27T10:01:00.000Z'),
            ('th-lit', 'run-lit-1', '', ${legacyBadLookalike}, 'rec-legacy-lit', 1, '2026-11-27T10:01:00.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-legacy-lit', 1, '', ${legacyLiteralModel}, ${legacyLiteralEvidence},
             NULL, NULL, 'verify', 'pass', 'Pre-existing literal model pass.', '2026-11-27T10:02:00.000Z')
        `;

        yield* repo.recordInjections({
          threadId: threadId("th-lit"),
          runId: runId("run-lit-1"),
          model: "x\ud800",
          injectedAt: "2026-11-27T10:03:00.000Z",
          records: [{ recordId: "rec-legacy-lit", revision: 1 }],
        });
        yield* repo.recordInjections({
          threadId: threadId("th-lit"),
          runId: runId("run-lit-1"),
          model: binaryMagicLiteral,
          injectedAt: "2026-11-27T10:03:30.000Z",
          records: [{ recordId: "rec-legacy-lit", revision: 1 }],
        });
        yield* repo.recordOutcome({
          recordId: "rec-legacy-lit",
          revision: 1,
          model: "x\ud800",
          evidenceKey: "a\ud800",
          source: "verify",
          result: "fail",
          summary: "Newly written surrogate model fail.",
          observedAt: "2026-11-27T10:04:00.000Z",
        });

        const withDiag = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-legacy-lit",
          revision: 1,
        });
        assert.deepEqual(withDiag.diagnostics, []);
        assert.equal(withDiag.stats.length, 4);

        const legacyStat = withDiag.stats.find((s) => s.model === legacyLiteralModel);
        assert.isDefined(legacyStat);
        assert.equal(legacyStat?.injections, 1);
        assert.equal(legacyStat?.passes, 1);
        assert.equal(legacyStat?.fails, 0);
        assert.equal(legacyStat?.transferStatus, "confirmed");

        const lookalikeStat = withDiag.stats.find((s) => s.model === legacyBadLookalike);
        assert.isDefined(lookalikeStat);
        assert.equal(lookalikeStat?.injections, 1);
        assert.equal(lookalikeStat?.transferStatus, "untested");

        const magicLiteralStat = withDiag.stats.find((s) => s.model === binaryMagicLiteral);
        assert.isDefined(magicLiteralStat);
        assert.equal(magicLiteralStat?.injections, 1);

        const surrStat = withDiag.stats.find((s) => s.model === "x\ud800");
        assert.isDefined(surrStat);
        assert.equal(surrStat?.injections, 1);
        assert.equal(surrStat?.passes, 0);
        assert.equal(surrStat?.fails, 1);
        assert.equal(surrStat?.transferStatus, "regressed");

        const outcomes = yield* repo.listOutcomes({ recordId: "rec-legacy-lit", revision: 1 });
        assert.deepEqual(
          new Set(outcomes.map((o) => `${o.model}|${o.evidenceKey}|${o.result}`)),
          new Set([`${legacyLiteralModel}|${legacyLiteralEvidence}|pass`, "x\ud800|a\ud800|fail"]),
        );
      }),
  );

  it.effect(
    "validates stored revisions per row so fractional and unsafe revisions are diagnosed without hiding valid stats",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-bad-rev",
          lessonId: "lesson-bad-rev",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          revision: 2,
          contentHash: "hash-bad-rev",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        yield* repo.recordInjections({
          threadId: threadId("th-rev"),
          runId: runId("run-rev-ok"),
          providerInstanceId: providerInstanceId("p"),
          model: "good-model",
          injectedAt: "2026-11-27T10:01:00.000Z",
          records: [{ recordId: "rec-bad-rev", revision: 1 }],
        });
        yield* repo.recordOutcome({
          recordId: "rec-bad-rev",
          revision: 1,
          providerInstanceId: providerInstanceId("p"),
          model: "good-model",
          evidenceKey: "ev-rev1-ok",
          source: "verify",
          result: "pass",
          summary: "Valid revision 1 pass.",
          observedAt: "2026-11-27T10:02:00.000Z",
        });

        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-rev', 'run-rev-ok', 'p', ${" good-model "}, 'rec-bad-rev', 1.5, '2026-11-27T10:01:30.000Z'),
            ('th-rev', 'run-rev-unsafe', 'p', 'good-model', 'rec-bad-rev', 9007199254740993, '2026-11-27T10:01:45.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-bad-rev', 1.5, 'p', 'good-model', 'ev-rev-frac',
             NULL, NULL, 'manual', 'fail', 'Fractional revision outcome.', '2026-11-27T10:03:00.000Z'),
            ('rec-bad-rev', 9223372036854775807, 'p', 'good-model', 'ev-rev-unsafe',
             NULL, NULL, 'manual', 'fail', 'Unsafe int64 revision outcome.', '2026-11-27T10:04:00.000Z')
        `;

        const rev1 = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-bad-rev",
          revision: 1,
        });
        assert.equal(rev1.stats.length, 1);
        assert.equal(rev1.stats[0]?.model, "good-model");
        assert.equal(rev1.stats[0]?.injections, 1);
        assert.equal(rev1.stats[0]?.passes, 1);
        assert.equal(rev1.stats[0]?.fails, 0);
        assert.equal(rev1.stats[0]?.transferStatus, "confirmed");
        assert.equal(rev1.diagnostics.length, 4);
        for (const diag of rev1.diagnostics) {
          assert.isTrue(diag.reasons.includes("invalid_revision"));
          assert.equal(diag.revision, null);
        }
        assert.deepEqual(
          new Set(rev1.diagnostics.map((d) => `${d.table}:${d.rawRevision}`)),
          new Set([
            "sim_memory_injections:1.5",
            "sim_memory_injections:9007199254740993",
            "sim_memory_model_outcomes:1.5",
            "sim_memory_model_outcomes:9223372036854775807",
          ]),
        );

        const runInjections = yield* repo.listInjectionsForRun({
          threadId: threadId("th-rev"),
          runId: runId("run-rev-ok"),
          providerInstanceId: providerInstanceId("p"),
          model: "good-model",
        });
        assert.equal(runInjections.length, 1);
        assert.equal(runInjections[0]?.revision, 1);

        yield* repo.recordOutcome({
          recordId: "rec-bad-rev",
          revision: 2,
          providerInstanceId: providerInstanceId("p"),
          model: "good-model",
          evidenceKey: "ev-rev2-ok",
          source: "verify",
          result: "pass",
          summary: "Valid revision 2 pass.",
          observedAt: "2026-11-27T11:00:00.000Z",
        });
        const rev2 = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-bad-rev",
          revision: 2,
        });
        assert.equal(rev2.stats.length, 1);
        assert.equal(rev2.stats[0]?.transferStatus, "confirmed");

        const allOutcomes = yield* repo.listOutcomes({ recordId: "rec-bad-rev" });
        assert.deepEqual(
          allOutcomes.map((o) => o.evidenceKey),
          ["ev-rev2-ok", "ev-rev1-ok"],
        );

        const revStats = yield* repo.listRevisionModelStats("rec-bad-rev");
        assert.deepEqual(
          revStats.map((entry) => entry.revision),
          [1, 2],
        );

        const malformed = yield* repo.listMalformedIdentityRows({
          recordId: "rec-bad-rev",
          revision: 1,
        });
        assert.deepEqual(malformed, rev1.diagnostics);
      }),
  );

  it.effect(
    "preserves distinct unpaired-surrogate and U+FFFD thread/run/record/project identities across exposures, run outcomes, filters, and lineage",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        const projSurr = projectId("proj\ud800");
        const projFffd = projectId("proj\ufffd");
        const recSurr = "rec\ud800";
        const recFffd = "rec\ufffd";
        const recChild = "rec\ud800-v2";
        const thSurr = threadId("t\ud800");
        const thFffd = threadId("t\ufffd");
        const runSurr = runId("r\ud800");
        const runFffd = runId("r\ufffd");

        yield* repo.insertRecord({
          recordId: recSurr,
          lessonId: "lesson\ud800",
          originProjectId: projSurr,
          projectId: projSurr,
          scope: "project",
          status: "active",
          contentHash: "hash-surr",
          payloadJson: null,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });
        yield* repo.insertRecord({
          recordId: recFffd,
          lessonId: "lesson\ufffd",
          originProjectId: projFffd,
          projectId: projFffd,
          scope: "project",
          status: "active",
          contentHash: "hash-fffd",
          payloadJson: null,
          updatedAt: "2026-11-27T10:01:00.000Z",
        });

        const bySurrProj = yield* repo.listRecords({ projectIds: [projSurr] });
        assert.deepEqual(
          bySurrProj.map((r) => r.recordId),
          [recSurr],
        );
        const byFffdProj = yield* repo.listRecords({ projectIds: [projFffd] });
        assert.deepEqual(
          byFffdProj.map((r) => r.recordId),
          [recFffd],
        );

        const byOriginSurr = yield* repo.getRecordByOriginProjectLesson({
          originProjectId: projSurr,
          lessonId: "lesson\ud800",
        });
        assert.isTrue(Option.isSome(byOriginSurr));
        if (Option.isSome(byOriginSurr)) {
          assert.equal(byOriginSurr.value.recordId, recSurr);
        }

        const sup = yield* repo.supersedeRecordCas({
          supersededId: recSurr,
          expectedRevision: 1,
          updatedAt: "2026-11-27T10:02:00.000Z",
          replacement: {
            recordId: recChild,
            lessonId: "lesson\ud800-v2",
            originProjectId: projSurr,
            projectId: projSurr,
            scope: "project",
            status: "active",
            contentHash: "hash-surr-v2",
            payloadJson: null,
            updatedAt: "2026-11-27T10:02:00.000Z",
          },
        });
        assert.equal(sup.status, "superseded");
        if (sup.status === "superseded") {
          assert.equal(sup.replacement.supersedesId, recSurr);
        }

        const ins1 = yield* repo.recordInjections({
          threadId: thSurr,
          runId: runSurr,
          model: "gpt-5",
          injectedAt: "2026-11-27T10:03:00.000Z",
          records: [{ recordId: recSurr, revision: 1 }],
        });
        assert.deepEqual(ins1.insertedRecordIds, [recSurr]);

        // Cross-run and cross-thread lookups must never bleed across surrogate vs U+FFFD boundaries.
        const wrongRun = yield* repo.listInjectionsForRun({
          threadId: thSurr,
          runId: runFffd,
          model: "gpt-5",
        });
        assert.deepEqual(wrongRun, []);

        const wrongThread = yield* repo.listInjectionsForRun({
          threadId: thFffd,
          runId: runSurr,
          model: "gpt-5",
        });
        assert.deepEqual(wrongThread, []);

        const exactSurr = yield* repo.listInjectionsForRun({
          threadId: thSurr,
          runId: runSurr,
          model: "gpt-5",
        });
        assert.equal(exactSurr.length, 1);
        assert.equal(exactSurr[0]?.threadId, thSurr);
        assert.equal(exactSurr[0]?.runId, runSurr);
        assert.equal(exactSurr[0]?.recordId, recSurr);

        // Expose recFffd on runFffd and record a failing outcome on runFffd: must NOT touch recSurr.
        yield* repo.recordInjections({
          threadId: thSurr,
          runId: runFffd,
          model: "gpt-5",
          injectedAt: "2026-11-27T10:04:00.000Z",
          records: [{ recordId: recFffd, revision: 1 }],
        });
        const runFffdOutcomes = yield* repo.recordRunOutcomes({
          threadId: thSurr,
          runId: runFffd,
          model: "gpt-5",
          evidenceKey: "ev-cross-run",
          source: "verify",
          result: "fail",
          summary: "Fail on r\\ufffd only.",
          observedAt: "2026-11-27T10:05:00.000Z",
        });
        assert.deepEqual(
          runFffdOutcomes.map((o) => ({
            recordId: o.recordId,
            threadId: o.threadId,
            runId: o.runId,
            result: o.result,
          })),
          [{ recordId: recFffd, threadId: thSurr, runId: runFffd, result: "fail" }],
        );

        const recSurrOutcomesBefore = yield* repo.listOutcomes({ recordId: recSurr });
        assert.deepEqual(recSurrOutcomesBefore, []);

        // Now record a fail on runSurr (recSurr rev 1) and a pass on recChild rev 1 -> adapted via surrogate supersedesId lineage.
        const runSurrOutcomes = yield* repo.recordRunOutcomes({
          threadId: thSurr,
          runId: runSurr,
          model: "gpt-5",
          evidenceKey: "ev-surr-run",
          source: "verify",
          result: "fail",
          summary: "Fail on r\\ud800.",
          observedAt: "2026-11-27T10:06:00.000Z",
        });
        assert.deepEqual(
          runSurrOutcomes.map((o) => ({
            recordId: o.recordId,
            threadId: o.threadId,
            runId: o.runId,
          })),
          [{ recordId: recSurr, threadId: thSurr, runId: runSurr }],
        );

        yield* repo.recordOutcome({
          recordId: recChild,
          revision: 1,
          model: "gpt-5",
          evidenceKey: "ev-child-pass",
          threadId: thSurr,
          runId: runSurr,
          source: "verify",
          result: "pass",
          summary: "Pass on child superseding surrogate parent.",
          observedAt: "2026-11-27T10:07:00.000Z",
        });

        const childStats = yield* repo.getModelStatsWithDiagnostics({
          recordId: recChild,
          revision: 1,
        });
        assert.deepEqual(childStats.diagnostics, []);
        assert.equal(childStats.stats.length, 1);
        assert.equal(childStats.stats[0]?.transferStatus, "adapted");

        // Dirty padded thread/run exposure collides with canonical exposure and repairs cleanly.
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            (${" th-pad "}, ${"\u2003run-pad "}, '', 'gpt-5', ${recFffd}, 2, '2026-11-27T10:08:00.000Z')
        `;
        const padReplay = yield* repo.recordInjections({
          threadId: threadId("th-pad"),
          runId: runId("run-pad"),
          model: "gpt-5",
          injectedAt: "2026-11-27T10:09:00.000Z",
          records: [{ recordId: recFffd, revision: 1 }],
        });
        assert.deepEqual(padReplay.insertedRecordIds, []);
        const padListed = yield* repo.listInjectionsForRun({
          threadId: threadId("th-pad"),
          runId: runId("run-pad"),
          model: "gpt-5",
        });
        assert.equal(padListed.length, 1);
        assert.equal(padListed[0]?.threadId, threadId("th-pad"));
        assert.equal(padListed[0]?.runId, runId("run-pad"));
        assert.equal(padListed[0]?.revision, 2);
      }),
  );

  it.effect(
    "repairs malformed rows occupying canonical exposure or outcome keys by preserving valid highest revision or accepting incoming write",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        yield* repo.insertRecord({
          recordId: "rec-occ",
          lessonId: "lesson-occ",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          revision: 2,
          contentHash: "hash-occ",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        // Case 1: Only a malformed row (revision = 1.5) occupies canonical exposure key -> incoming valid exposure is accepted.
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-occ', 'run-occ-only', 'p', 'gpt-5', 'rec-occ', 1.5, '2026-11-27T10:01:00.000Z')
        `;

        const replayOnly = yield* repo.recordInjections({
          threadId: threadId("th-occ"),
          runId: runId("run-occ-only"),
          providerInstanceId: providerInstanceId("p"),
          model: "gpt-5",
          injectedAt: "2026-11-27T10:02:00.000Z",
          records: [{ recordId: "rec-occ", revision: 1 }],
        });
        assert.deepEqual(replayOnly.insertedRecordIds, ["rec-occ"]);

        const listedOnly = yield* repo.listInjectionsForRun({
          threadId: threadId("th-occ"),
          runId: runId("run-occ-only"),
          providerInstanceId: providerInstanceId("p"),
          model: "gpt-5",
        });
        assert.equal(listedOnly.length, 1);
        assert.equal(listedOnly[0]?.recordId, "rec-occ");
        assert.equal(listedOnly[0]?.revision, 1);

        // Ordinary idempotent replay now sees valid revision 1 and inserts nothing.
        const replayAgain = yield* repo.recordInjections({
          threadId: threadId("th-occ"),
          runId: runId("run-occ-only"),
          providerInstanceId: providerInstanceId("p"),
          model: "gpt-5",
          injectedAt: "2026-11-27T10:02:30.000Z",
          records: [{ recordId: "rec-occ", revision: 2 }],
        });
        assert.deepEqual(replayAgain.insertedRecordIds, []);

        // Case 2: Malformed row (1.5) occupies canonical key AND valid padded-model row (rev 2) exists -> repair preserves rev 2 without UNIQUE error.
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-occ', 'run-occ-valid', 'p', 'gpt-5', 'rec-occ', 1.5, '2026-11-27T10:03:00.000Z'),
            ('th-occ', 'run-occ-valid', 'p', ${" gpt-5 "}, 'rec-occ', 2, '2026-11-27T10:03:30.000Z')
        `;

        const replayWithValid = yield* repo.recordInjections({
          threadId: threadId("th-occ"),
          runId: runId("run-occ-valid"),
          providerInstanceId: providerInstanceId("p"),
          model: "gpt-5",
          injectedAt: "2026-11-27T10:04:00.000Z",
          records: [{ recordId: "rec-occ", revision: 1 }],
        });
        assert.deepEqual(replayWithValid.insertedRecordIds, []);

        const listedWithValid = yield* repo.listInjectionsForRun({
          threadId: threadId("th-occ"),
          runId: runId("run-occ-valid"),
          providerInstanceId: providerInstanceId("p"),
          model: "gpt-5",
        });
        assert.equal(listedWithValid.length, 1);
        assert.equal(listedWithValid[0]?.revision, 2);

        // Case 3: recordRunOutcomes also repairs malformed canonical exposure + valid padded exposure without UNIQUE error.
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-occ', 'run-occ-out', 'p', 'gpt-5', 'rec-occ', 1.5, '2026-11-27T10:05:00.000Z'),
            ('th-occ', 'run-occ-out', 'p', ${"\u2003gpt-5 "}, 'rec-occ', 2, '2026-11-27T10:05:30.000Z')
        `;
        const runOuts = yield* repo.recordRunOutcomes({
          threadId: threadId("th-occ"),
          runId: runId("run-occ-out"),
          providerInstanceId: providerInstanceId("p"),
          model: "gpt-5",
          evidenceKey: "ev-occ-run",
          source: "verify",
          result: "pass",
          summary: "Recorded against repaired rev 2.",
          observedAt: "2026-11-27T10:06:00.000Z",
        });
        assert.equal(runOuts.length, 1);
        assert.equal(runOuts[0]?.revision, 2);

        // Case 4: Malformed outcome (invalid UTF-8 thread_id) occupying canonical outcome PK is replaced cleanly.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-occ', 1, 'p', 'gpt-5', 'ev-bad-th',
             CAST(X'78FF' AS TEXT), 'run-bad', 'manual', 'fail', 'Corrupt thread_id row.', '2026-11-27T10:07:00.000Z')
        `;
        const replacedOut = yield* repo.recordOutcome({
          recordId: "rec-occ",
          revision: 1,
          providerInstanceId: providerInstanceId("p"),
          model: "gpt-5",
          evidenceKey: "ev-bad-th",
          threadId: threadId("th-occ"),
          runId: runId("run-occ-only"),
          source: "verify",
          result: "pass",
          summary: "Valid outcome replaces malformed occupant.",
          observedAt: "2026-11-27T10:08:00.000Z",
        });
        assert.equal(replacedOut.result, "pass");
        assert.equal(replacedOut.threadId, threadId("th-occ"));

        const statsDiag = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-occ",
          revision: 1,
        });
        assert.deepEqual(statsDiag.diagnostics, []);
        assert.equal(statsDiag.stats.length, 1);
        assert.equal(statsDiag.stats[0]?.injections, 1);
        assert.equal(statsDiag.stats[0]?.passes, 1);
      }),
  );

  it.effect(
    "isolates malformed sim_memory_records rows in listRecords with per-row diagnostics while returning healthy siblings",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;

        const isolatedProject = projectId("proj-bad-rec-iso");
        yield* repo.insertRecord({
          recordId: "rec-healthy",
          lessonId: "lesson-healthy",
          originProjectId: isolatedProject,
          projectId: isolatedProject,
          scope: "project",
          status: "active",
          contentHash: "hash-healthy",
          payloadJson: null,
          updatedAt: "2026-11-27T10:00:00.000Z",
        });

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-bad-lesson', X'DEADBEEF', ${isolatedProject}, ${isolatedProject}, 'project', 'active',
             NULL, 1, 'h1', NULL, NULL, NULL, '2026-11-27T10:01:00.000Z'),
            ('rec-bad-req', 'lesson-bad-req', ${isolatedProject}, ${isolatedProject}, 'project', 'active',
             NULL, 1, 'h2', NULL, NULL, CAST(X'78FF' AS TEXT), '2026-11-27T10:02:00.000Z'),
            ('rec-bad-rev-unsafe', 'lesson-bad-rev-unsafe', ${isolatedProject}, ${isolatedProject}, 'project', 'active',
             NULL, 9223372036854775807, 'h3', NULL, NULL, NULL, '2026-11-27T10:03:00.000Z'),
            ('rec-bad-rev-frac', 'lesson-bad-rev-frac', ${isolatedProject}, ${isolatedProject}, 'project', 'active',
             NULL, 1.5, 'h4', NULL, NULL, NULL, '2026-11-27T10:04:00.000Z')
        `;

        const warnings: unknown[] = [];
        const warningLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });

        const listed = yield* repo
          .listRecords({ projectIds: [isolatedProject] })
          .pipe(Effect.provide(Logger.layer([warningLogger])));
        assert.deepEqual(
          listed.map((r) => r.recordId),
          ["rec-healthy"],
        );
        assert.isAbove(warnings.length, 0);

        const listedAll = yield* repo.listRecords();
        assert.isTrue(listedAll.some((r) => r.recordId === "rec-healthy"));
        assert.isFalse(
          listedAll.some((r) =>
            ["rec-bad-lesson", "rec-bad-req", "rec-bad-rev-unsafe", "rec-bad-rev-frac"].includes(
              r.recordId,
            ),
          ),
        );

        const malformed = yield* repo.listMalformedIdentityRows();
        const recordDiags = malformed.filter((d) => d.table === "sim_memory_records");
        assert.deepEqual(
          new Set(recordDiags.map((d) => `${d.recordId}:${d.reasons.join(",")}`)),
          new Set([
            "rec-bad-lesson:non_text_lesson_id",
            "rec-bad-req:invalid_utf8_last_request_id",
            "rec-bad-rev-unsafe:invalid_revision",
            "rec-bad-rev-frac:invalid_revision",
          ]),
        );

        const unsafeDiag = recordDiags.find((d) => d.recordId === "rec-bad-rev-unsafe");
        assert.equal(unsafeDiag?.revision, null);
        assert.equal(unsafeDiag?.rawRevision, "9223372036854775807");
        assert.equal(unsafeDiag?.revisionStorageType, "integer");

        // Direct lookup of the unsafe-int64 row fails with PersistenceDecodeError instead of driver ERR_OUT_OF_RANGE.
        const directResult = yield* Effect.exit(repo.getRecordById("rec-bad-rev-unsafe"));
        assert.isTrue(directResult._tag === "Failure");
        if (directResult._tag === "Failure") {
          const failure = Cause.squash(directResult.cause);
          assert.isTrue(isPersistenceDecodeError(failure));
        }
      }),
  );

  it.effect(
    "reconciles padded legacy project_id and origin_project_id across filtered reads, origin lookup, insert, supersede, and update",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const paddedOrigin = "\u2003proj-pad ";
        const canonicalProj = projectId("proj-pad");

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES (
            'rec-legacy-pad', 'L-pad', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
            NULL, 1, 'hash-legacy-pad', NULL, NULL, NULL, '2026-11-27T12:00:00.000Z'
          )
        `;

        const unfiltered = yield* repo.listRecords();
        const decodedLegacy = unfiltered.find((r) => r.recordId === "rec-legacy-pad");
        assert.equal(decodedLegacy?.projectId, canonicalProj);
        assert.equal(decodedLegacy?.originProjectId, canonicalProj);

        const filteredCanonical = yield* repo.listRecords({
          projectIds: [canonicalProj],
          includeGlobal: false,
        });
        assert.deepEqual(
          filteredCanonical.map((r) => r.recordId),
          ["rec-legacy-pad"],
        );

        const filteredPadded = yield* repo.listRecords({
          projectIds: [projectId("  proj-pad\u2003")],
          includeGlobal: false,
        });
        assert.deepEqual(
          filteredPadded.map((r) => r.recordId),
          ["rec-legacy-pad"],
        );

        const byOrigin = yield* repo.getRecordByOriginProjectLesson({
          originProjectId: canonicalProj,
          lessonId: "L-pad",
        });
        assert.isTrue(Option.isSome(byOrigin));
        if (Option.isSome(byOrigin)) {
          assert.equal(byOrigin.value.recordId, "rec-legacy-pad");
          assert.equal(byOrigin.value.originProjectId, canonicalProj);
        }

        const dupInsert = yield* repo.insertRecord({
          recordId: "rec-canonical-dup",
          lessonId: "L-pad",
          originProjectId: canonicalProj,
          projectId: canonicalProj,
          scope: "project",
          status: "active",
          contentHash: "hash-canonical-dup",
          payloadJson: null,
          updatedAt: "2026-11-27T12:01:00.000Z",
        });
        assert.equal(dupInsert.status, "already_exists");
        if (dupInsert.status === "already_exists") {
          assert.equal(dupInsert.existing.recordId, "rec-legacy-pad");
        }

        const countRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM sim_memory_records WHERE lesson_id = 'L-pad'
        `;
        assert.equal(countRows[0]?.cnt, 1);

        const otherInsert = yield* repo.insertRecord({
          recordId: "rec-other-pad",
          lessonId: "L-other-pad",
          originProjectId: canonicalProj,
          projectId: canonicalProj,
          scope: "project",
          status: "active",
          contentHash: "hash-other-pad",
          payloadJson: null,
          updatedAt: "2026-11-27T12:02:00.000Z",
        });
        assert.equal(otherInsert.status, "inserted");

        const supersedeCollision = yield* repo.supersedeRecordCas({
          supersededId: "rec-other-pad",
          expectedRevision: 1,
          updatedAt: "2026-11-27T12:03:00.000Z",
          replacement: {
            recordId: "rec-sup-dup",
            lessonId: "L-pad",
            originProjectId: canonicalProj,
            projectId: canonicalProj,
            scope: "project",
            status: "active",
            contentHash: "hash-sup-dup",
            payloadJson: null,
            updatedAt: "2026-11-27T12:03:00.000Z",
          },
        });
        assert.equal(supersedeCollision.status, "already_exists");
        const otherAfterRollback = yield* repo.getRecordById("rec-other-pad");
        assert.isTrue(Option.isSome(otherAfterRollback));
        if (Option.isSome(otherAfterRollback)) {
          assert.equal(otherAfterRollback.value.status, "active");
          assert.equal(otherAfterRollback.value.revision, 1);
        }

        const updateCollision = yield* Effect.exit(
          repo.updateRecordCas({
            recordId: "rec-other-pad",
            expectedRevision: 1,
            lessonId: "L-pad",
            updatedAt: "2026-11-27T12:04:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(updateCollision));

        // Updating the padded legacy record itself succeeds and canonicalizes stored bytes.
        const selfUpdate = yield* repo.updateRecordCas({
          recordId: "rec-legacy-pad",
          expectedRevision: 1,
          status: "revised",
          updatedAt: "2026-11-27T12:05:00.000Z",
        });
        assert.equal(selfUpdate.status, "updated");
        const rawStored = yield* sql<{ readonly origin: string; readonly proj: string }>`
          SELECT origin_project_id AS origin, project_id AS proj
          FROM sim_memory_records
          WHERE record_id = 'rec-legacy-pad'
        `;
        assert.equal(rawStored[0]?.origin, "proj-pad");
        assert.equal(rawStored[0]?.proj, "proj-pad");
      }),
  );

  it.effect(
    "preserves unpaired UTF-16 surrogates in outcome summaries losslessly across write, read, stats, replacement, and replay",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const proj = projectId("proj-summary-u16");
        const surrogateSummary = "x\ud800";
        const replacementSummary = "x\ufffd";
        const sentinelLiteral = "\u0000ECSIMU16\u0001literal-summary";

        yield* repo.insertRecord({
          recordId: "rec-sum-u16",
          lessonId: "lesson-sum-u16",
          originProjectId: proj,
          projectId: proj,
          scope: "project",
          status: "active",
          contentHash: "hash-sum\ud800",
          payloadJson: null,
          updatedAt: "2026-11-27T13:00:00.000Z",
        });

        const fetchedRec = yield* repo.getRecordById("rec-sum-u16");
        assert.isTrue(Option.isSome(fetchedRec));
        if (Option.isSome(fetchedRec)) {
          assert.equal(fetchedRec.value.contentHash, "hash-sum\ud800");
        }

        const written = yield* repo.recordOutcome({
          recordId: "rec-sum-u16",
          revision: 1,
          providerInstanceId: providerInstanceId("p-sum"),
          model: "gpt-5",
          evidenceKey: "ev-sum-1",
          source: "verify",
          result: "pass",
          summary: surrogateSummary,
          observedAt: "2026-11-27T13:01:00.000Z",
        });
        assert.equal(written.summary, surrogateSummary);

        const listedAfterWrite = yield* repo.listOutcomes({ recordId: "rec-sum-u16", revision: 1 });
        assert.equal(listedAfterWrite.length, 1);
        assert.equal(listedAfterWrite[0]?.summary, surrogateSummary);

        const statsAfterWrite = yield* repo.getModelStats({ recordId: "rec-sum-u16", revision: 1 });
        assert.equal(statsAfterWrite.length, 1);
        assert.equal(statsAfterWrite[0]?.lastObservedSummary, surrogateSummary);

        const statsByRecords = yield* repo.getModelStatsForRecords([
          { recordId: "rec-sum-u16", revision: 1 },
        ]);
        assert.equal(
          statsByRecords.get("rec-sum-u16")?.get(1)?.[0]?.lastObservedSummary,
          surrogateSummary,
        );

        const revStats = yield* repo.listRevisionModelStats("rec-sum-u16");
        assert.equal(revStats[0]?.stats[0]?.lastObservedSummary, surrogateSummary);

        const replayed = yield* repo.recordOutcome({
          recordId: "rec-sum-u16",
          revision: 1,
          providerInstanceId: providerInstanceId("p-sum"),
          model: "gpt-5",
          evidenceKey: "ev-sum-1",
          source: "verify",
          result: "pass",
          summary: surrogateSummary,
          observedAt: "2026-11-27T13:01:00.000Z",
        });
        assert.equal(replayed.summary, surrogateSummary);

        // Same-key precedence tie-break: "x\ufffd" (0xFFFD) beats "x\ud800" (0xD800) and stores as plain TEXT.
        const replacedWithFffd = yield* repo.recordOutcome({
          recordId: "rec-sum-u16",
          revision: 1,
          providerInstanceId: providerInstanceId("p-sum"),
          model: "gpt-5",
          evidenceKey: "ev-sum-1",
          source: "verify",
          result: "pass",
          summary: replacementSummary,
          observedAt: "2026-11-27T13:01:00.000Z",
        });
        assert.equal(replacedWithFffd.summary, replacementSummary);

        const fffdStorage = yield* sql<{ readonly summaryType: string }>`
          SELECT typeof(summary) AS summaryType
          FROM sim_memory_model_outcomes
          WHERE record_id = 'rec-sum-u16' AND evidence_key = 'ev-sum-1'
        `;
        assert.equal(fffdStorage[0]?.summaryType, "text");

        const listedFffd = yield* repo.listOutcomes({ recordId: "rec-sum-u16", revision: 1 });
        assert.equal(listedFffd[0]?.summary, replacementSummary);

        // Newer timestamp with unpaired surrogate replaces plain TEXT back to BLOB envelope losslessly.
        const replacedBack = yield* repo.recordOutcome({
          recordId: "rec-sum-u16",
          revision: 1,
          providerInstanceId: providerInstanceId("p-sum"),
          model: "gpt-5",
          evidenceKey: "ev-sum-1",
          source: "verify",
          result: "pass",
          summary: surrogateSummary,
          observedAt: "2026-11-27T13:02:00.000Z",
        });
        assert.equal(replacedBack.summary, surrogateSummary);

        const statsReplacedBack = yield* repo.getModelStats({
          recordId: "rec-sum-u16",
          revision: 1,
        });
        assert.equal(statsReplacedBack[0]?.lastObservedSummary, surrogateSummary);

        // recordRunOutcomes preserves unpaired-surrogate summaries across write and readback too.
        yield* repo.recordInjections({
          threadId: threadId("th-sum-run"),
          runId: runId("run-sum-1"),
          providerInstanceId: providerInstanceId("p-sum"),
          model: "gpt-5",
          injectedAt: "2026-11-27T13:02:10.000Z",
          records: [{ recordId: "rec-sum-u16", revision: 1 }],
        });
        const runOutcomes = yield* repo.recordRunOutcomes({
          threadId: threadId("th-sum-run"),
          runId: runId("run-sum-1"),
          providerInstanceId: providerInstanceId("p-sum"),
          model: "gpt-5",
          evidenceKey: "ev-sum-run",
          source: "verify",
          result: "note",
          summary: surrogateSummary,
          observedAt: "2026-11-27T13:02:20.000Z",
        });
        assert.equal(runOutcomes.length, 1);
        assert.equal(runOutcomes[0]?.summary, surrogateSummary);

        // Sentinel literal without unpaired surrogates stays plain TEXT and round-trips verbatim.
        const writtenSentinel = yield* repo.recordOutcome({
          recordId: "rec-sum-u16",
          revision: 1,
          providerInstanceId: providerInstanceId("p-sum"),
          model: "gpt-5",
          evidenceKey: "ev-sum-sentinel",
          source: "verify",
          result: "note",
          summary: sentinelLiteral,
          observedAt: "2026-11-27T13:03:00.000Z",
        });
        assert.equal(writtenSentinel.summary, sentinelLiteral);
        const sentinelStorage = yield* sql<{ readonly summaryType: string }>`
          SELECT typeof(summary) AS summaryType
          FROM sim_memory_model_outcomes
          WHERE record_id = 'rec-sum-u16' AND evidence_key = 'ev-sum-sentinel'
        `;
        assert.equal(sentinelStorage[0]?.summaryType, "text");
        const listedSentinel = yield* repo.listOutcomes({ recordId: "rec-sum-u16", revision: 1 });
        assert.equal(
          listedSentinel.find((o) => o.evidenceKey === "ev-sum-sentinel")?.summary,
          sentinelLiteral,
        );

        // Malformed UTF-8 and raw BLOB summaries are isolated with diagnostics without poisoning healthy rows.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-sum-u16', 1, 'p-sum', 'gpt-5', 'ev-sum-bad-utf8',
             NULL, NULL, 'verify', 'fail', CAST(X'78FF' AS TEXT), '2026-11-27T13:04:00.000Z'),
            ('rec-sum-u16', 1, 'p-sum', 'gpt-5', 'ev-sum-bad-blob',
             NULL, NULL, 'verify', 'fail', X'DEADBEEF', '2026-11-27T13:05:00.000Z')
        `;

        const diagStats = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-sum-u16",
          revision: 1,
        });
        assert.equal(diagStats.stats[0]?.passes, 1);
        assert.equal(diagStats.stats[0]?.fails, 0);
        assert.deepEqual(
          new Set(diagStats.diagnostics.flatMap((d) => d.reasons)),
          new Set(["invalid_utf8_summary", "non_text_summary"]),
        );
      }),
  );
});

it.layer(makeTestLayer())("SimMemoryRepository 64-bit oversized rowid isolation", (it) => {
  it.effect(
    "preserves 64-bit oversized rowids losslessly across reads, diagnostics, stats, and repair deletes",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const proj = projectId("proj-big-rowid");

        const inserted = yield* repo.insertRecord({
          recordId: "rec-big-healthy",
          lessonId: "lesson-big-healthy",
          originProjectId: proj,
          projectId: proj,
          scope: "project",
          status: "active",
          contentHash: "hash-big-healthy",
          payloadJson: null,
          updatedAt: "2026-11-27T11:00:00.000Z",
        });
        assert.equal(inserted.status, "inserted");

        // Two distinct oversized 64-bit rowids (2^53 and 2^53 + 1, which collapse in IEEE-754 number).
        yield* sql`
          INSERT INTO sim_memory_records (
            rowid, record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            (9007199254740992, 'rec-big-bad-1', 'lesson-big-bad-1', ${proj}, ${proj}, 'project', 'active',
             NULL, 1.5, 'h1', NULL, NULL, NULL, '2026-11-27T11:01:00.000Z'),
            (9007199254740993, 'rec-big-bad-2', 'lesson-big-bad-2', ${proj}, ${proj}, 'project', 'active',
             NULL, 1.5, 'h2', NULL, NULL, NULL, '2026-11-27T11:02:00.000Z')
        `.pipe(Effect.provideService(SqlClient.SafeIntegers, true));

        // Repository calls run WITHOUT caller SafeIntegers to prove the repository itself is boundary-safe.
        const listedUnfiltered = yield* repo.listRecords();
        assert.deepEqual(
          listedUnfiltered.map((r) => r.recordId),
          ["rec-big-healthy"],
        );

        const listed = yield* repo.listRecords({ projectIds: [proj] });
        assert.deepEqual(
          listed.map((r) => r.recordId),
          ["rec-big-healthy"],
        );

        const recordDiags = (yield* repo.listMalformedIdentityRows()).filter(
          (d) => d.table === "sim_memory_records" && d.recordId.startsWith("rec-big-bad-"),
        );
        assert.deepEqual(
          recordDiags.map((d) => `${d.recordId}:${d.rowId}`),
          ["rec-big-bad-1:9007199254740992", "rec-big-bad-2:9007199254740993"],
        );

        // Subsequent repository insert into a table whose max rowid is 2^53 + 1 must also succeed.
        const nextInserted = yield* repo.insertRecord({
          recordId: "rec-big-after",
          lessonId: "lesson-big-after",
          originProjectId: proj,
          projectId: proj,
          scope: "project",
          status: "active",
          contentHash: "hash-big-after",
          payloadJson: null,
          updatedAt: "2026-11-27T11:02:30.000Z",
        });
        assert.equal(nextInserted.status, "inserted");

        // Injections: healthy row at 2^53 and malformed canonical occupant at 2^53 + 1.
        yield* sql`
          INSERT INTO sim_memory_injections (
            rowid, thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            (9007199254740992, 'th-big-keep', 'run-big-keep', 'p-big', 'gpt-5', 'rec-big-healthy', 1, '2026-11-27T11:03:00.000Z'),
            (9007199254740993, 'th-big-fix', 'run-big-fix', 'p-big', 'gpt-5', 'rec-big-healthy', 1.5, '2026-11-27T11:03:30.000Z')
        `.pipe(Effect.provideService(SqlClient.SafeIntegers, true));

        const beforeInjStats = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-big-healthy",
          revision: 1,
        });
        assert.equal(beforeInjStats.stats.length, 1);
        assert.equal(beforeInjStats.stats[0]?.injections, 1);
        assert.isTrue(
          beforeInjStats.diagnostics.some(
            (d) => d.table === "sim_memory_injections" && d.rowId === "9007199254740993",
          ),
        );

        // Repairing 2^53 + 1 must delete ONLY 9007199254740993, keeping 9007199254740992 intact.
        const repairedInj = yield* repo.recordInjections({
          threadId: threadId("th-big-fix"),
          runId: runId("run-big-fix"),
          providerInstanceId: providerInstanceId("p-big"),
          model: "gpt-5",
          injectedAt: "2026-11-27T11:04:00.000Z",
          records: [{ recordId: "rec-big-healthy", revision: 1 }],
        });
        assert.deepEqual(repairedInj.insertedRecordIds, ["rec-big-healthy"]);

        const keptInj = yield* repo.listInjectionsForRun({
          threadId: threadId("th-big-keep"),
          runId: runId("run-big-keep"),
          providerInstanceId: providerInstanceId("p-big"),
          model: "gpt-5",
        });
        assert.equal(keptInj.length, 1);
        assert.equal(keptInj[0]?.recordId, "rec-big-healthy");

        // Outcomes: healthy row at 2^53 and malformed canonical occupant at 2^53 + 1.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            rowid, record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            (9007199254740992, 'rec-big-healthy', 1, 'p-big', 'gpt-5', 'ev-big-keep',
             'th-big-keep', 'run-big-keep', 'verify', 'pass', 'Healthy oversized rowid', '2026-11-27T11:05:00.000Z'),
            (9007199254740993, 'rec-big-healthy', 1, 'p-big', 'gpt-5', 'ev-big-fix',
             CAST(X'78FF' AS TEXT), 'run-big-fix', 'manual', 'fail', 'Malformed occupant at 2^53+1', '2026-11-27T11:05:30.000Z')
        `.pipe(Effect.provideService(SqlClient.SafeIntegers, true));

        const beforeOutStats = yield* repo.getModelStatsWithDiagnostics({
          recordId: "rec-big-healthy",
          revision: 1,
        });
        assert.equal(beforeOutStats.stats[0]?.passes, 1);
        assert.equal(beforeOutStats.stats[0]?.fails, 0);
        assert.isTrue(
          beforeOutStats.diagnostics.some(
            (d) => d.table === "sim_memory_model_outcomes" && d.rowId === "9007199254740993",
          ),
        );

        const revStatsBefore = yield* repo.listRevisionModelStats("rec-big-healthy");
        assert.equal(revStatsBefore.length, 1);
        assert.equal(revStatsBefore[0]?.stats[0]?.passes, 1);

        const repairedOut = yield* repo.recordOutcome({
          recordId: "rec-big-healthy",
          revision: 1,
          providerInstanceId: providerInstanceId("p-big"),
          model: "gpt-5",
          evidenceKey: "ev-big-fix",
          threadId: threadId("th-big-fix"),
          runId: runId("run-big-fix"),
          source: "verify",
          result: "pass",
          summary: "Repaired occupant at 2^53+1",
          observedAt: "2026-11-27T11:06:00.000Z",
        });
        assert.equal(repairedOut.result, "pass");

        const outsAfter = yield* repo.listOutcomes({ recordId: "rec-big-healthy", revision: 1 });
        assert.deepEqual(outsAfter.map((o) => o.evidenceKey).toSorted(), [
          "ev-big-fix",
          "ev-big-keep",
        ]);
      }),
  );
});

it.layer(makeTestLayer())("SimMemoryRepository round 9 regressions", (it) => {
  it.effect(
    "deduplicates pre-existing padded-origin collisions across reads and repairs evidence and lineage atomically",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const proj = projectId("p");
        const paddedOrigin = "\u00a0p\t";

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-ancestor', 'lesson-ancestor', 'p', 'p', 'project', 'superseded',
             NULL, 1, 'hash-anc', NULL, NULL, NULL, '2026-11-27T12:00:00.000Z'),
            ('rec-padded', 'lesson-col', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             'rec-ancestor', 1, 'hash-padded', NULL, NULL, NULL, '2026-11-27T12:01:00.000Z'),
            ('rec-canon', 'lesson-col', 'p', 'p', 'project', 'active',
             NULL, 1, 'hash-canon', NULL, NULL, NULL, '2026-11-27T12:02:00.000Z'),
            ('rec-child', 'lesson-child', 'p', 'p', 'project', 'active',
             'rec-padded', 1, 'hash-child', NULL, NULL, NULL, '2026-11-27T12:03:00.000Z'),
            ('rec-ret-padded', 'lesson-filter-col', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             NULL, 1, 'hash-ret-pad', NULL, NULL, NULL, '2026-11-27T12:04:00.000Z'),
            ('rec-ret-canon', 'lesson-filter-col', 'p', 'p', 'project', 'retired',
             NULL, 1, 'hash-ret-can', NULL, NULL, NULL, '2026-11-27T12:05:00.000Z')
        `;

        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-shared', 'run-shared', 'prov-1', 'gpt-5', 'rec-padded', 1, '2026-11-27T12:10:00.000Z'),
            ('th-shared', 'run-shared', 'prov-1', 'gpt-5', 'rec-canon', 1, '2026-11-27T12:10:05.000Z'),
            ('th-padded-only', 'run-padded-only', 'prov-1', 'gpt-5', 'rec-padded', 1, '2026-11-27T12:11:00.000Z'),
            ('th-canon-only', 'run-canon-only', 'prov-1', 'gpt-5', 'rec-canon', 1, '2026-11-27T12:12:00.000Z')
        `;

        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-canon', 1, 'prov-1', 'gpt-5', 'ev-shared',
             'th-shared', 'run-shared', 'checklist', 'note', 'Weak note on canon', '2026-11-27T12:20:00.000Z'),
            ('rec-padded', 1, 'prov-1', 'gpt-5', 'ev-shared',
             'th-shared', 'run-shared', 'verify', 'fail', 'Authoritative fail on padded', '2026-11-27T12:19:00.000Z'),
            ('rec-padded', 1, 'prov-1', 'gpt-5', 'ev-padded-only',
             'th-padded-only', 'run-padded-only', 'verify', 'pass', 'Unique pass on padded', '2026-11-27T12:21:00.000Z'),
            ('rec-canon', 1, 'prov-1', 'gpt-5', 'ev-canon-only',
             'th-canon-only', 'run-canon-only', 'verify', 'pass', 'Unique pass on canon', '2026-11-27T12:18:00.000Z')
        `;

        // Unfiltered list, filtered lists, and origin lookup must all agree on one canonical winner.
        const warnings: unknown[] = [];
        const captureLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });

        const unfiltered = yield* repo
          .listRecords()
          .pipe(Effect.provide(Logger.layer([captureLogger], { mergeWithExisting: false })));
        assert.deepEqual(unfiltered.map((r) => r.recordId).toSorted(), [
          "rec-ancestor",
          "rec-canon",
          "rec-child",
          "rec-ret-canon",
        ]);
        assert.isAbove(warnings.length, 0);

        const filteredByProject = yield* repo.listRecords({ projectIds: [proj] });
        assert.deepEqual(filteredByProject.map((r) => r.recordId).toSorted(), [
          "rec-ancestor",
          "rec-canon",
          "rec-child",
          "rec-ret-canon",
        ]);

        // Shadowed active loser must NEVER leak when the canonical winner is retired.
        const filteredActive = yield* repo.listRecords({
          projectIds: [proj],
          statuses: ["active"],
        });
        assert.deepEqual(filteredActive.map((r) => r.recordId).toSorted(), [
          "rec-canon",
          "rec-child",
        ]);

        const byCanonOrigin = yield* repo.getRecordByOriginProjectLesson({
          originProjectId: proj,
          lessonId: "lesson-col",
        });
        assert.isTrue(Option.isSome(byCanonOrigin));
        if (Option.isSome(byCanonOrigin)) {
          assert.equal(byCanonOrigin.value.recordId, "rec-canon");
        }

        const byPaddedOrigin = yield* repo.getRecordByOriginProjectLesson({
          originProjectId: paddedOrigin as ProjectId,
          lessonId: "lesson-col",
        });
        assert.isTrue(Option.isSome(byPaddedOrigin));
        if (Option.isSome(byPaddedOrigin)) {
          assert.equal(byPaddedOrigin.value.recordId, "rec-canon");
        }

        const diagsBefore = yield* repo.listMalformedIdentityRows();
        assert.deepEqual(
          diagsBefore
            .filter((d) => d.reasons.includes("duplicate_origin_project_lesson"))
            .map((d) => d.recordId)
            .toSorted(),
          ["rec-padded", "rec-ret-padded"],
        );

        // Ordinary CAS update on the canonical winner must repair the pre-existing collision atomically.
        const updated = yield* repo.updateRecordCas({
          recordId: "rec-canon",
          expectedRevision: 1,
          contentHash: "hash-canon-v2",
          updatedAt: "2026-11-27T12:30:00.000Z",
        });
        assert.equal(updated.status, "updated");
        if (updated.status === "updated") {
          assert.equal(updated.record.revision, 2);
          assert.equal(updated.record.contentHash, "hash-canon-v2");
          assert.equal(updated.record.supersedesId, "rec-ancestor");
        }

        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-padded")));
        const childAfter = yield* repo.getRecordById("rec-child");
        assert.isTrue(Option.isSome(childAfter));
        if (Option.isSome(childAfter)) {
          assert.equal(childAfter.value.supersedesId, "rec-canon");
        }

        // Evidence from both rows is preserved and merged with authoritative verdict precedence.
        const mergedStats = yield* repo.getModelStats({ recordId: "rec-canon", revision: 1 });
        assert.equal(mergedStats.length, 1);
        assert.equal(mergedStats[0]?.injections, 3);
        assert.equal(mergedStats[0]?.passes, 2);
        assert.equal(mergedStats[0]?.fails, 1);

        const mergedOutcomes = yield* repo.listOutcomes({ recordId: "rec-canon", revision: 1 });
        const sharedOutcome = mergedOutcomes.find((o) => o.evidenceKey === "ev-shared");
        assert.isDefined(sharedOutcome);
        assert.equal(sharedOutcome?.source, "verify");
        assert.equal(sharedOutcome?.result, "fail");
        assert.deepEqual(mergedOutcomes.map((o) => o.evidenceKey).toSorted(), [
          "ev-canon-only",
          "ev-padded-only",
          "ev-shared",
        ]);

        // Re-parented lineage preserves earlier-fail -> adapted transfer status on rec-child.
        yield* repo.recordOutcome({
          recordId: "rec-child",
          revision: 1,
          providerInstanceId: providerInstanceId("prov-1"),
          model: "gpt-5",
          evidenceKey: "ev-child-pass",
          threadId: threadId("th-child"),
          runId: runId("run-child"),
          source: "verify",
          result: "pass",
          summary: "Adapted after re-parented ancestor fail",
          observedAt: "2026-11-27T12:35:00.000Z",
        });
        const childStats = yield* repo.getModelStats({ recordId: "rec-child", revision: 1 });
        assert.equal(childStats[0]?.transferStatus, "adapted");

        // Explicit repair handles the second colliding pair and is idempotent on replay.
        const repaired = yield* repo.repairOriginProjectLessonCollisions();
        assert.equal(repaired.length, 1);
        assert.equal(repaired[0]?.winnerRecordId, "rec-ret-canon");
        assert.deepEqual(repaired[0]?.removedRecordIds, ["rec-ret-padded"]);
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-ret-padded")));
        assert.deepEqual(yield* repo.repairOriginProjectLessonCollisions(), []);
        assert.deepEqual(yield* repo.listMalformedIdentityRows(), []);

        // Seed a fresh collision immediately before replay insert so replay repair is genuinely exercised.
        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-replay-canon', 'lesson-replay-col', 'p', 'p', 'project', 'active',
             NULL, 1, 'hash-replay-canon', NULL, NULL, 'req-replay-1', '2026-11-27T12:38:00.000Z'),
            ('rec-replay-padded', 'lesson-replay-col', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             NULL, 1, 'hash-replay-padded', NULL, NULL, NULL, '2026-11-27T12:37:00.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-rep-canon', 'run-rep-canon', 'prov-1', 'gpt-5', 'rec-replay-canon', 1, '2026-11-27T12:38:10.000Z'),
            ('th-rep-padded', 'run-rep-padded', 'prov-1', 'gpt-5', 'rec-replay-padded', 1, '2026-11-27T12:37:10.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-replay-padded', 1, 'prov-1', 'gpt-5', 'ev-rep-padded',
             'th-rep-padded', 'run-rep-padded', 'verify', 'pass', 'Transferred on insert replay', '2026-11-27T12:37:20.000Z')
        `;

        // Replay insert with padded origin must trigger repair, return the canonical winner,
        // transfer loser evidence, and remove the padded loser row.
        const replayInsert = yield* repo.insertRecord({
          recordId: "rec-replay-dup",
          lessonId: "lesson-replay-col",
          originProjectId: paddedOrigin as ProjectId,
          projectId: proj,
          scope: "project",
          status: "active",
          contentHash: "hash-replay",
          payloadJson: null,
          lastRequestId: "req-replay-1",
          updatedAt: "2026-11-27T12:40:00.000Z",
        });
        assert.equal(replayInsert.status, "already_exists");
        if (replayInsert.status === "already_exists") {
          assert.equal(replayInsert.existing.recordId, "rec-replay-canon");
          assert.equal(replayInsert.existing.lastRequestId, "req-replay-1");
        }
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-replay-padded")));
        const replayStats = yield* repo.getModelStats({
          recordId: "rec-replay-canon",
          revision: 1,
        });
        assert.equal(replayStats.length, 1);
        assert.equal(replayStats[0]?.injections, 2);
        assert.equal(replayStats[0]?.passes, 1);
        const replayOutcomes = yield* repo.listOutcomes({
          recordId: "rec-replay-canon",
          revision: 1,
        });
        assert.deepEqual(
          replayOutcomes.map((o) => o.evidenceKey),
          ["ev-rep-padded"],
        );
        assert.deepEqual(yield* repo.listMalformedIdentityRows(), []);

        // Moving an unrelated record onto an occupied (originProjectId, lessonId) must still fail.
        const genuineConflict = yield* Effect.exit(
          repo.updateRecordCas({
            recordId: "rec-child",
            expectedRevision: 1,
            lessonId: "lesson-col",
            updatedAt: "2026-11-27T12:45:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(genuineConflict));
      }),
  );

  it.effect(
    "preserves literal unpaired UTF-16 surrogates in payloadJson and pendingJson alongside genuine U+FFFD across insert, update, supersede, and CAS retry",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const proj = projectId("proj-json-surr");
        const hi = String.fromCharCode(0xd800);
        const lo = String.fromCharCode(0xdc00);
        const emoji = "\uD83D\uDE00";
        const fffd = "\uFFFD";

        const rawPayloadA = `{"text":"a${hi}${emoji}${lo}b","rep":"${fffd}"}`;
        const rawPendingA = `{"op":"stage","k":"${hi}","rep":"${fffd}"}`;
        const rawPayloadB = `{"text":"a${fffd}${emoji}${fffd}b","rep":"${fffd}"}`;
        const rawPendingB = `{"op":"stage","k":"${fffd}","rep":"${fffd}"}`;

        const insA = yield* repo.insertRecord({
          recordId: "rec-json-surr-a",
          lessonId: "lesson-json-surr-a",
          originProjectId: proj,
          projectId: proj,
          scope: "project",
          status: "active",
          contentHash: "hash-json-a1",
          payloadJson: rawPayloadA,
          pendingJson: rawPendingA,
          updatedAt: "2026-11-27T13:00:00.000Z",
        });
        assert.equal(insA.status, "inserted");

        const insB = yield* repo.insertRecord({
          recordId: "rec-json-surr-b",
          lessonId: "lesson-json-surr-b",
          originProjectId: proj,
          projectId: proj,
          scope: "project",
          status: "active",
          contentHash: "hash-json-b1",
          payloadJson: rawPayloadB,
          pendingJson: rawPendingB,
          updatedAt: "2026-11-27T13:00:01.000Z",
        });
        assert.equal(insB.status, "inserted");

        const loadedA = yield* repo.getRecordById("rec-json-surr-a");
        const loadedB = yield* repo.getRecordById("rec-json-surr-b");
        assert.isTrue(Option.isSome(loadedA) && Option.isSome(loadedB));
        if (Option.isSome(loadedA) && Option.isSome(loadedB)) {
          assert.notEqual(loadedA.value.payloadJson, loadedB.value.payloadJson);
          assert.notEqual(loadedA.value.pendingJson, loadedB.value.pendingJson);
          const parsedPayloadA = JSON.parse(loadedA.value.payloadJson!) as {
            text: string;
            rep: string;
          };
          const parsedPendingA = JSON.parse(loadedA.value.pendingJson!) as {
            op: string;
            k: string;
            rep: string;
          };
          const parsedPayloadB = JSON.parse(loadedB.value.payloadJson!) as {
            text: string;
            rep: string;
          };
          assert.equal(parsedPayloadA.text, `a${hi}${emoji}${lo}b`);
          assert.equal(parsedPayloadA.text.charCodeAt(1), 0xd800);
          assert.equal(parsedPayloadA.rep, fffd);
          assert.equal(parsedPendingA.k.charCodeAt(0), 0xd800);
          assert.equal(parsedPayloadB.text, `a${fffd}${emoji}${fffd}b`);
          assert.equal(parsedPayloadB.text.charCodeAt(1), 0xfffd);
        }

        // Genuine U+FFFD expectedPendingJson must NOT match literal U+D800 pendingJson.
        const wrongPending = yield* repo.updateRecordCas({
          recordId: "rec-json-surr-a",
          expectedRevision: 1,
          expectedPendingJson: rawPendingB,
          contentHash: "hash-wrong",
          updatedAt: "2026-11-27T13:01:00.000Z",
        });
        assert.equal(wrongPending.status, "pending_conflict");

        // Retrying with the original literal-surrogate expectedPendingJson must succeed.
        const updatedPayloadA = `{"text":"v2-${lo}${hi}","rep":"${fffd}"}`;
        const updatedPendingA = `{"op":"retry","k":"${lo}","hi":"${hi}"}`;
        const updatedA = yield* repo.updateRecordCas({
          recordId: "rec-json-surr-a",
          expectedRevision: 1,
          expectedPendingJson: rawPendingA,
          contentHash: "hash-json-a2",
          payloadJson: updatedPayloadA,
          pendingJson: updatedPendingA,
          updatedAt: "2026-11-27T13:02:00.000Z",
        });
        assert.equal(updatedA.status, "updated");
        if (updatedA.status === "updated") {
          const parsedPay = JSON.parse(updatedA.record.payloadJson!) as { text: string };
          const parsedPend = JSON.parse(updatedA.record.pendingJson!) as { k: string; hi: string };
          assert.equal(parsedPay.text, `v2-${lo}${hi}`);
          assert.equal(parsedPend.k.charCodeAt(0), 0xdc00);
          assert.equal(parsedPend.hi.charCodeAt(0), 0xd800);
        }

        // Supersede CAS with wrong U+FFFD expectedPendingJson conflicts; original literal surrogate succeeds.
        const wrongSup = yield* repo.supersedeRecordCas({
          supersededId: "rec-json-surr-a",
          expectedRevision: 2,
          expectedPendingJson: `{"op":"retry","k":"${fffd}","hi":"${fffd}"}`,
          updatedAt: "2026-11-27T13:03:00.000Z",
          replacement: {
            recordId: "rec-json-surr-a-v2",
            lessonId: "lesson-json-surr-a-v2",
            originProjectId: proj,
            projectId: proj,
            scope: "project",
            status: "active",
            contentHash: "hash-json-rep-wrong",
            payloadJson: rawPayloadA,
            pendingJson: rawPendingA,
            updatedAt: "2026-11-27T13:03:00.000Z",
          },
        });
        assert.equal(wrongSup.status, "pending_conflict");

        const supPending = `{"op":"superseded","k":"${hi}"}`;
        const repPayload = `{"text":"rep-${hi}","rep":"${fffd}"}`;
        const repPending = `{"op":"new","k":"${lo}"}`;
        const superseded = yield* repo.supersedeRecordCas({
          supersededId: "rec-json-surr-a",
          expectedRevision: 2,
          expectedPendingJson: updatedPendingA,
          supersededPendingJson: supPending,
          updatedAt: "2026-11-27T13:04:00.000Z",
          replacement: {
            recordId: "rec-json-surr-a-v2",
            lessonId: "lesson-json-surr-a-v2",
            originProjectId: proj,
            projectId: proj,
            scope: "project",
            status: "active",
            contentHash: "hash-json-rep",
            payloadJson: repPayload,
            pendingJson: repPending,
            updatedAt: "2026-11-27T13:04:00.000Z",
          },
        });
        assert.equal(superseded.status, "superseded");
        if (superseded.status === "superseded") {
          const parsedSupPend = JSON.parse(superseded.superseded.pendingJson!) as { k: string };
          const parsedRepPay = JSON.parse(superseded.replacement.payloadJson!) as {
            text: string;
            rep: string;
          };
          const parsedRepPend = JSON.parse(superseded.replacement.pendingJson!) as { k: string };
          assert.equal(parsedSupPend.k.charCodeAt(0), 0xd800);
          assert.equal(parsedRepPay.text, `rep-${hi}`);
          assert.equal(parsedRepPay.rep, fffd);
          assert.equal(parsedRepPend.k.charCodeAt(0), 0xdc00);
        }

        // Invalid JSON with backslash before literal lone surrogate must still be rejected.
        const invalidJson = `"\\${hi}"`;
        const badInsert = yield* Effect.exit(
          repo.insertRecord({
            recordId: "rec-json-surr-bad",
            lessonId: "lesson-json-surr-bad",
            originProjectId: proj,
            projectId: proj,
            scope: "project",
            status: "active",
            contentHash: "hash-bad",
            payloadJson: invalidJson,
            updatedAt: "2026-11-27T13:05:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(badInsert));
      }),
  );
});

it.live(
  "reads model statistics inside a single snapshot transaction even when a writer commits between component queries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "sim-mem-snap-" });
        const dbPath = path.join(tmpDir, "state.sqlite");
        let externalWriter: NodeSqlite.DatabaseSync | undefined;

        try {
          let onAfterInjections: (() => void) | undefined;
          let onAfterRecordLookup: (() => void) | undefined;

          const baseSqliteLayer = Layer.provideMerge(
            Layer.effectDiscard(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`PRAGMA journal_mode = WAL;`;
                yield* sql`PRAGMA busy_timeout = 5000;`;
                yield* sql`PRAGMA foreign_keys = ON;`;
                yield* runMigrations();
              }),
            ),
            NodeSqliteClient.layer({
              filename: dbPath,
              readerWorker: true,
              writerWorker: true,
            }),
          );

          const interceptedSqlLayer = Layer.effect(
            SqlClient.SqlClient,
            Effect.gen(function* () {
              const realSql = yield* SqlClient.SqlClient;
              return new Proxy(realSql, {
                apply(target, thisArg, args) {
                  const statement = Reflect.apply(target, thisArg, args);
                  const firstArg = args[0];
                  if (Array.isArray(firstArg)) {
                    const template = firstArg.join(" ");
                    if (template.includes("FROM sim_memory_injections")) {
                      return statement.pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            const hook = onAfterInjections;
                            onAfterInjections = undefined;
                            hook?.();
                          }),
                        ),
                      );
                    }
                    if (
                      template.includes("FROM sim_memory_records") &&
                      template.includes("WHERE record_id =")
                    ) {
                      return statement.pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            const hook = onAfterRecordLookup;
                            onAfterRecordLookup = undefined;
                            hook?.();
                          }),
                        ),
                      );
                    }
                  }
                  return statement;
                },
              });
            }),
          ).pipe(Layer.provide(baseSqliteLayer));

          const repoLayer = SimMemoryRepository.layer.pipe(Layer.provideMerge(interceptedSqlLayer));

          yield* Effect.gen(function* () {
            const repo = yield* SimMemoryRepository.SimMemoryRepository;
            const proj = projectId("proj-snap");

            const inserted = yield* repo.insertRecord({
              recordId: "rec-snap",
              lessonId: "lesson-snap",
              originProjectId: proj,
              projectId: proj,
              scope: "project",
              status: "active",
              contentHash: "hash-snap-1",
              payloadJson: null,
              updatedAt: "2026-11-27T14:00:00.000Z",
            });
            assert.equal(inserted.status, "inserted");

            externalWriter = new NodeSqlite.DatabaseSync(dbPath);
            externalWriter.exec("PRAGMA busy_timeout = 5000;");
            externalWriter.exec("PRAGMA foreign_keys = ON;");

            // 1) Commit (1 injection + 1 pass) right between the injections query and outcomes query.
            let interleaveCount = 0;
            onAfterInjections = () => {
              interleaveCount += 1;
              externalWriter!.exec(`
              BEGIN IMMEDIATE;
              INSERT INTO sim_memory_injections (
                thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
              ) VALUES (
                'th-snap-1', 'run-snap-1', 'prov-snap', 'gpt-5', 'rec-snap', 1, '2026-11-27T14:01:00.000Z'
              );
              INSERT INTO sim_memory_model_outcomes (
                record_id, revision, provider_instance_id, model, evidence_key,
                thread_id, run_id, source, result, summary, observed_at
              ) VALUES (
                'rec-snap', 1, 'prov-snap', 'gpt-5', 'ev-snap-1',
                'th-snap-1', 'run-snap-1', 'verify', 'pass', 'Committed atomically', '2026-11-27T14:01:01.000Z'
              );
              COMMIT;
            `);
            };

            const tornCheck = yield* repo.getModelStats({ recordId: "rec-snap", revision: 1 });
            assert.equal(interleaveCount, 1);
            // Must see pre-commit snapshot (empty), never torn (0 injections, 1 pass).
            assert.deepEqual(tornCheck, []);

            // Subsequent call sees the post-commit snapshot (1 injection, 1 pass).
            const postCommit = yield* repo.getModelStats({ recordId: "rec-snap", revision: 1 });
            assert.equal(postCommit.length, 1);
            assert.equal(postCommit[0]?.injections, 1);
            assert.equal(postCommit[0]?.passes, 1);

            // 2) Same snapshot guarantee for getModelStatsWithDiagnostics across revision resolution + stats.
            let revInterleaveCount = 0;
            onAfterRecordLookup = () => {
              revInterleaveCount += 1;
              externalWriter!.exec(`
              BEGIN IMMEDIATE;
              INSERT INTO sim_memory_injections (
                thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
              ) VALUES (
                'th-snap-2', 'run-snap-2', 'prov-snap', 'gpt-5', 'rec-snap', 1, '2026-11-27T14:02:00.000Z'
              );
              INSERT INTO sim_memory_model_outcomes (
                record_id, revision, provider_instance_id, model, evidence_key,
                thread_id, run_id, source, result, summary, observed_at
              ) VALUES (
                'rec-snap', 1, 'prov-snap', 'gpt-5', 'ev-snap-2',
                'th-snap-2', 'run-snap-2', 'verify', 'fail', 'Second atomic commit', '2026-11-27T14:02:01.000Z'
              );
              COMMIT;
            `);
            };

            const snapWithDiag = yield* repo.getModelStatsWithDiagnostics({ recordId: "rec-snap" });
            assert.equal(revInterleaveCount, 1);
            assert.equal(snapWithDiag.stats.length, 1);
            assert.equal(snapWithDiag.stats[0]?.injections, 1);
            assert.equal(snapWithDiag.stats[0]?.passes, 1);
            assert.equal(snapWithDiag.stats[0]?.fails, 0);

            // 3) Same snapshot guarantee for getModelStatsForRecords and listRevisionModelStats.
            let batchInterleaveCount = 0;
            onAfterInjections = () => {
              batchInterleaveCount += 1;
              externalWriter!.exec(`
              BEGIN IMMEDIATE;
              INSERT INTO sim_memory_injections (
                thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
              ) VALUES (
                'th-snap-3', 'run-snap-3', 'prov-snap', 'gpt-5', 'rec-snap', 1, '2026-11-27T14:03:00.000Z'
              );
              INSERT INTO sim_memory_model_outcomes (
                record_id, revision, provider_instance_id, model, evidence_key,
                thread_id, run_id, source, result, summary, observed_at
              ) VALUES (
                'rec-snap', 1, 'prov-snap', 'gpt-5', 'ev-snap-3',
                'th-snap-3', 'run-snap-3', 'verify', 'pass', 'Third atomic commit', '2026-11-27T14:03:01.000Z'
              );
              COMMIT;
            `);
            };

            const batchStats = yield* repo.getModelStatsForRecords([
              { recordId: "rec-snap", revision: 1 },
            ]);
            assert.equal(batchInterleaveCount, 1);
            const batchEntry = batchStats.get("rec-snap")?.get(1) ?? [];
            assert.equal(batchEntry[0]?.injections, 2);
            assert.equal(batchEntry[0]?.passes, 1);
            assert.equal(batchEntry[0]?.fails, 1);

            let revListInterleaveCount = 0;
            onAfterInjections = () => {
              revListInterleaveCount += 1;
              externalWriter!.exec(`
              BEGIN IMMEDIATE;
              INSERT INTO sim_memory_injections (
                thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
              ) VALUES (
                'th-snap-4', 'run-snap-4', 'prov-snap', 'gpt-5', 'rec-snap', 2, '2026-11-27T14:04:00.000Z'
              );
              INSERT INTO sim_memory_model_outcomes (
                record_id, revision, provider_instance_id, model, evidence_key,
                thread_id, run_id, source, result, summary, observed_at
              ) VALUES (
                'rec-snap', 2, 'prov-snap', 'gpt-5', 'ev-snap-4',
                'th-snap-4', 'run-snap-4', 'verify', 'pass', 'Rev 2 atomic commit', '2026-11-27T14:04:01.000Z'
              );
              COMMIT;
            `);
            };

            const revStats = yield* repo.listRevisionModelStats("rec-snap");
            assert.equal(revListInterleaveCount, 1);
            // Snapshot predates rev-2 commit, so only revision 1 is visible.
            assert.deepEqual(
              revStats.map((r) => r.revision),
              [1],
            );
            assert.equal(revStats[0]?.stats[0]?.injections, 3);
            assert.equal(revStats[0]?.stats[0]?.passes, 2);
            assert.equal(revStats[0]?.stats[0]?.fails, 1);

            const revStatsAfter = yield* repo.listRevisionModelStats("rec-snap");
            assert.deepEqual(
              revStatsAfter.map((r) => r.revision),
              [1, 2],
            );
            assert.equal(revStatsAfter[1]?.stats[0]?.injections, 1);
            assert.equal(revStatsAfter[1]?.stats[0]?.passes, 1);
          }).pipe(Effect.provide(repoLayer));
        } finally {
          externalWriter?.close();
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.layer(makeTestLayer())("SimMemoryRepository round 10 regressions", (it) => {
  it.effect(
    "prevents lineage cycles when collision repair traverses external surviving ancestors",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const paddedOrigin = "\u00a0p\t";

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            -- Fixture A: winner -> X -> paddedLoser (initially acyclic), plus unrelated child -> paddedLoser
            ('rec-cyc-a-padded', 'lesson-cyc-a', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             NULL, 1, 'hash-cyc-a-pad', NULL, NULL, NULL, '2026-11-27T15:00:00.000Z'),
            ('rec-cyc-a-x', 'lesson-cyc-a-x', 'p', 'p', 'project', 'superseded',
             'rec-cyc-a-padded', 1, 'hash-cyc-a-x', NULL, NULL, NULL, '2026-11-27T15:01:00.000Z'),
            ('rec-cyc-a-canon', 'lesson-cyc-a', 'p', 'p', 'project', 'active',
             'rec-cyc-a-x', 1, 'hash-cyc-a-can', NULL, NULL, NULL, '2026-11-27T15:02:00.000Z'),
            ('rec-cyc-a-other', 'lesson-cyc-a-other', 'p', 'p', 'project', 'active',
             'rec-cyc-a-padded', 1, 'hash-cyc-a-other', NULL, NULL, NULL, '2026-11-27T15:03:00.000Z'),

            -- Fixture B: winner -> X -> paddedLoser -> G (initially acyclic)
            ('rec-cyc-b-g', 'lesson-cyc-b-g', 'p', 'p', 'project', 'superseded',
             NULL, 1, 'hash-cyc-b-g', NULL, NULL, NULL, '2026-11-27T15:04:00.000Z'),
            ('rec-cyc-b-padded', 'lesson-cyc-b', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             'rec-cyc-b-g', 1, 'hash-cyc-b-pad', NULL, NULL, NULL, '2026-11-27T15:05:00.000Z'),
            ('rec-cyc-b-x', 'lesson-cyc-b-x', 'p', 'p', 'project', 'superseded',
             'rec-cyc-b-padded', 1, 'hash-cyc-b-x', NULL, NULL, NULL, '2026-11-27T15:06:00.000Z'),
            ('rec-cyc-b-canon', 'lesson-cyc-b', 'p', 'p', 'project', 'active',
             'rec-cyc-b-x', 1, 'hash-cyc-b-can', NULL, NULL, NULL, '2026-11-27T15:07:00.000Z'),

            -- Fixture C: paddedLoser -> X -> winner (winner.supersedes_id = NULL, must not inherit X)
            ('rec-cyc-c-canon', 'lesson-cyc-c', 'p', 'p', 'project', 'active',
             NULL, 1, 'hash-cyc-c-can', NULL, NULL, NULL, '2026-11-27T15:08:00.000Z'),
            ('rec-cyc-c-x', 'lesson-cyc-c-x', 'p', 'p', 'project', 'active',
             'rec-cyc-c-canon', 1, 'hash-cyc-c-x', NULL, NULL, NULL, '2026-11-27T15:09:00.000Z'),
            ('rec-cyc-c-padded', 'lesson-cyc-c', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             'rec-cyc-c-x', 1, 'hash-cyc-c-pad', NULL, NULL, NULL, '2026-11-27T15:10:00.000Z')
        `;

        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-cyc-a', 'run-cyc-a', 'prov-cyc', 'gpt-5', 'rec-cyc-a-padded', 1, '2026-11-27T15:11:00.000Z'),
            ('th-cyc-b', 'run-cyc-b', 'prov-cyc', 'gpt-5', 'rec-cyc-b-padded', 1, '2026-11-27T15:12:00.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-cyc-a-padded', 1, 'prov-cyc', 'gpt-5', 'ev-cyc-a',
             'th-cyc-a', 'run-cyc-a', 'verify', 'pass', 'Preserved evidence A', '2026-11-27T15:11:10.000Z'),
            ('rec-cyc-b-padded', 1, 'prov-cyc', 'gpt-5', 'ev-cyc-b',
             'th-cyc-b', 'run-cyc-b', 'verify', 'pass', 'Preserved evidence B', '2026-11-27T15:12:10.000Z')
        `;

        const repaired = yield* repo.repairOriginProjectLessonCollisions();
        assert.equal(repaired.length, 3);

        // Fixture A: winner -> X -> NULL, unrelated child -> winner, loser removed, evidence preserved.
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-cyc-a-padded")));
        const aCanon = yield* repo.getRecordById("rec-cyc-a-canon");
        const aX = yield* repo.getRecordById("rec-cyc-a-x");
        const aOther = yield* repo.getRecordById("rec-cyc-a-other");
        assert.isTrue(Option.isSome(aCanon) && Option.isSome(aX) && Option.isSome(aOther));
        if (Option.isSome(aCanon) && Option.isSome(aX) && Option.isSome(aOther)) {
          assert.equal(aCanon.value.supersedesId, "rec-cyc-a-x");
          assert.equal(aX.value.supersedesId, null);
          assert.equal(aOther.value.supersedesId, "rec-cyc-a-canon");
        }
        const aStats = yield* repo.getModelStats({ recordId: "rec-cyc-a-canon", revision: 1 });
        assert.equal(aStats.length, 1);
        assert.equal(aStats[0]?.injections, 1);
        assert.equal(aStats[0]?.passes, 1);

        // Fixture B: winner -> X -> G -> NULL, loser removed, evidence preserved.
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-cyc-b-padded")));
        const bCanon = yield* repo.getRecordById("rec-cyc-b-canon");
        const bX = yield* repo.getRecordById("rec-cyc-b-x");
        const bG = yield* repo.getRecordById("rec-cyc-b-g");
        assert.isTrue(Option.isSome(bCanon) && Option.isSome(bX) && Option.isSome(bG));
        if (Option.isSome(bCanon) && Option.isSome(bX) && Option.isSome(bG)) {
          assert.equal(bCanon.value.supersedesId, "rec-cyc-b-x");
          assert.equal(bX.value.supersedesId, "rec-cyc-b-g");
          assert.equal(bG.value.supersedesId, null);
        }
        const bStats = yield* repo.getModelStats({ recordId: "rec-cyc-b-canon", revision: 1 });
        assert.equal(bStats.length, 1);
        assert.equal(bStats[0]?.injections, 1);
        assert.equal(bStats[0]?.passes, 1);

        // Fixture C: X -> winner -> NULL (winner did not inherit X), loser removed.
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-cyc-c-padded")));
        const cCanon = yield* repo.getRecordById("rec-cyc-c-canon");
        const cX = yield* repo.getRecordById("rec-cyc-c-x");
        assert.isTrue(Option.isSome(cCanon) && Option.isSome(cX));
        if (Option.isSome(cCanon) && Option.isSome(cX)) {
          assert.equal(cCanon.value.supersedesId, null);
          assert.equal(cX.value.supersedesId, "rec-cyc-c-canon");
        }
        assert.deepEqual(yield* repo.listMalformedIdentityRows(), []);
      }),
  );

  it.effect(
    "reloads each collision group fresh during bulk repair when collision groups share lineage",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const paddedOrigin = "\u00a0p\t";

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            -- Group A repairs before Group B (lesson-bulk-a < lesson-bulk-b)
            ('rec-bulk-a-canon', 'lesson-bulk-a', 'p', 'p', 'project', 'active',
             NULL, 1, 'hash-bulk-a-can', NULL, NULL, NULL, '2026-11-27T15:20:00.000Z'),
            ('rec-bulk-a-padded', 'lesson-bulk-a', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             NULL, 1, 'hash-bulk-a-pad', NULL, NULL, NULL, '2026-11-27T15:19:00.000Z'),
            -- Group B loser supersedes Group A loser; Group B winner has NULL supersedes_id
            ('rec-bulk-b-canon', 'lesson-bulk-b', 'p', 'p', 'project', 'active',
             NULL, 1, 'hash-bulk-b-can', NULL, NULL, NULL, '2026-11-27T15:22:00.000Z'),
            ('rec-bulk-b-padded', 'lesson-bulk-b', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             'rec-bulk-a-padded', 1, 'hash-bulk-b-pad', NULL, NULL, NULL, '2026-11-27T15:21:00.000Z')
        `;

        const repaired = yield* repo.repairOriginProjectLessonCollisions();
        assert.equal(repaired.length, 2);
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-bulk-a-padded")));
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-bulk-b-padded")));

        const aCanon = yield* repo.getRecordById("rec-bulk-a-canon");
        const bCanon = yield* repo.getRecordById("rec-bulk-b-canon");
        assert.isTrue(Option.isSome(aCanon) && Option.isSome(bCanon));
        if (Option.isSome(aCanon) && Option.isSome(bCanon)) {
          assert.equal(aCanon.value.supersedesId, null);
          assert.equal(bCanon.value.supersedesId, "rec-bulk-a-canon");
        }
        assert.deepEqual(yield* repo.listMalformedIdentityRows(), []);
      }),
  );

  it.effect(
    "rejects supersedeRecordCas targeting a shadowed collision loser without mutating either row",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const proj = projectId("p");
        const paddedOrigin = "\u00a0p\t";

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-sup-canon', 'lesson-sup-col', 'p', 'p', 'project', 'retired',
             NULL, 1, 'hash-sup-can', NULL, NULL, NULL, '2026-11-27T15:30:00.000Z'),
            ('rec-sup-padded', 'lesson-sup-col', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             NULL, 1, 'hash-sup-pad', NULL, NULL, NULL, '2026-11-27T15:29:00.000Z')
        `;

        const attempt = yield* Effect.exit(
          repo.supersedeRecordCas({
            supersededId: "rec-sup-padded",
            expectedRevision: 1,
            replacement: {
              recordId: "rec-sup-replacement",
              lessonId: "lesson-sup-replacement",
              originProjectId: proj,
              projectId: proj,
              scope: "project",
              status: "active",
              contentHash: "hash-sup-repl",
              payloadJson: null,
              updatedAt: "2026-11-27T15:31:00.000Z",
            },
            updatedAt: "2026-11-27T15:31:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(attempt));
        if (Exit.isFailure(attempt)) {
          const failure = Cause.squash(attempt.cause);
          assert.isTrue(
            typeof failure === "object" &&
              failure !== null &&
              "_tag" in failure &&
              failure._tag === "PersistenceSqlError",
          );
        }

        const canonAfter = yield* repo.getRecordById("rec-sup-canon");
        const paddedAfter = yield* repo.getRecordById("rec-sup-padded");
        const replAfter = yield* repo.getRecordById("rec-sup-replacement");
        assert.isTrue(Option.isSome(canonAfter) && Option.isSome(paddedAfter));
        if (Option.isSome(canonAfter) && Option.isSome(paddedAfter)) {
          assert.equal(canonAfter.value.status, "retired");
          assert.equal(canonAfter.value.revision, 1);
          assert.equal(paddedAfter.value.status, "active");
          assert.equal(paddedAfter.value.revision, 1);
        }
        assert.isTrue(Option.isNone(replAfter));
      }),
  );

  it.effect(
    "rejects updateRecordCas that would introduce a 2-record or 3-record lineage cycle",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;

        yield* repo.insertRecord({
          recordId: "rec-cas-cyc-a",
          lessonId: "lesson-cas-cyc-a",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "superseded",
          contentHash: "hash-cas-cyc-a",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T16:00:00.000Z",
        });
        yield* repo.insertRecord({
          recordId: "rec-cas-cyc-b",
          lessonId: "lesson-cas-cyc-b",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "superseded",
          supersedesId: "rec-cas-cyc-a",
          contentHash: "hash-cas-cyc-b",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T16:00:01.000Z",
        });
        yield* repo.insertRecord({
          recordId: "rec-cas-cyc-c",
          lessonId: "lesson-cas-cyc-c",
          originProjectId: null,
          projectId: null,
          scope: "global",
          status: "active",
          supersedesId: "rec-cas-cyc-b",
          contentHash: "hash-cas-cyc-c",
          payloadJson: GLOBAL_PAYLOAD,
          updatedAt: "2026-11-27T16:00:02.000Z",
        });

        const twoHopAttempt = yield* Effect.exit(
          repo.updateRecordCas({
            recordId: "rec-cas-cyc-a",
            expectedRevision: 1,
            supersedesId: "rec-cas-cyc-b",
            updatedAt: "2026-11-27T16:01:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(twoHopAttempt));
        if (Exit.isFailure(twoHopAttempt)) {
          const failure = Cause.squash(twoHopAttempt.cause);
          assert.isTrue(
            typeof failure === "object" &&
              failure !== null &&
              "_tag" in failure &&
              failure._tag === "PersistenceSqlError",
          );
        }

        const threeHopAttempt = yield* Effect.exit(
          repo.updateRecordCas({
            recordId: "rec-cas-cyc-a",
            expectedRevision: 1,
            supersedesId: "rec-cas-cyc-c",
            updatedAt: "2026-11-27T16:01:05.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(threeHopAttempt));
        if (Exit.isFailure(threeHopAttempt)) {
          const failure = Cause.squash(threeHopAttempt.cause);
          assert.isTrue(
            typeof failure === "object" &&
              failure !== null &&
              "_tag" in failure &&
              failure._tag === "PersistenceSqlError",
          );
        }

        const recA = yield* repo.getRecordById("rec-cas-cyc-a");
        const recB = yield* repo.getRecordById("rec-cas-cyc-b");
        const recC = yield* repo.getRecordById("rec-cas-cyc-c");
        assert.isTrue(Option.isSome(recA) && Option.isSome(recB) && Option.isSome(recC));
        if (Option.isSome(recA) && Option.isSome(recB) && Option.isSome(recC)) {
          assert.equal(recA.value.supersedesId, null);
          assert.equal(recA.value.revision, 1);
          assert.equal(recB.value.supersedesId, "rec-cas-cyc-a");
          assert.equal(recB.value.revision, 1);
          assert.equal(recC.value.supersedesId, "rec-cas-cyc-b");
          assert.equal(recC.value.revision, 1);
        }
      }),
  );

  it.effect(
    "repairs winner collision group and rejects loser move when updateRecordCas changes lessonId",
    () =>
      Effect.gen(function* () {
        const repo = yield* SimMemoryRepository.SimMemoryRepository;
        const sql = yield* SqlClient.SqlClient;
        const proj = projectId("p");
        const paddedOrigin = "\u00a0p\t";

        // Group 1: canonical winner moved to an unused lessonId must repair and transfer loser evidence.
        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-move-win-canon', 'lesson-move-win-old', 'p', 'p', 'project', 'active',
             NULL, 1, 'hash-move-win-can', NULL, NULL, NULL, '2026-11-27T16:10:00.000Z'),
            ('rec-move-win-padded', 'lesson-move-win-old', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             NULL, 1, 'hash-move-win-pad', NULL, NULL, NULL, '2026-11-27T16:09:00.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-move-win', 'run-move-win', 'prov-move', 'gpt-5', 'rec-move-win-padded', 1, '2026-11-27T16:10:05.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-move-win-padded', 1, 'prov-move', 'gpt-5', 'ev-move-win',
             'th-move-win', 'run-move-win', 'verify', 'pass', 'Loser pass evidence', '2026-11-27T16:10:10.000Z')
        `;

        const winMove = yield* repo.updateRecordCas({
          recordId: "rec-move-win-canon",
          expectedRevision: 1,
          lessonId: "lesson-move-win-new",
          updatedAt: "2026-11-27T16:11:00.000Z",
        });
        assert.equal(winMove.status, "updated");
        if (winMove.status === "updated") {
          assert.equal(winMove.record.lessonId, "lesson-move-win-new");
          assert.equal(winMove.record.revision, 2);
        }

        // Shadowed loser must be removed and must not surface under the old lessonId.
        assert.isTrue(Option.isNone(yield* repo.getRecordById("rec-move-win-padded")));
        assert.isTrue(
          Option.isNone(
            yield* repo.getRecordByOriginProjectLesson({
              originProjectId: proj,
              lessonId: "lesson-move-win-old",
            }),
          ),
        );
        const movedWinner = yield* repo.getRecordByOriginProjectLesson({
          originProjectId: proj,
          lessonId: "lesson-move-win-new",
        });
        assert.isTrue(Option.isSome(movedWinner));
        if (Option.isSome(movedWinner)) {
          assert.equal(movedWinner.value.recordId, "rec-move-win-canon");
          assert.equal(movedWinner.value.revision, 2);
        }
        const winnerStats = yield* repo.getModelStats({
          recordId: "rec-move-win-canon",
          revision: 1,
        });
        assert.equal(winnerStats.length, 1);
        assert.equal(winnerStats[0]?.injections, 1);
        assert.equal(winnerStats[0]?.passes, 1);

        // Group 2: shadowed loser moved to an unused lessonId must be rejected and stay untouched.
        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES
            ('rec-move-lose-canon', 'lesson-move-lose-old', 'p', 'p', 'project', 'active',
             NULL, 1, 'hash-move-lose-can', NULL, NULL, NULL, '2026-11-27T16:12:00.000Z'),
            ('rec-move-lose-padded', 'lesson-move-lose-old', ${paddedOrigin}, ${paddedOrigin}, 'project', 'active',
             NULL, 1, 'hash-move-lose-pad', NULL, NULL, NULL, '2026-11-27T16:11:00.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES
            ('th-move-lose', 'run-move-lose', 'prov-move', 'gpt-5', 'rec-move-lose-padded', 1, '2026-11-27T16:12:05.000Z')
        `;
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-move-lose-padded', 1, 'prov-move', 'gpt-5', 'ev-move-lose',
             'th-move-lose', 'run-move-lose', 'verify', 'pass', 'Loser untouched evidence', '2026-11-27T16:12:10.000Z')
        `;

        const loseMove = yield* Effect.exit(
          repo.updateRecordCas({
            recordId: "rec-move-lose-padded",
            expectedRevision: 1,
            lessonId: "lesson-move-lose-new",
            updatedAt: "2026-11-27T16:13:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(loseMove));
        if (Exit.isFailure(loseMove)) {
          const failure = Cause.squash(loseMove.cause);
          assert.isTrue(
            typeof failure === "object" &&
              failure !== null &&
              "_tag" in failure &&
              failure._tag === "PersistenceSqlError",
          );
        }

        assert.isTrue(
          Option.isNone(
            yield* repo.getRecordByOriginProjectLesson({
              originProjectId: proj,
              lessonId: "lesson-move-lose-new",
            }),
          ),
        );
        const loseCanonAfter = yield* repo.getRecordById("rec-move-lose-canon");
        const losePaddedAfter = yield* repo.getRecordById("rec-move-lose-padded");
        assert.isTrue(Option.isSome(loseCanonAfter) && Option.isSome(losePaddedAfter));
        if (Option.isSome(loseCanonAfter) && Option.isSome(losePaddedAfter)) {
          assert.equal(loseCanonAfter.value.lessonId, "lesson-move-lose-old");
          assert.equal(loseCanonAfter.value.revision, 1);
          assert.equal(losePaddedAfter.value.lessonId, "lesson-move-lose-old");
          assert.equal(losePaddedAfter.value.revision, 1);
        }
        const loseStats = yield* repo.getModelStats({
          recordId: "rec-move-lose-padded",
          revision: 1,
        });
        assert.equal(loseStats.length, 1);
        assert.equal(loseStats[0]?.injections, 1);
        assert.equal(loseStats[0]?.passes, 1);
      }),
  );
});
