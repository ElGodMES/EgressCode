import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE sim_memory_records (
      record_id TEXT PRIMARY KEY NOT NULL,
      lesson_id TEXT NOT NULL,
      origin_project_id TEXT,
      project_id TEXT,
      scope TEXT NOT NULL CHECK(scope IN ('project','global')),
      status TEXT NOT NULL CHECK(status IN ('active','revised','superseded','retired')),
      supersedes_id TEXT REFERENCES sim_memory_records(record_id),
      revision INTEGER NOT NULL CHECK(revision>=1),
      content_hash TEXT NOT NULL,
      payload_json TEXT CHECK(payload_json IS NULL OR json_valid(payload_json)),
      pending_json TEXT CHECK(pending_json IS NULL OR json_valid(pending_json)),
      last_request_id TEXT,
      updated_at TEXT NOT NULL,
      CHECK(scope != 'project' OR project_id IS NOT NULL),
      CHECK(scope != 'global' OR payload_json IS NOT NULL),
      CHECK(supersedes_id IS NULL OR supersedes_id != record_id)
    )
  `;
  yield* sql`CREATE UNIQUE INDEX sim_memory_project_lesson ON sim_memory_records(origin_project_id,lesson_id) WHERE origin_project_id IS NOT NULL`;
  yield* sql`CREATE INDEX sim_memory_scope ON sim_memory_records(scope,project_id,status)`;

  yield* sql`
    CREATE TABLE sim_memory_injections (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      record_id TEXT NOT NULL REFERENCES sim_memory_records(record_id),
      revision INTEGER NOT NULL CHECK(revision>=1),
      injected_at TEXT NOT NULL,
      PRIMARY KEY(thread_id,run_id,provider_instance_id,model,record_id)
    )
  `;
  yield* sql`CREATE INDEX sim_memory_injection_stats ON sim_memory_injections(record_id,revision,provider_instance_id,model)`;

  yield* sql`
    CREATE TABLE sim_memory_model_outcomes (
      record_id TEXT NOT NULL REFERENCES sim_memory_records(record_id),
      revision INTEGER NOT NULL CHECK(revision>=1),
      provider_instance_id TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      evidence_key TEXT NOT NULL,
      thread_id TEXT,
      run_id TEXT,
      source TEXT NOT NULL CHECK(source IN ('verify','review','receipt','checklist','manual')),
      result TEXT NOT NULL CHECK(result IN ('pass','fail','retry','note')),
      summary TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY(record_id,revision,provider_instance_id,model,evidence_key),
      CHECK((thread_id IS NULL)=(run_id IS NULL))
    )
  `;
  yield* sql`CREATE INDEX sim_memory_latest_outcome ON sim_memory_model_outcomes(record_id,revision,provider_instance_id,model,observed_at,evidence_key)`;
});
