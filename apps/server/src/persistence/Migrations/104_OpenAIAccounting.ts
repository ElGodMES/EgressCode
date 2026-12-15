import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE openai_api_accounting_requests (
      request_id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL CHECK(scope = 'application'),
      status TEXT NOT NULL CHECK(status IN ('reserved', 'settled', 'released', 'unresolved_hold')),
      slot_active INTEGER NOT NULL CHECK(slot_active IN (0, 1)),
      owner_boot_id TEXT NOT NULL,

      provider_instance_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      openai_organization_id TEXT,
      openai_project_id TEXT,
      ec_project_id TEXT,
      thread_id TEXT,
      agent_id TEXT,
      parent_thread_id TEXT,
      run_attempt_id TEXT,
      logical_step INTEGER CHECK(logical_step IS NULL OR logical_step >= 0),

      policy_fingerprint TEXT NOT NULL,
      policy_limit_micro_usd INTEGER NOT NULL CHECK(policy_limit_micro_usd >= 0),
      policy_max_concurrency INTEGER NOT NULL CHECK(policy_max_concurrency >= 1),
      enforced_max_output_tokens INTEGER NOT NULL CHECK(enforced_max_output_tokens >= 1),
      anchor_day INTEGER NOT NULL CHECK(anchor_day BETWEEN 1 AND 31),
      period_start_ms INTEGER NOT NULL,
      period_end_ms INTEGER NOT NULL CHECK(period_end_ms > period_start_ms),
      hold_until_ms INTEGER NOT NULL CHECK(hold_until_ms >= period_end_ms),

      counted_input_tokens INTEGER NOT NULL CHECK(counted_input_tokens >= 0),
      worst_case_cache_write_ttl TEXT NOT NULL CHECK(worst_case_cache_write_ttl IN ('none', '30m', '12h')),
      rate_snapshot_json TEXT NOT NULL CHECK(json_valid(rate_snapshot_json)),
      reserved_upper_bound_micro_usd INTEGER NOT NULL CHECK(reserved_upper_bound_micro_usd >= 0),

      actual_cost_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(actual_cost_micro_usd >= 0),
      hold_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(hold_micro_usd >= 0),
      input_cost_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(input_cost_micro_usd >= 0),
      cache_read_cost_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(cache_read_cost_micro_usd >= 0),
      cache_write_cost_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(cache_write_cost_micro_usd >= 0),
      output_cost_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(output_cost_micro_usd >= 0),
      cache_savings_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(cache_savings_micro_usd >= 0),

      response_id TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(input_tokens >= 0),
      uncached_input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(uncached_input_tokens >= 0),
      cached_input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cached_input_tokens >= 0),
      cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_write_tokens >= 0),
      cache_write_30m_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_write_30m_tokens >= 0),
      cache_write_12h_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_write_12h_tokens >= 0),
      output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(output_tokens >= 0),
      reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK(reasoning_tokens >= 0),

      settlement_reason TEXT,
      settlement_detail TEXT,
      reserved_at_ms INTEGER NOT NULL,
      settled_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,

      CHECK(status = 'reserved' OR slot_active = 0),
      CHECK(status != 'reserved' OR slot_active = 1),
      CHECK(status != 'settled' OR (hold_micro_usd = 0 AND response_id IS NOT NULL)),
      CHECK(status != 'released' OR (hold_micro_usd = 0 AND actual_cost_micro_usd = 0)),
      CHECK(status != 'unresolved_hold' OR hold_micro_usd >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX idx_openai_accounting_active_slots
    ON openai_api_accounting_requests (scope, slot_active)
    WHERE slot_active = 1
  `;

  yield* sql`
    CREATE INDEX idx_openai_accounting_period_commit
    ON openai_api_accounting_requests (scope, status, reserved_at_ms, hold_until_ms)
  `;

  yield* sql`
    CREATE INDEX idx_openai_accounting_settled_scan
    ON openai_api_accounting_requests (status, settled_at_ms, reserved_at_ms)
    WHERE status = 'settled'
  `;

  yield* sql`
    CREATE UNIQUE INDEX idx_openai_accounting_settled_response_id
    ON openai_api_accounting_requests (response_id)
    WHERE status = 'settled' AND response_id IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX idx_openai_accounting_agent_attribution
    ON openai_api_accounting_requests (ec_project_id, thread_id, agent_id, reserved_at_ms)
  `;
});
