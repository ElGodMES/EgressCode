import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

describe("105_OpenAIConversationHistory migration", () => {
  it.effect("creates openai_conversation_history table and indexes with constraints", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'openai_conversation_history'
      `;
      assert.strictEqual(tables.length, 1);

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'openai_conversation_history'
      `;
      const names = indexes.map((row) => row.name);
      assert.include(names, "idx_openai_history_scope_order");
      assert.include(names, "idx_openai_history_call_id");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
