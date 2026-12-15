import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "../Migrations.ts";

describe("104_OpenAIAccounting migration", () => {
  it.effect("upgrades cleanly from migration 103 and enforces ledger constraints and indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 103 });

      const applied = yield* runMigrations({ toMigrationInclusive: 104 });
      assert.deepStrictEqual(applied, [[104, "OpenAIAccounting"]]);

      const rerun = yield* runMigrations({ toMigrationInclusive: 104 });
      assert.deepStrictEqual(rerun, []);

      assert.deepStrictEqual(migrationManifest[103], [104, "OpenAIAccounting"]);

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'openai_api_accounting_requests' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.include(indexNames, "idx_openai_accounting_active_slots");
      assert.include(indexNames, "idx_openai_accounting_period_commit");
      assert.include(indexNames, "idx_openai_accounting_settled_scan");
      assert.include(indexNames, "idx_openai_accounting_settled_response_id");
      assert.include(indexNames, "idx_openai_accounting_agent_attribution");

      // Insert a valid settled row.
      yield* sql`
        INSERT INTO openai_api_accounting_requests (
          request_id, scope, status, slot_active, owner_boot_id,
          provider_instance_id, model_id,
          policy_fingerprint, policy_limit_micro_usd, policy_max_concurrency, enforced_max_output_tokens,
          anchor_day, period_start_ms, period_end_ms, hold_until_ms,
          counted_input_tokens, worst_case_cache_write_ttl, rate_snapshot_json, reserved_upper_bound_micro_usd,
          actual_cost_micro_usd, hold_micro_usd, response_id,
          reserved_at_ms, settled_at_ms, updated_at_ms
        ) VALUES (
          'req-1', 'application', 'settled', 0, 'boot-1',
          'openai', 'gpt-6.3-astra',
          '[50000,1,2,4096]', 50000, 2, 1024,
          1, 1000, 2000, 2000,
          100, '30m', '{}', 10000,
          500, 0, 'resp_unique_1',
          1500, 1600, 1600
        )
      `;

      // Reject duplicate settled response_id.
      const dupResponseExit = yield* Effect.exit(sql`
        INSERT INTO openai_api_accounting_requests (
          request_id, scope, status, slot_active, owner_boot_id,
          provider_instance_id, model_id,
          policy_fingerprint, policy_limit_micro_usd, policy_max_concurrency, enforced_max_output_tokens,
          anchor_day, period_start_ms, period_end_ms, hold_until_ms,
          counted_input_tokens, worst_case_cache_write_ttl, rate_snapshot_json, reserved_upper_bound_micro_usd,
          actual_cost_micro_usd, hold_micro_usd, response_id,
          reserved_at_ms, settled_at_ms, updated_at_ms
        ) VALUES (
          'req-2', 'application', 'settled', 0, 'boot-1',
          'openai', 'gpt-6.3-astra',
          '[50000,1,2,4096]', 50000, 2, 1024,
          1, 1000, 2000, 2000,
          100, '30m', '{}', 10000,
          500, 0, 'resp_unique_1',
          1500, 1600, 1600
        )
      `);
      assert.isTrue(Exit.isFailure(dupResponseExit));

      // Reject settled row with active slot.
      const badSlotExit = yield* Effect.exit(sql`
        INSERT INTO openai_api_accounting_requests (
          request_id, scope, status, slot_active, owner_boot_id,
          provider_instance_id, model_id,
          policy_fingerprint, policy_limit_micro_usd, policy_max_concurrency, enforced_max_output_tokens,
          anchor_day, period_start_ms, period_end_ms, hold_until_ms,
          counted_input_tokens, worst_case_cache_write_ttl, rate_snapshot_json, reserved_upper_bound_micro_usd,
          actual_cost_micro_usd, hold_micro_usd, response_id,
          reserved_at_ms, settled_at_ms, updated_at_ms
        ) VALUES (
          'req-3', 'application', 'settled', 1, 'boot-1',
          'openai', 'gpt-6.3-astra',
          '[50000,1,2,4096]', 50000, 2, 1024,
          1, 1000, 2000, 2000,
          100, '30m', '{}', 10000,
          500, 0, 'resp_unique_3',
          1500, 1600, 1600
        )
      `);
      assert.isTrue(Exit.isFailure(badSlotExit));

      // Reject settled row missing response_id.
      const missingRespExit = yield* Effect.exit(sql`
        INSERT INTO openai_api_accounting_requests (
          request_id, scope, status, slot_active, owner_boot_id,
          provider_instance_id, model_id,
          policy_fingerprint, policy_limit_micro_usd, policy_max_concurrency, enforced_max_output_tokens,
          anchor_day, period_start_ms, period_end_ms, hold_until_ms,
          counted_input_tokens, worst_case_cache_write_ttl, rate_snapshot_json, reserved_upper_bound_micro_usd,
          actual_cost_micro_usd, hold_micro_usd, response_id,
          reserved_at_ms, settled_at_ms, updated_at_ms
        ) VALUES (
          'req-4', 'application', 'settled', 0, 'boot-1',
          'openai', 'gpt-6.3-astra',
          '[50000,1,2,4096]', 50000, 2, 1024,
          1, 1000, 2000, 2000,
          100, '30m', '{}', 10000,
          500, 0, NULL,
          1500, 1600, 1600
        )
      `);
      assert.isTrue(Exit.isFailure(missingRespExit));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
