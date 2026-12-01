import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";

const EXPECTED_TABLES = [
  "sim_memory_injections",
  "sim_memory_model_outcomes",
  "sim_memory_records",
] as const;

const EXPECTED_INDEXES = [
  "sim_memory_injection_stats",
  "sim_memory_latest_outcome",
  "sim_memory_project_lesson",
  "sim_memory_scope",
] as const;

const listSchemaObjects = (type: "table" | "index") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly name: string }>`
      SELECT name
      FROM sqlite_master
      WHERE type = ${type} AND name LIKE 'sim_memory_%'
      ORDER BY name
    `;
    return rows.map((row) => row.name);
  });

const assertFails = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

describe("103_SimMemoryLedger", () => {
  it.effect(
    "upgrades a fresh database through 103 idempotently and creates tables and indexes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const applied = yield* runMigrations({ toMigrationInclusive: 103 });
        assert.deepStrictEqual(
          applied,
          migrationManifest.filter(([id]) => id <= 103),
        );
        assert.deepStrictEqual(applied.at(-1), [103, "SimMemoryLedger"]);

        assert.deepStrictEqual(yield* listSchemaObjects("table"), [...EXPECTED_TABLES]);
        assert.deepStrictEqual(yield* listSchemaObjects("index"), [...EXPECTED_INDEXES]);

        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 103 }), []);
        const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id = 103
      `;
        assert.deepStrictEqual(recorded, [{ migration_id: 103, name: "SimMemoryLedger" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades a real file-backed database from 102 to 103 while preserving existing rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "sim-memory-migration-" });
          const dbPath = path.join(tempDir, "statev2.sqlite");

          const withDb = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
            effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

          yield* withDb(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* runMigrations({ toMigrationInclusive: 102 });
              assert.deepStrictEqual(yield* listSchemaObjects("table"), []);

              yield* sql`
              INSERT INTO projection_projects (
                project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, deleted_at
              ) VALUES (
                'proj-1', 'Egress Code', '/repo/egress-code', '{"provider":"codex","model":"gpt-5"}', '[]',
                '2026-11-27T00:00:00.000Z', '2026-11-27T00:00:00.000Z', NULL
              )
            `;
              yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
              ) VALUES (
                'thread-1', 'proj-1', 'Existing thread', 'codex', 'full-access', 'default',
                NULL, '2026-11-27T00:00:00.000Z', '2026-11-27T00:00:00.000Z', NULL, NULL, '{"id":"thread-1"}'
              )
            `;
              yield* sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id, thread_id, ordinal, provider, status, requested_at, payload_json
              ) VALUES (
                'run-1', 'thread-1', 0, 'codex', 'completed', '2026-11-27T00:00:00.000Z', '{}'
              )
            `;
              yield* sql`
              INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
              ) VALUES (
                'item-1', 'thread-1', 'run-1', 1, 'assistant_message', 'completed',
                '2026-11-27T00:00:00.000Z', '{"text":"preserved"}'
              )
            `;
            }),
          );

          yield* withDb(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 103 }), [
                [103, "SimMemoryLedger"],
              ]);
              assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 103 }), []);

              assert.deepStrictEqual(yield* listSchemaObjects("table"), [...EXPECTED_TABLES]);
              assert.deepStrictEqual(yield* listSchemaObjects("index"), [...EXPECTED_INDEXES]);

              const projects = yield* sql<{
                readonly project_id: string;
                readonly title: string;
                readonly workspace_root: string;
              }>`
              SELECT project_id, title, workspace_root FROM projection_projects
            `;
              assert.deepStrictEqual(projects, [
                { project_id: "proj-1", title: "Egress Code", workspace_root: "/repo/egress-code" },
              ]);

              const threads = yield* sql<{
                readonly thread_id: string;
                readonly project_id: string;
                readonly title: string;
              }>`
              SELECT thread_id, project_id, title FROM orchestration_v2_projection_threads
            `;
              assert.deepStrictEqual(threads, [
                { thread_id: "thread-1", project_id: "proj-1", title: "Existing thread" },
              ]);

              const counts = yield* sql<{
                readonly thread_id: string;
                readonly item_count: number;
              }>`
              SELECT thread_id, item_count FROM orchestration_v2_projection_thread_item_counts
            `;
              assert.deepStrictEqual(counts, [{ thread_id: "thread-1", item_count: 1 }]);
            }),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces sim_memory_records checks, foreign keys, json_valid, and partial uniqueness",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations();

        const insertRecord = (overrides: {
          readonly recordId: string;
          readonly lessonId?: string;
          readonly originProjectId?: string | null;
          readonly projectId?: string | null;
          readonly scope?: string;
          readonly status?: string;
          readonly supersedesId?: string | null;
          readonly revision?: number;
          readonly contentHash?: string;
          readonly payloadJson?: string | null;
          readonly pendingJson?: string | null;
          readonly lastRequestId?: string | null;
          readonly updatedAt?: string;
        }) => sql`
        INSERT INTO sim_memory_records (
          record_id, lesson_id, origin_project_id, project_id, scope, status,
          supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
        ) VALUES (
          ${overrides.recordId},
          ${overrides.lessonId ?? "lesson-1"},
          ${overrides.originProjectId === undefined ? "proj-1" : overrides.originProjectId},
          ${overrides.projectId === undefined ? "proj-1" : overrides.projectId},
          ${overrides.scope ?? "project"},
          ${overrides.status ?? "active"},
          ${overrides.supersedesId ?? null},
          ${overrides.revision ?? 1},
          ${overrides.contentHash ?? "sha256:abc"},
          ${overrides.payloadJson === undefined ? '{"rule":"test"}' : overrides.payloadJson},
          ${overrides.pendingJson ?? null},
          ${overrides.lastRequestId ?? null},
          ${overrides.updatedAt ?? "2026-11-27T00:00:00.000Z"}
        )
      `;

        yield* insertRecord({
          recordId: "rec-proj-1",
          lessonId: "lesson-1",
          originProjectId: "proj-1",
          projectId: "proj-1",
          scope: "project",
          status: "active",
          payloadJson: null,
          pendingJson: '{"draft":true}',
        });

        yield* insertRecord({
          recordId: "rec-proj-2",
          lessonId: "lesson-2",
          originProjectId: "proj-1",
          projectId: "proj-1",
          scope: "project",
          status: "revised",
          supersedesId: "rec-proj-1",
          revision: 2,
        });

        yield* insertRecord({
          recordId: "rec-proj-3",
          lessonId: "lesson-3",
          originProjectId: "proj-1",
          projectId: "proj-1",
          scope: "project",
          status: "superseded",
        });

        yield* insertRecord({
          recordId: "rec-proj-4",
          lessonId: "lesson-4",
          originProjectId: "proj-1",
          projectId: "proj-1",
          scope: "project",
          status: "retired",
        });

        // Partial unique index rejects duplicate (origin_project_id, lesson_id) when non-null.
        yield* assertFails(
          insertRecord({
            recordId: "rec-dup-project-lesson",
            lessonId: "lesson-1",
            originProjectId: "proj-1",
            projectId: "proj-1",
          }),
        );

        // Same lesson_id in a different origin_project_id is allowed.
        yield* insertRecord({
          recordId: "rec-other-origin",
          lessonId: "lesson-1",
          originProjectId: "proj-2",
          projectId: "proj-2",
        });

        // Multiple global rows with origin_project_id IS NULL and the same lesson_id are allowed.
        yield* insertRecord({
          recordId: "rec-global-1",
          lessonId: "shared-lesson",
          originProjectId: null,
          projectId: null,
          scope: "global",
          payloadJson: '{"rule":"global-1"}',
        });
        yield* insertRecord({
          recordId: "rec-global-2",
          lessonId: "shared-lesson",
          originProjectId: null,
          projectId: null,
          scope: "global",
          payloadJson: '{"rule":"global-2"}',
        });

        // Scope, status, revision, self-supersede, FK, and json_valid constraints.
        yield* assertFails(insertRecord({ recordId: "bad-scope", lessonId: "b1", scope: "team" }));
        yield* assertFails(
          insertRecord({ recordId: "bad-status", lessonId: "b2", status: "archived" }),
        );
        yield* assertFails(insertRecord({ recordId: "bad-rev-0", lessonId: "b3", revision: 0 }));
        yield* assertFails(insertRecord({ recordId: "bad-rev-neg", lessonId: "b4", revision: -1 }));
        yield* assertFails(
          insertRecord({
            recordId: "bad-proj-null",
            lessonId: "b5",
            scope: "project",
            projectId: null,
          }),
        );
        yield* assertFails(
          insertRecord({
            recordId: "bad-global-payload",
            lessonId: "b6",
            originProjectId: null,
            projectId: null,
            scope: "global",
            payloadJson: null,
          }),
        );
        yield* assertFails(
          insertRecord({
            recordId: "bad-self-supersede",
            lessonId: "b7",
            supersedesId: "bad-self-supersede",
          }),
        );
        yield* assertFails(
          insertRecord({
            recordId: "bad-missing-fk",
            lessonId: "b8",
            supersedesId: "does-not-exist",
          }),
        );
        yield* assertFails(
          insertRecord({
            recordId: "bad-payload-json",
            lessonId: "b9",
            payloadJson: "{invalid-json",
          }),
        );
        yield* assertFails(
          insertRecord({
            recordId: "bad-pending-json",
            lessonId: "b10",
            pendingJson: "[unclosed",
          }),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces sim_memory_injections and sim_memory_model_outcomes constraints and independent model evidence",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations({ toMigrationInclusive: 103 });

        yield* sql`
          INSERT INTO sim_memory_records (
            record_id, lesson_id, origin_project_id, project_id, scope, status,
            supersedes_id, revision, content_hash, payload_json, pending_json, last_request_id, updated_at
          ) VALUES (
            'rec-1', 'lesson-1', 'proj-1', 'proj-1', 'project', 'active',
            NULL, 1, 'sha256:1', '{"rule":"use scoped verify"}', NULL, NULL, '2026-11-27T00:00:00.000Z'
          )
        `;

        // sim_memory_injections FK, revision, default provider_instance_id, and PK.
        yield* assertFails(sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, model, record_id, revision, injected_at
          ) VALUES ('t-1', 'r-1', 'gpt-5', 'missing-rec', 1, '2026-11-27T00:00:00.000Z')
        `);
        yield* assertFails(sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, model, record_id, revision, injected_at
          ) VALUES ('t-1', 'r-1', 'gpt-5', 'rec-1', 0, '2026-11-27T00:00:00.000Z')
        `);

        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, model, record_id, revision, injected_at
          ) VALUES ('t-1', 'r-1', 'gpt-5', 'rec-1', 1, '2026-11-27T00:00:00.000Z')
        `;
        const [injected] = yield* sql<{ readonly provider_instance_id: string }>`
          SELECT provider_instance_id
          FROM sim_memory_injections
          WHERE thread_id = 't-1' AND run_id = 'r-1' AND model = 'gpt-5' AND record_id = 'rec-1'
        `;
        assert.deepStrictEqual(injected, { provider_instance_id: "" });

        yield* assertFails(sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES ('t-1', 'r-1', '', 'gpt-5', 'rec-1', 1, '2026-11-27T00:01:00.000Z')
        `);

        yield* sql`
          INSERT INTO sim_memory_injections (
            thread_id, run_id, provider_instance_id, model, record_id, revision, injected_at
          ) VALUES ('t-1', 'r-1', 'anthropic-1', 'claude-sonnet', 'rec-1', 1, '2026-11-27T00:01:00.000Z')
        `;

        // sim_memory_model_outcomes FK, revision, source, result, and (thread_id IS NULL)=(run_id IS NULL).
        yield* assertFails(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, model, evidence_key, thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'missing-rec', 1, 'gpt-5', 'ev-fk', 't-1', 'r-1', 'verify', 'pass', 'bad fk', '2026-11-27T00:00:00.000Z'
          )
        `);
        yield* assertFails(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, model, evidence_key, thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-1', 0, 'gpt-5', 'ev-rev', 't-1', 'r-1', 'verify', 'pass', 'bad rev', '2026-11-27T00:00:00.000Z'
          )
        `);
        yield* assertFails(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, model, evidence_key, thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-1', 1, 'gpt-5', 'ev-src', 't-1', 'r-1', 'heuristic', 'pass', 'bad source', '2026-11-27T00:00:00.000Z'
          )
        `);
        yield* assertFails(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, model, evidence_key, thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-1', 1, 'gpt-5', 'ev-res', 't-1', 'r-1', 'verify', 'warn', 'bad result', '2026-11-27T00:00:00.000Z'
          )
        `);
        yield* assertFails(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, model, evidence_key, thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-1', 1, 'gpt-5', 'ev-thread-only', 't-1', NULL, 'verify', 'pass', 'missing run', '2026-11-27T00:00:00.000Z'
          )
        `);
        yield* assertFails(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, model, evidence_key, thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-1', 1, 'gpt-5', 'ev-run-only', NULL, 'r-1', 'verify', 'pass', 'missing thread', '2026-11-27T00:00:00.000Z'
          )
        `);

        // Independent evidence rows across models/provider instances, plus all valid source & result enums.
        yield* sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES
            ('rec-1', 1, 'openai-1', 'gpt-5', 'ev-shared', 't-1', 'r-1', 'verify', 'pass', 'verified pass', '2026-11-27T00:01:00.000Z'),
            ('rec-1', 1, 'openai-1', 'gpt-5-mini', 'ev-shared', 't-1', 'r-1', 'verify', 'pass', 'verified pass', '2026-11-27T00:01:00.000Z'),
            ('rec-1', 1, 'anthropic-1', 'claude-sonnet', 'ev-shared', 't-1', 'r-1', 'review', 'fail', 'claude failed', '2026-11-27T00:02:00.000Z'),
            ('rec-1', 1, 'openai-2', 'gpt-5', 'ev-shared', 't-2', 'r-2', 'receipt', 'retry', 'second instance retried', '2026-11-27T00:03:00.000Z'),
            ('rec-1', 1, '', 'gemini-pro', 'ev-checklist', NULL, NULL, 'checklist', 'note', 'offline checklist note', '2026-11-27T00:04:00.000Z'),
            ('rec-1', 1, '', 'gemini-pro', 'ev-manual', NULL, NULL, 'manual', 'pass', 'manual confirmation', '2026-11-27T00:05:00.000Z')
        `;

        yield* assertFails(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id, revision, provider_instance_id, model, evidence_key,
            thread_id, run_id, source, result, summary, observed_at
          ) VALUES (
            'rec-1', 1, 'openai-1', 'gpt-5', 'ev-shared', 't-1', 'r-1', 'verify', 'fail', 'duplicate pk', '2026-11-27T00:06:00.000Z'
          )
        `);

        const sharedEvidence = yield* sql<{
          readonly provider_instance_id: string;
          readonly model: string;
          readonly result: string;
          readonly summary: string;
        }>`
          SELECT provider_instance_id, model, result, summary
          FROM sim_memory_model_outcomes
          WHERE record_id = 'rec-1' AND revision = 1 AND evidence_key = 'ev-shared'
          ORDER BY provider_instance_id, model
        `;
        assert.deepStrictEqual(sharedEvidence, [
          {
            provider_instance_id: "anthropic-1",
            model: "claude-sonnet",
            result: "fail",
            summary: "claude failed",
          },
          {
            provider_instance_id: "openai-1",
            model: "gpt-5",
            result: "pass",
            summary: "verified pass",
          },
          {
            provider_instance_id: "openai-1",
            model: "gpt-5-mini",
            result: "pass",
            summary: "verified pass",
          },
          {
            provider_instance_id: "openai-2",
            model: "gpt-5",
            result: "retry",
            summary: "second instance retried",
          },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
