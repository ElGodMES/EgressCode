import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE openai_conversation_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_thread_id TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      ec_project_id TEXT NOT NULL,
      ec_thread_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      provider_turn_id TEXT,
      run_ordinal INTEGER NOT NULL DEFAULT 0 CHECK(run_ordinal >= 0),
      item_index INTEGER NOT NULL CHECK(item_index >= 0),
      item_kind TEXT NOT NULL CHECK(
        item_kind IN (
          'user_message',
          'assistant_message',
          'reasoning',
          'function_call',
          'function_call_output',
          'handoff'
        )
      ),
      call_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('committed', 'interrupted')),
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX idx_openai_history_scope_order
    ON openai_conversation_history (
      provider_thread_id,
      provider_instance_id,
      ec_project_id,
      ec_thread_id,
      target_key,
      run_ordinal,
      item_index,
      id
    )
  `;

  yield* sql`
    CREATE INDEX idx_openai_history_call_id
    ON openai_conversation_history (provider_thread_id, call_id)
    WHERE call_id IS NOT NULL
  `;
});
