import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@egresscode/contracts";
import { DevinOrchestrationUsage } from "@egresscode/provider-acp-registry/server";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { layer } from "./DevinOrchestrationUsage.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const testLayer = layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

const seedProviderThread = (input: {
  readonly providerThreadId: string;
  readonly driver?: string;
  readonly providerInstanceId?: string;
  readonly providerSessionId?: string | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const providerInstanceId = input.providerInstanceId ?? "acpRegistry_devin";
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
      provider_thread_id: input.providerThreadId,
      thread_id: `thread-${input.providerThreadId}`,
      owner_node_id: null,
      provider: providerInstanceId,
      driver: input.driver ?? "acpRegistry",
      provider_instance_id: providerInstanceId,
      provider_session_id:
        input.providerSessionId === undefined
          ? `session-${input.providerThreadId}`
          : input.providerSessionId,
      status: "open",
      first_run_ordinal: 1,
      last_run_ordinal: 1,
      updated_at: "2026-08-01T10:00:00Z",
      payload_json: "{}",
    })}`;
  });

const seedProviderTurn = (input: {
  readonly turnId: string;
  readonly providerThreadId: string;
  readonly startedAt?: string;
  readonly completedAt?: string | null;
  readonly payloadJson?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const startedAt = input.startedAt ?? "2026-08-01T10:00:00Z";
    const completedAt =
      input.completedAt === undefined ? "2026-08-01T10:05:00Z" : input.completedAt;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: input.turnId,
      thread_id: `thread-${input.providerThreadId}`,
      provider_thread_id: input.providerThreadId,
      node_id: `node-${input.turnId}`,
      run_attempt_id: null,
      ordinal: 1,
      status: "completed",
      started_at: startedAt,
      completed_at: completedAt,
      payload_json:
        input.payloadJson ??
        encodeJson({
          id: input.turnId,
          providerThreadId: input.providerThreadId,
          nodeId: `node-${input.turnId}`,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt,
          completedAt,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 100,
            outputTokens: 20,
          },
        }),
    })}`;
  });

const read = (instanceIds: readonly string[] = [], windowStartMs = 0) =>
  Effect.flatMap(DevinOrchestrationUsage, (usage) =>
    usage.read({
      instanceIds: instanceIds.map((id) => ProviderInstanceId.make(id)),
      windowStartMs,
    }),
  );

describe("DevinOrchestrationUsage", () => {
  it.effect("returns Devin turns from derived and configured instances only", () =>
    Effect.gen(function* () {
      yield* seedProviderThread({
        providerThreadId: "pt-devin",
        providerSessionId: "session-devin",
      });
      yield* seedProviderTurn({ turnId: "turn-devin", providerThreadId: "pt-devin" });
      yield* seedProviderThread({
        providerThreadId: "pt-devin-2",
        providerInstanceId: "acpRegistry_devin_2",
        providerSessionId: "session-devin-2",
      });
      yield* seedProviderTurn({ turnId: "turn-devin-2", providerThreadId: "pt-devin-2" });
      yield* seedProviderThread({
        providerThreadId: "pt-kimi",
        providerInstanceId: "acpRegistry_kimi",
        providerSessionId: "session-kimi",
      });
      yield* seedProviderTurn({ turnId: "turn-kimi", providerThreadId: "pt-kimi" });
      yield* seedProviderThread({
        providerThreadId: "pt-local",
        providerInstanceId: "local-devin",
        providerSessionId: "session-local",
      });
      yield* seedProviderTurn({ turnId: "turn-local", providerThreadId: "pt-local" });
      yield* seedProviderThread({
        providerThreadId: "pt-cursor",
        driver: "cursor",
        providerInstanceId: "cursor",
        providerSessionId: "session-cursor",
      });
      yield* seedProviderTurn({ turnId: "turn-cursor", providerThreadId: "pt-cursor" });
      yield* seedProviderThread({
        providerThreadId: "pt-devin-old",
        providerSessionId: "session-devin-old",
      });
      yield* seedProviderTurn({
        turnId: "turn-devin-old",
        providerThreadId: "pt-devin-old",
        startedAt: "2025-01-01T10:00:00Z",
        completedAt: "2025-01-01T10:05:00Z",
      });

      const derived = yield* read([]);
      assert.deepStrictEqual(derived.turns.map(({ sessionId }) => sessionId).sort(), [
        "session-devin",
        "session-devin-2",
        "session-devin-old",
      ]);
      const configured = yield* read(["local-devin"]);
      assert.deepStrictEqual(configured.turns.map(({ sessionId }) => sessionId).sort(), [
        "session-devin",
        "session-devin-2",
        "session-devin-old",
        "session-local",
      ]);
      const windowed = yield* read(["local-devin"], Date.parse("2026-01-01T00:00:00Z"));
      assert.deepStrictEqual(windowed.turns.map(({ sessionId }) => sessionId).sort(), [
        "session-devin",
        "session-devin-2",
        "session-local",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "uses the provider thread id when no session was recorded and counts malformed payloads",
    () =>
      Effect.gen(function* () {
        yield* seedProviderThread({
          providerThreadId: "pt-no-session",
          providerSessionId: null,
        });
        yield* seedProviderTurn({ turnId: "turn-no-session", providerThreadId: "pt-no-session" });
        yield* seedProviderThread({ providerThreadId: "pt-broken" });
        yield* seedProviderTurn({
          turnId: "turn-broken",
          providerThreadId: "pt-broken",
          payloadJson: encodeJson({ unexpected: true }),
        });

        const result = yield* read();
        assert.strictEqual(result.malformed, 1);
        assert.deepStrictEqual(
          result.turns.map(({ sessionId, turn }) => `${sessionId}:${turn.id}`),
          ["pt-no-session:turn-no-session"],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("reports SQL failures through the typed channel and reads again after repair", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE orchestration_v2_projection_provider_threads
        RENAME TO unavailable_provider_threads`;
      const failed = yield* Effect.exit(read());
      if (Exit.isSuccess(failed)) return assert.fail("read should have failed");
      assert.match(String(failed.cause), /DevinOrchestrationUsageReadError/);
      yield* sql`ALTER TABLE unavailable_provider_threads
        RENAME TO orchestration_v2_projection_provider_threads`;
      const repaired = yield* read();
      assert.deepStrictEqual(repaired.turns, []);
    }).pipe(Effect.provide(testLayer)),
  );
});
