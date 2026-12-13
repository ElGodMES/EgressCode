import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@egresscode/contracts";
import {
  AcpRegistryDriver,
  DevinOrchestrationUsage,
} from "@egresscode/provider-acp-registry/server";
import { totalTokens } from "@egresscode/provider-core/server/usage";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { layer } from "./DevinOrchestrationUsage.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const testLayer = layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

const seedProviderThread = (input: {
  readonly providerThreadId: string;
  readonly threadId?: string | null;
  readonly driver?: string;
  readonly providerInstanceId?: string;
  readonly providerSessionId?: string | null;
  readonly payloadJson?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const providerInstanceId = input.providerInstanceId ?? "acpRegistry_devin";
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
      provider_thread_id: input.providerThreadId,
      thread_id: input.threadId === undefined ? `thread-${input.providerThreadId}` : input.threadId,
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
      payload_json: input.payloadJson ?? "{}",
    })}`;
  });

const seedRun = (input: {
  readonly runId: string;
  readonly threadId: string;
  readonly providerThreadId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly provider?: string;
  readonly ordinal?: number;
  readonly payloadJson?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const provider = input.provider ?? input.providerInstanceId ?? "acpRegistry_devin";
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: input.runId,
      thread_id: input.threadId,
      ordinal: input.ordinal ?? 1,
      provider,
      provider_instance_id:
        input.providerInstanceId === undefined ? provider : input.providerInstanceId,
      provider_thread_id: input.providerThreadId ?? null,
      status: "completed",
      requested_at: "2026-08-01T10:00:00Z",
      completed_at: "2026-08-01T10:05:00Z",
      payload_json: input.payloadJson ?? "{}",
    })}`;
  });

const seedRunAttempt = (input: {
  readonly attemptId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly providerThreadId: string;
  readonly providerTurnId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly provider?: string;
  readonly attemptOrdinal?: number;
  readonly payloadJson?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const provider = input.provider ?? input.providerInstanceId ?? "acpRegistry_devin";
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
      attempt_id: input.attemptId,
      thread_id: input.threadId,
      run_id: input.runId,
      attempt_ordinal: input.attemptOrdinal ?? 1,
      root_node_id: `root-${input.attemptId}`,
      provider,
      provider_instance_id:
        input.providerInstanceId === undefined ? provider : input.providerInstanceId,
      provider_thread_id: input.providerThreadId,
      provider_turn_id: input.providerTurnId ?? null,
      status: "completed",
      payload_json: input.payloadJson ?? "{}",
    })}`;
  });

const seedProviderTurn = (input: {
  readonly turnId: string;
  readonly providerThreadId: string;
  readonly threadId?: string;
  readonly runAttemptId?: string | null;
  readonly ordinal?: number;
  readonly startedAt?: string;
  readonly completedAt?: string | null;
  readonly turn?: Record<string, unknown>;
  readonly payloadJson?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const startedAt = input.startedAt ?? "2026-08-01T10:00:00Z";
    const completedAt =
      input.completedAt === undefined ? "2026-08-01T10:05:00Z" : input.completedAt;
    const ordinal = input.ordinal ?? 1;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: input.turnId,
      thread_id: input.threadId ?? `thread-${input.providerThreadId}`,
      provider_thread_id: input.providerThreadId,
      node_id: `node-${input.turnId}`,
      run_attempt_id: input.runAttemptId ?? null,
      ordinal,
      status: "completed",
      started_at: startedAt,
      completed_at: completedAt,
      payload_json:
        input.payloadJson ??
        encodeJson({
          id: input.turnId,
          providerThreadId: input.providerThreadId,
          nodeId: `node-${input.turnId}`,
          runAttemptId: input.runAttemptId ?? null,
          nativeTurnRef: null,
          ordinal,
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
          ...input.turn,
        }),
    })}`;
  });

const seedRunUpdatedEvent = (input: {
  readonly eventId: string;
  readonly streamId: string;
  readonly streamVersion: number;
  readonly aggregateKind?: string;
  readonly applicationEventVersion?: number;
  readonly eventType?: string;
  readonly occurredAt?: string;
  readonly payloadJson: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_events ${sql.insert({
      event_id: input.eventId,
      aggregate_kind: input.aggregateKind ?? "thread",
      stream_id: input.streamId,
      stream_version: input.streamVersion,
      event_type: input.eventType ?? "run.updated",
      occurred_at: input.occurredAt ?? "2026-08-01T10:00:00Z",
      command_id: null,
      causation_event_id: null,
      correlation_id: null,
      actor_kind: "system",
      payload_json: input.payloadJson,
      metadata_json: "{}",
      application_event_version: input.applicationEventVersion ?? 2,
    })}`;
  });

const seedAttemptWithTurn = (input: {
  readonly runId: string;
  readonly attemptId: string;
  readonly turnId: string;
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly providerInstanceId?: string;
  readonly runOrdinal?: number;
  readonly attemptOrdinal?: number;
  readonly turnOrdinal?: number;
  readonly runProviderThreadId?: string | null;
  readonly runPayload?: Record<string, unknown> | string;
  readonly attemptPayload?: Record<string, unknown> | string;
  readonly turn?: Record<string, unknown>;
  readonly skipRun?: boolean;
}) =>
  Effect.gen(function* () {
    if (!input.skipRun) {
      yield* seedRun({
        runId: input.runId,
        threadId: input.threadId,
        ordinal: input.runOrdinal ?? 1,
        ...(input.providerInstanceId === undefined
          ? {}
          : { providerInstanceId: input.providerInstanceId }),
        ...(input.runProviderThreadId === undefined
          ? {}
          : { providerThreadId: input.runProviderThreadId }),
        payloadJson:
          typeof input.runPayload === "string"
            ? input.runPayload
            : encodeJson(input.runPayload ?? {}),
      });
    }
    yield* seedRunAttempt({
      attemptId: input.attemptId,
      threadId: input.threadId,
      runId: input.runId,
      attemptOrdinal: input.attemptOrdinal ?? 1,
      providerThreadId: input.providerThreadId,
      ...(input.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: input.providerInstanceId }),
      payloadJson:
        typeof input.attemptPayload === "string"
          ? input.attemptPayload
          : encodeJson(input.attemptPayload ?? {}),
    });
    yield* seedProviderTurn({
      turnId: input.turnId,
      providerThreadId: input.providerThreadId,
      threadId: input.threadId,
      runAttemptId: input.attemptId,
      ordinal: input.turnOrdinal ?? 1,
      ...(input.turn === undefined ? {} : { turn: input.turn }),
    });
  });

const indexByTurnId = (result: {
  readonly turns: ReadonlyArray<{
    readonly sessionId: string;
    readonly turn: { readonly id: string };
    readonly requestedModel?: string;
  }>;
}) =>
  new Map(
    result.turns.map((entry) => [
      entry.turn.id,
      { sessionId: entry.sessionId, requestedModel: entry.requestedModel },
    ]),
  );

const read = (
  instanceIds: readonly string[] = [],
  windowStartMs = 0,
  excludedInstanceIds?: readonly string[],
) =>
  Effect.flatMap(DevinOrchestrationUsage, (usage) =>
    usage.read({
      instanceIds: instanceIds.map((id) => ProviderInstanceId.make(id)),
      ...(excludedInstanceIds === undefined
        ? {}
        : { excludedInstanceIds: excludedInstanceIds.map((id) => ProviderInstanceId.make(id)) }),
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

  it.effect(
    "resolves native session ids by precedence and preserves original attempts after thread rotation",
    () =>
      Effect.gen(function* () {
        yield* seedProviderThread({
          providerThreadId: "pt-rotated",
          threadId: "thread-rotated",
          providerSessionId: "ec-session-rotated",
          payloadJson: encodeJson({
            nativeThreadRef: {
              driver: "acpRegistry",
              nativeId: "native-current",
              strength: "strong",
            },
          }),
        });
        yield* seedAttemptWithTurn({
          runId: "run-rot-1",
          attemptId: "attempt-rot-1",
          turnId: "turn-attempt",
          threadId: "thread-rotated",
          providerThreadId: "pt-rotated",
          runOrdinal: 1,
          turnOrdinal: 1,
          runPayload: {
            modelSelection: { instanceId: "acpRegistry_devin", model: "claude-opus-4-6-high" },
          },
          attemptPayload: { nativeThreadId: "  native-original  " },
        });
        yield* seedAttemptWithTurn({
          runId: "run-rot-2",
          attemptId: "attempt-rot-2",
          turnId: "turn-direct",
          threadId: "thread-rotated",
          providerThreadId: "pt-rotated",
          runOrdinal: 2,
          turnOrdinal: 2,
          runProviderThreadId: "pt-rotated",
          runPayload: {
            modelSelection: { instanceId: "acpRegistry_devin", model: "gpt-6-2-astra-medium" },
          },
          attemptPayload: { nativeThreadId: "native-attempt-shadowed" },
          turn: {
            nativeThreadRef: {
              driver: "acpRegistry",
              nativeId: "native-turn-direct",
              strength: "strong",
            },
          },
        });
        yield* seedAttemptWithTurn({
          runId: "run-rot-3",
          attemptId: "attempt-rot-3",
          turnId: "turn-thread-fallback",
          threadId: "thread-rotated",
          providerThreadId: "pt-rotated",
          runOrdinal: 3,
          turnOrdinal: 3,
          attemptPayload: { nativeThreadId: "   " },
        });

        yield* seedProviderThread({
          providerThreadId: "pt-session-fallback",
          providerSessionId: "  ec-session-only  ",
          payloadJson: encodeJson({
            nativeThreadRef: { driver: "acpRegistry", nativeId: "  ", strength: "weak" },
          }),
        });
        yield* seedProviderTurn({
          turnId: "turn-session-fallback",
          providerThreadId: "pt-session-fallback",
        });

        yield* seedProviderThread({
          providerThreadId: "pt-blank-session",
          providerSessionId: "   ",
          payloadJson: "{}",
        });
        yield* seedProviderTurn({
          turnId: "turn-thread-id-fallback",
          providerThreadId: "pt-blank-session",
        });

        yield* seedProviderThread({
          providerThreadId: "pt-local-devin",
          threadId: "thread-local-devin",
          providerInstanceId: "local-devin",
          providerSessionId: "ec-local-session",
          payloadJson: "{}",
        });
        yield* seedAttemptWithTurn({
          runId: "run-local-1",
          attemptId: "attempt-local-1",
          turnId: "turn-local-devin",
          threadId: "thread-local-devin",
          providerThreadId: "pt-local-devin",
          providerInstanceId: "local-devin",
          runPayload: {
            modelSelection: { instanceId: "local-devin", model: "claude-sonnet-4-6" },
          },
          attemptPayload: { nativeThreadId: "native-local-session" },
        });

        const result = yield* read(["local-devin"]);
        assert.strictEqual(result.malformed, 0);
        const byTurn = indexByTurnId(result);
        assert.deepStrictEqual(byTurn.get("turn-direct"), {
          sessionId: "native-turn-direct",
          requestedModel: "gpt-6-2-astra-medium",
        });
        assert.deepStrictEqual(byTurn.get("turn-attempt"), {
          sessionId: "native-original",
          requestedModel: "claude-opus-4-6-high",
        });
        assert.deepStrictEqual(byTurn.get("turn-thread-fallback"), {
          sessionId: "native-current",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-session-fallback"), {
          sessionId: "ec-session-only",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-thread-id-fallback"), {
          sessionId: "pt-blank-session",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-local-devin"), {
          sessionId: "native-local-session",
          requestedModel: "claude-sonnet-4-6",
        });
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("rejects unrelated attempt and run joins while preserving valid turns", () =>
    Effect.gen(function* () {
      yield* seedProviderThread({
        providerThreadId: "pt-scope",
        threadId: "thread-scope",
        providerSessionId: "ec-scope",
        payloadJson: encodeJson({
          nativeThreadRef: {
            driver: "acpRegistry",
            nativeId: "native-scope-thread",
            strength: "strong",
          },
        }),
      });

      yield* seedRun({
        runId: "run-wrong-attempt-thread",
        threadId: "thread-other",
        payloadJson: encodeJson({ modelSelection: { model: "claude-opus-4-6" } }),
      });
      yield* seedRunAttempt({
        attemptId: "attempt-wrong-thread",
        threadId: "thread-other",
        runId: "run-wrong-attempt-thread",
        providerThreadId: "pt-scope",
        payloadJson: encodeJson({ nativeThreadId: "native-wrong-thread" }),
      });
      yield* seedProviderTurn({
        turnId: "turn-wrong-attempt-thread",
        providerThreadId: "pt-scope",
        threadId: "thread-scope",
        runAttemptId: "attempt-wrong-thread",
        ordinal: 1,
      });

      yield* seedRun({
        runId: "run-wrong-attempt-instance",
        threadId: "thread-scope",
        ordinal: 1,
        providerInstanceId: "acpRegistry_kimi",
        payloadJson: encodeJson({ modelSelection: { model: "claude-opus-4-6" } }),
      });
      yield* seedRunAttempt({
        attemptId: "attempt-wrong-instance",
        threadId: "thread-scope",
        runId: "run-wrong-attempt-instance",
        providerThreadId: "pt-scope",
        providerInstanceId: "acpRegistry_kimi",
        payloadJson: encodeJson({ nativeThreadId: "native-wrong-instance" }),
      });
      yield* seedProviderTurn({
        turnId: "turn-wrong-attempt-instance",
        providerThreadId: "pt-scope",
        threadId: "thread-scope",
        runAttemptId: "attempt-wrong-instance",
        ordinal: 2,
      });

      yield* seedRun({
        runId: "run-wrong-thread",
        threadId: "thread-other-run",
        payloadJson: encodeJson({ modelSelection: { model: "claude-opus-4-6" } }),
      });
      yield* seedRunAttempt({
        attemptId: "attempt-run-wrong-thread",
        threadId: "thread-scope",
        runId: "run-wrong-thread",
        providerThreadId: "pt-scope",
        payloadJson: encodeJson({ nativeThreadId: "native-kept-1" }),
      });
      yield* seedProviderTurn({
        turnId: "turn-run-wrong-thread",
        providerThreadId: "pt-scope",
        threadId: "thread-scope",
        runAttemptId: "attempt-run-wrong-thread",
        ordinal: 3,
      });

      yield* seedRun({
        runId: "run-wrong-instance",
        threadId: "thread-scope",
        ordinal: 2,
        providerInstanceId: "acpRegistry_devin_2",
        payloadJson: encodeJson({ modelSelection: { model: "claude-opus-4-6" } }),
      });
      yield* seedRunAttempt({
        attemptId: "attempt-run-wrong-instance",
        threadId: "thread-scope",
        runId: "run-wrong-instance",
        providerThreadId: "pt-scope",
        payloadJson: encodeJson({ nativeThreadId: "native-kept-2" }),
      });
      yield* seedProviderTurn({
        turnId: "turn-run-wrong-instance",
        providerThreadId: "pt-scope",
        threadId: "thread-scope",
        runAttemptId: "attempt-run-wrong-instance",
        ordinal: 4,
      });

      yield* seedRun({
        runId: "run-wrong-provider-thread",
        threadId: "thread-scope",
        ordinal: 3,
        providerThreadId: "pt-different",
        payloadJson: encodeJson({ modelSelection: { model: "claude-opus-4-6" } }),
      });
      yield* seedRunAttempt({
        attemptId: "attempt-run-wrong-provider-thread",
        threadId: "thread-scope",
        runId: "run-wrong-provider-thread",
        providerThreadId: "pt-scope",
        payloadJson: encodeJson({ nativeThreadId: "native-kept-3" }),
      });
      yield* seedProviderTurn({
        turnId: "turn-run-wrong-provider-thread",
        providerThreadId: "pt-scope",
        threadId: "thread-scope",
        runAttemptId: "attempt-run-wrong-provider-thread",
        ordinal: 5,
      });

      yield* seedRun({
        runId: "run-blank-model",
        threadId: "thread-scope",
        ordinal: 4,
        providerThreadId: "pt-scope",
        payloadJson: encodeJson({ modelSelection: { model: "   " } }),
      });
      yield* seedRunAttempt({
        attemptId: "attempt-blank-model",
        threadId: "thread-scope",
        runId: "run-blank-model",
        providerThreadId: "pt-scope",
        payloadJson: encodeJson({ nativeThreadId: "native-kept-4" }),
      });
      yield* seedProviderTurn({
        turnId: "turn-blank-model",
        providerThreadId: "pt-scope",
        threadId: "thread-scope",
        runAttemptId: "attempt-blank-model",
        ordinal: 6,
      });

      const result = yield* read();
      assert.strictEqual(result.malformed, 0);
      const byTurn = indexByTurnId(result);
      assert.deepStrictEqual(byTurn.get("turn-wrong-attempt-thread"), {
        sessionId: "native-scope-thread",
        requestedModel: undefined,
      });
      assert.deepStrictEqual(byTurn.get("turn-wrong-attempt-instance"), {
        sessionId: "native-scope-thread",
        requestedModel: undefined,
      });
      assert.deepStrictEqual(byTurn.get("turn-run-wrong-thread"), {
        sessionId: "native-kept-1",
        requestedModel: undefined,
      });
      assert.deepStrictEqual(byTurn.get("turn-run-wrong-instance"), {
        sessionId: "native-kept-2",
        requestedModel: undefined,
      });
      assert.deepStrictEqual(byTurn.get("turn-run-wrong-provider-thread"), {
        sessionId: "native-kept-3",
        requestedModel: undefined,
      });
      assert.deepStrictEqual(byTurn.get("turn-blank-model"), {
        sessionId: "native-kept-4",
        requestedModel: undefined,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "guards invalid and non-string JSON in attempts, runs and threads without dropping valid turns",
    () =>
      Effect.gen(function* () {
        yield* seedProviderThread({
          providerThreadId: "pt-corrupt-side",
          threadId: "thread-corrupt-side",
          providerSessionId: "ec-corrupt-side",
          payloadJson: "{invalid-thread-json",
        });
        yield* seedRun({
          runId: "run-good-model",
          threadId: "thread-corrupt-side",
          ordinal: 1,
          payloadJson: encodeJson({ modelSelection: { model: "claude-opus-4-6" } }),
        });
        yield* seedRunAttempt({
          attemptId: "attempt-invalid-json",
          threadId: "thread-corrupt-side",
          runId: "run-good-model",
          providerThreadId: "pt-corrupt-side",
          payloadJson: "{invalid-attempt-json",
        });
        yield* seedProviderTurn({
          turnId: "turn-invalid-attempt-json",
          providerThreadId: "pt-corrupt-side",
          threadId: "thread-corrupt-side",
          runAttemptId: "attempt-invalid-json",
          ordinal: 1,
        });

        yield* seedRun({
          runId: "run-invalid-json",
          threadId: "thread-corrupt-side",
          ordinal: 2,
          payloadJson: "{invalid-run-json",
        });
        yield* seedRunAttempt({
          attemptId: "attempt-nonstring-json",
          threadId: "thread-corrupt-side",
          runId: "run-invalid-json",
          providerThreadId: "pt-corrupt-side",
          payloadJson: encodeJson({ nativeThreadId: { nested: "bad" } }),
        });
        yield* seedProviderTurn({
          turnId: "turn-nonstring-and-bad-run",
          providerThreadId: "pt-corrupt-side",
          threadId: "thread-corrupt-side",
          runAttemptId: "attempt-nonstring-json",
          ordinal: 2,
        });

        yield* seedProviderThread({
          providerThreadId: "pt-nonstring-thread",
          threadId: "thread-nonstring-thread",
          providerSessionId: "ec-nonstring-fallback",
          payloadJson: encodeJson({ nativeThreadRef: { nativeId: ["not-a-string"] } }),
        });
        yield* seedRun({
          runId: "run-nonstring-model",
          threadId: "thread-nonstring-thread",
          payloadJson: encodeJson({ modelSelection: { model: { bad: true } } }),
        });
        yield* seedRunAttempt({
          attemptId: "attempt-nonstring-model",
          threadId: "thread-nonstring-thread",
          runId: "run-nonstring-model",
          providerThreadId: "pt-nonstring-thread",
          payloadJson: encodeJson({ nativeThreadId: 12345 }),
        });
        yield* seedProviderTurn({
          turnId: "turn-nonstring-thread-and-model",
          providerThreadId: "pt-nonstring-thread",
          threadId: "thread-nonstring-thread",
          runAttemptId: "attempt-nonstring-model",
        });

        yield* seedProviderThread({ providerThreadId: "pt-malformed-turn" });
        yield* seedProviderTurn({
          turnId: "turn-malformed-schema",
          providerThreadId: "pt-malformed-turn",
          payloadJson: encodeJson({ invalidShape: true }),
        });

        const result = yield* read();
        assert.strictEqual(result.malformed, 1);
        const byTurn = indexByTurnId(result);
        assert.deepStrictEqual(byTurn.get("turn-invalid-attempt-json"), {
          sessionId: "ec-corrupt-side",
          requestedModel: "claude-opus-4-6",
        });
        assert.deepStrictEqual(byTurn.get("turn-nonstring-and-bad-run"), {
          sessionId: "ec-corrupt-side",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-nonstring-thread-and-model"), {
          sessionId: "ec-nonstring-fallback",
          requestedModel: undefined,
        });
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "deduplicates matched saved turns against ATIF and native sessions.db and guards generic requested models",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "devin-orchestration-usage-",
        });

        // Turn 1 ran on native-1 before the provider thread rotated to native-rotated.
        yield* seedProviderThread({
          providerThreadId: "pt-1",
          threadId: "thread-1",
          providerSessionId: "ec-1",
          payloadJson: encodeJson({
            nativeThreadRef: {
              driver: "acpRegistry",
              nativeId: "native-rotated",
              strength: "strong",
            },
          }),
        });
        yield* seedRun({
          runId: "run-1",
          threadId: "thread-1",
          payloadJson: encodeJson({
            modelSelection: { instanceId: "acpRegistry_devin", model: "claude-opus-4-6-high" },
          }),
        });
        yield* seedRunAttempt({
          attemptId: "attempt-1",
          threadId: "thread-1",
          runId: "run-1",
          providerThreadId: "pt-1",
          providerTurnId: null,
          payloadJson: encodeJson({ nativeThreadId: "native-1" }),
        });
        yield* seedProviderTurn({
          turnId: "turn-1",
          providerThreadId: "pt-1",
          threadId: "thread-1",
          runAttemptId: "attempt-1",
          turn: {
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: 9000,
              outputTokens: 900,
            },
          },
        });

        yield* seedProviderThread({
          providerThreadId: "pt-2",
          threadId: "thread-2",
          providerSessionId: "ec-2",
        });
        yield* seedRun({
          runId: "run-2",
          threadId: "thread-2",
          payloadJson: encodeJson({
            modelSelection: { instanceId: "acpRegistry_devin", model: "gpt-6-2-astra-medium" },
          }),
        });
        yield* seedRunAttempt({
          attemptId: "attempt-2",
          threadId: "thread-2",
          runId: "run-2",
          providerThreadId: "pt-2",
          payloadJson: encodeJson({ nativeThreadId: "native-2" }),
        });
        yield* seedProviderTurn({
          turnId: "turn-2",
          providerThreadId: "pt-2",
          threadId: "thread-2",
          runAttemptId: "attempt-2",
          turn: {
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: 3000,
              outputTokens: 300,
            },
          },
        });

        yield* seedProviderThread({
          providerThreadId: "pt-3",
          threadId: "thread-3",
          providerSessionId: "ec-3",
        });
        yield* seedRun({
          runId: "run-3",
          threadId: "thread-3",
          payloadJson: encodeJson({
            modelSelection: { instanceId: "acpRegistry_devin", model: "devin-default" },
          }),
        });
        yield* seedRunAttempt({
          attemptId: "attempt-3",
          threadId: "thread-3",
          runId: "run-3",
          providerThreadId: "pt-3",
          payloadJson: encodeJson({ nativeThreadId: "native-3" }),
        });
        yield* seedProviderTurn({
          turnId: "turn-3",
          providerThreadId: "pt-3",
          threadId: "thread-3",
          runAttemptId: "attempt-3",
          turn: {
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: 450,
              outputTokens: 50,
            },
          },
        });

        yield* seedProviderThread({
          providerThreadId: "pt-4",
          threadId: "thread-4",
          providerSessionId: "ec-4",
        });
        yield* seedRun({
          runId: "run-4",
          threadId: "thread-4",
          payloadJson: encodeJson({
            modelSelection: { instanceId: "acpRegistry_devin", model: "claude-opus-4-6-high" },
          }),
        });
        yield* seedRunAttempt({
          attemptId: "attempt-4",
          threadId: "thread-4",
          runId: "run-4",
          providerThreadId: "pt-4",
          payloadJson: encodeJson({ nativeThreadId: "native-4" }),
        });
        yield* seedProviderTurn({
          turnId: "turn-4",
          providerThreadId: "pt-4",
          threadId: "thread-4",
          runAttemptId: "attempt-4",
          turn: {
            model: "swe-2-high",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: 350,
              outputTokens: 50,
            },
          },
        });

        yield* seedProviderThread({ providerThreadId: "pt-partial" });
        yield* seedProviderTurn({
          turnId: "turn-partial-bad",
          providerThreadId: "pt-partial",
          payloadJson: encodeJson({ bad: true }),
        });

        const usageReader = AcpRegistryDriver.usage;
        if (usageReader === undefined || usageReader.kind !== "scan") {
          return assert.fail("expected scan usage reader for AcpRegistryDriver");
        }
        const scan = () =>
          usageReader.scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("acpRegistry_devin"),
                configured: true,
                config: {
                  ...AcpRegistryDriver.defaultConfig(),
                  agentId: "devin",
                },
                environment: { DEVIN_CONFIG_DIR: configDir },
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs: Date.parse("2026-07-01T00:00:00Z"),
            retentionCutoffMs: 0,
            awaitRefresh: false,
          });

        const initialScans = yield* scan();
        const initialOrchestration = initialScans.find(
          (entry) => entry.dir === "orchestration:devin",
        );
        assert.strictEqual(initialOrchestration?.status, "partial");
        const initialRecords = initialScans.flatMap(
          (entry) => entry.files?.flatMap((file) => file.records) ?? [],
        );
        assert.strictEqual(
          initialRecords.reduce((sum, record) => sum + totalTokens(record.totals), 0),
          9900 + 3300 + 500 + 400,
        );
        const initialBySession = new Map(
          initialRecords.map((record) => [
            record.sessionId,
            { model: record.model, rateModel: record.rateModel },
          ]),
        );
        assert.deepStrictEqual(initialBySession.get("native-1"), {
          model: "claude-opus-4-6-high",
          rateModel: "claude-opus-4-6",
        });
        assert.deepStrictEqual(initialBySession.get("native-2"), {
          model: "gpt-6-2-astra-medium",
          rateModel: "gpt-6.2-astra",
        });
        assert.deepStrictEqual(initialBySession.get("native-3"), {
          model: "devin",
          rateModel: "devin",
        });
        assert.deepStrictEqual(initialBySession.get("native-4"), {
          model: "swe-2-high",
          rateModel: "swe-2",
        });

        const transcriptsDir = path.join(configDir, "cli", "transcripts");
        yield* fileSystem.makeDirectory(transcriptsDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(transcriptsDir, "native-1.json"),
          encodeJson({
            schema_version: "ATIF-v1.7",
            session_id: "native-1",
            agent: { name: "devin", model_name: "swe-2-high" },
            steps: [
              {
                step_id: 1,
                timestamp: "2026-08-01T10:00:00Z",
                metrics: { prompt_tokens: 1000, completion_tokens: 50, cached_tokens: 0 },
              },
            ],
          }),
        );

        const withAtif = yield* scan();
        const atifRecords = withAtif.flatMap(
          (entry) => entry.files?.flatMap((file) => file.records) ?? [],
        );
        assert.strictEqual(
          atifRecords.reduce((sum, record) => sum + totalTokens(record.totals), 0),
          1050 + 3300 + 500 + 400,
        );

        const dbPath = path.join(configDir, "cli", "sessions.db");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const db = yield* Layer.build(NodeSqliteClient.layer({ filename: dbPath })).pipe(
              Effect.map(Context.get(SqlClient.SqlClient)),
            );
            yield* db.unsafe(
              "CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, node_id TEXT, created_at REAL, chat_message TEXT)",
            );
            yield* db.unsafe(
              "INSERT INTO message_nodes (row_id, session_id, node_id, created_at, chat_message) VALUES (?, ?, ?, ?, ?)",
              [
                1,
                "native-1",
                "node-1",
                Math.floor(Date.parse("2026-08-01T10:00:00Z") / 1000),
                encodeJson({
                  role: "assistant",
                  message_id: "msg-1",
                  metadata: {
                    request_id: "req-1",
                    created_at: "2026-08-01T10:00:00Z",
                    generation_model: "claude-opus-4-6-high",
                    metrics: {
                      input_tokens: 400,
                      cache_read_tokens: 0,
                      cache_creation_tokens: 0,
                      output_tokens: 100,
                    },
                  },
                }),
              ],
            );
          }),
        );

        const withNativeDb = yield* scan();
        const nativeDbRecords = withNativeDb.flatMap(
          (entry) => entry.files?.flatMap((file) => file.records) ?? [],
        );
        assert.strictEqual(
          nativeDbRecords.reduce((sum, record) => sum + totalTokens(record.totals), 0),
          500 + 3300 + 500 + 400,
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(testLayer, NodeServices.layer))),
  );

  it.effect(
    "guards projected models across restarts, recovers superseded attempt models from indexed running events, and rejects foreign app-thread joins",
    () =>
      Effect.gen(function* () {
        // 1. Restarted run with no event history: superseded attempt A withholds model B; active B keeps model B.
        yield* seedProviderThread({
          providerThreadId: "pt-restart-no-ev",
          threadId: "thread-restart-no-ev",
          providerSessionId: "ec-restart-no-ev",
        });
        yield* seedAttemptWithTurn({
          runId: "run-no-ev",
          attemptId: "attempt-no-ev-a",
          turnId: "turn-no-ev-a",
          threadId: "thread-restart-no-ev",
          providerThreadId: "pt-restart-no-ev",
          attemptOrdinal: 1,
          turnOrdinal: 1,
          runProviderThreadId: "pt-restart-no-ev",
          runPayload: {
            activeAttemptId: "attempt-no-ev-b",
            modelSelection: { instanceId: "acpRegistry_devin", model: "gpt-6-2-astra-medium" },
          },
          attemptPayload: { nativeThreadId: "native-no-ev-a" },
          turn: {
            status: "interrupted",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "partial",
              hasSubagents: false,
              inputTokens: 600,
              cachedInputTokens: 300,
              outputTokens: 45,
            },
          },
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-no-ev",
          attemptId: "attempt-no-ev-b",
          turnId: "turn-no-ev-b",
          threadId: "thread-restart-no-ev",
          providerThreadId: "pt-restart-no-ev",
          attemptOrdinal: 2,
          turnOrdinal: 2,
          attemptPayload: { nativeThreadId: "native-no-ev-b" },
        });

        // 2. Restarted run with historical events: ignore foreign/corrupt/pending events and later model changes.
        yield* seedProviderThread({
          providerThreadId: "pt-restart-ev",
          threadId: "thread-restart-ev",
          providerSessionId: "ec-restart-ev",
        });
        yield* seedAttemptWithTurn({
          runId: "run-ev",
          attemptId: "attempt-ev-a",
          turnId: "turn-ev-a",
          threadId: "thread-restart-ev",
          providerThreadId: "pt-restart-ev",
          attemptOrdinal: 1,
          turnOrdinal: 1,
          runProviderThreadId: "pt-restart-ev",
          runPayload: {
            activeAttemptId: "attempt-ev-b",
            modelSelection: { instanceId: "acpRegistry_devin", model: "gpt-6-2-astra-medium" },
          },
          attemptPayload: { nativeThreadId: "native-ev-a" },
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-ev",
          attemptId: "attempt-ev-b",
          turnId: "turn-ev-b",
          threadId: "thread-restart-ev",
          providerThreadId: "pt-restart-ev",
          attemptOrdinal: 2,
          turnOrdinal: 2,
          attemptPayload: { nativeThreadId: "native-ev-b" },
        });
        const validEventBase = {
          id: "run-ev",
          threadId: "thread-restart-ev",
          providerInstanceId: "acpRegistry_devin",
          providerThreadId: "pt-restart-ev",
          activeAttemptId: "attempt-ev-a",
          status: "running",
        };
        const noiseEvents: ReadonlyArray<{
          readonly aggregateKind?: string;
          readonly applicationEventVersion?: number;
          readonly streamId?: string;
          readonly payload: string;
        }> = [
          {
            aggregateKind: "project",
            payload: encodeJson({ ...validEventBase, modelSelection: { model: "wrong-kind" } }),
          },
          {
            applicationEventVersion: 1,
            payload: encodeJson({ ...validEventBase, modelSelection: { model: "wrong-ver" } }),
          },
          {
            streamId: "thread-other-stream",
            payload: encodeJson({ ...validEventBase, modelSelection: { model: "wrong-stream" } }),
          },
          {
            payload: encodeJson({
              ...validEventBase,
              threadId: "thread-other",
              modelSelection: { model: "wrong-thread" },
            }),
          },
          {
            payload: encodeJson({
              ...validEventBase,
              providerInstanceId: "acpRegistry_devin_2",
              modelSelection: { model: "wrong-instance" },
            }),
          },
          {
            payload: encodeJson({
              ...validEventBase,
              id: "run-other",
              modelSelection: { model: "wrong-run" },
            }),
          },
          {
            payload: encodeJson({
              ...validEventBase,
              providerThreadId: "pt-other",
              modelSelection: { model: "wrong-pt" },
            }),
          },
          {
            payload: encodeJson({
              ...validEventBase,
              activeAttemptId: "attempt-ev-b",
              modelSelection: { model: "wrong-attempt" },
            }),
          },
          {
            payload: encodeJson({
              ...validEventBase,
              status: "pending",
              modelSelection: { model: "wrong-status" },
            }),
          },
          { payload: "{broken-event-json" },
        ];
        for (const [index, entry] of noiseEvents.entries()) {
          yield* seedRunUpdatedEvent({
            eventId: `ev-noise-${index}`,
            ...(entry.aggregateKind === undefined ? {} : { aggregateKind: entry.aggregateKind }),
            ...(entry.applicationEventVersion === undefined
              ? {}
              : { applicationEventVersion: entry.applicationEventVersion }),
            streamId: entry.streamId ?? "thread-restart-ev",
            streamVersion: index + 1,
            payloadJson: entry.payload,
          });
        }
        // First valid running event (no modelSelection.providerInstanceId) wins over a later sequence with earlier timestamp.
        yield* seedRunUpdatedEvent({
          eventId: "ev-first-running",
          streamId: "thread-restart-ev",
          streamVersion: 20,
          occurredAt: "2026-08-01T10:05:00Z",
          payloadJson: encodeJson({
            ...validEventBase,
            modelSelection: { model: "swe-2-1-medium" },
          }),
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-later-change",
          streamId: "thread-restart-ev",
          streamVersion: 21,
          occurredAt: "2026-08-01T10:01:00Z",
          payloadJson: encodeJson({
            ...validEventBase,
            modelSelection: { model: "gpt-6-2-astra-medium" },
          }),
        });

        // 3. First matching running event with non-text model must stop and NOT fall through to a later running event.
        yield* seedAttemptWithTurn({
          runId: "run-bad-first",
          attemptId: "attempt-bad-first-a",
          turnId: "turn-bad-first-a",
          threadId: "thread-restart-ev",
          providerThreadId: "pt-restart-ev",
          runOrdinal: 2,
          attemptOrdinal: 1,
          turnOrdinal: 3,
          runPayload: {
            activeAttemptId: "attempt-bad-first-b",
            modelSelection: { model: "gpt-6-2-astra-medium" },
          },
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-bad-first-1",
          streamId: "thread-restart-ev",
          streamVersion: 30,
          payloadJson: encodeJson({
            id: "run-bad-first",
            threadId: "thread-restart-ev",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-restart-ev",
            activeAttemptId: "attempt-bad-first-a",
            status: "running",
            modelSelection: { model: { invalid: true } },
          }),
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-bad-first-2",
          streamId: "thread-restart-ev",
          streamVersion: 31,
          payloadJson: encodeJson({
            id: "run-bad-first",
            threadId: "thread-restart-ev",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-restart-ev",
            activeAttemptId: "attempt-bad-first-a",
            status: "running",
            modelSelection: { model: "claude-opus-4-6" },
          }),
        });

        // 4. Legacy missing/null activeAttemptId: single ordinal-1 keeps projected model; multi-attempt or non-text withholds it.
        yield* seedProviderThread({
          providerThreadId: "pt-legacy",
          threadId: "thread-legacy",
        });
        yield* seedAttemptWithTurn({
          runId: "run-legacy-single",
          attemptId: "attempt-legacy-single",
          turnId: "turn-legacy-single",
          threadId: "thread-legacy",
          providerThreadId: "pt-legacy",
          runOrdinal: 1,
          attemptOrdinal: 1,
          turnOrdinal: 1,
          runPayload: { activeAttemptId: null, modelSelection: { model: "claude-sonnet-4-6" } },
        });
        yield* seedAttemptWithTurn({
          runId: "run-legacy-multi",
          attemptId: "attempt-legacy-multi-1",
          turnId: "turn-legacy-multi-1",
          threadId: "thread-legacy",
          providerThreadId: "pt-legacy",
          runOrdinal: 2,
          attemptOrdinal: 1,
          turnOrdinal: 2,
          runPayload: { modelSelection: { model: "gpt-6-2-astra-medium" } },
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-legacy-multi",
          attemptId: "attempt-legacy-multi-2",
          turnId: "turn-legacy-multi-2",
          threadId: "thread-legacy",
          providerThreadId: "pt-legacy",
          attemptOrdinal: 2,
          turnOrdinal: 3,
        });
        yield* seedAttemptWithTurn({
          runId: "run-non-text-active",
          attemptId: "attempt-non-text-active",
          turnId: "turn-non-text-active",
          threadId: "thread-legacy",
          providerThreadId: "pt-legacy",
          runOrdinal: 3,
          attemptOrdinal: 1,
          turnOrdinal: 4,
          runPayload: { activeAttemptId: 42, modelSelection: { model: "gpt-6-2-astra-medium" } },
        });

        // 5. Nullable thread.thread_id is preserved; conflicting non-null thread.thread_id is rejected.
        yield* seedProviderThread({
          providerThreadId: "pt-null-owner",
          threadId: null,
          providerSessionId: "session-null-owner",
        });
        yield* seedProviderTurn({
          turnId: "turn-null-owner",
          providerThreadId: "pt-null-owner",
          threadId: "thread-any",
        });
        yield* seedProviderThread({
          providerThreadId: "pt-conflict-owner",
          threadId: "thread-owner-a",
          providerSessionId: "session-conflict-owner",
        });
        yield* seedProviderTurn({
          turnId: "turn-conflict-owner",
          providerThreadId: "pt-conflict-owner",
          threadId: "thread-owner-b",
        });

        const result = yield* read();
        assert.strictEqual(result.malformed, 0);
        const byTurn = indexByTurnId(result);

        assert.deepStrictEqual(byTurn.get("turn-no-ev-a"), {
          sessionId: "native-no-ev-a",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-no-ev-b"), {
          sessionId: "native-no-ev-b",
          requestedModel: "gpt-6-2-astra-medium",
        });
        assert.deepStrictEqual(byTurn.get("turn-ev-a"), {
          sessionId: "native-ev-a",
          requestedModel: "swe-2-1-medium",
        });
        assert.deepStrictEqual(byTurn.get("turn-ev-b"), {
          sessionId: "native-ev-b",
          requestedModel: "gpt-6-2-astra-medium",
        });
        assert.deepStrictEqual(byTurn.get("turn-bad-first-a"), {
          sessionId: "ec-restart-ev",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-legacy-single"), {
          sessionId: "session-pt-legacy",
          requestedModel: "claude-sonnet-4-6",
        });
        assert.deepStrictEqual(byTurn.get("turn-legacy-multi-1"), {
          sessionId: "session-pt-legacy",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-legacy-multi-2"), {
          sessionId: "session-pt-legacy",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-non-text-active"), {
          sessionId: "session-pt-legacy",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-null-owner"), {
          sessionId: "session-null-owner",
          requestedModel: undefined,
        });
        assert.isUndefined(byTurn.get("turn-conflict-owner"));
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "excludes configured non-Devin instances sharing the Devin prefix while preserving historical, unknown and local Devin instances",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const emptyDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "devin-exclusion-test-",
        });
        const entries = [
          { pt: "pt-reg", id: "acpRegistry_devin", session: "sess-reg", tokens: 100 },
          { pt: "pt-kimi-prefixed", id: "acpRegistry_devin_2", session: "sess-kimi", tokens: 110 },
          { pt: "pt-hist", id: "acpRegistry_devin_3", session: "sess-hist", tokens: 120 },
          { pt: "pt-local-kimi", id: "acpRegistry_devin_local_k", session: "sess-lk", tokens: 130 },
          { pt: "pt-unknown", id: "acpRegistry_devin_unknown", session: "sess-unk", tokens: 140 },
          { pt: "pt-local-devin", id: "acpRegistry_local_custom", session: "sess-ld", tokens: 150 },
        ];
        for (const item of entries) {
          yield* seedProviderThread({
            providerThreadId: item.pt,
            providerInstanceId: item.id,
            providerSessionId: item.session,
          });
          yield* seedProviderTurn({
            turnId: `turn-${item.pt}`,
            providerThreadId: item.pt,
            turn: {
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                hasSubagents: false,
                inputTokens: item.tokens,
                outputTokens: 0,
              },
            },
          });
        }

        const usageReader = AcpRegistryDriver.usage;
        if (usageReader === undefined || usageReader.kind !== "scan") {
          return assert.fail("expected scan usage reader for AcpRegistryDriver");
        }
        const scans = yield* usageReader.scan({
          instances: [
            {
              instanceId: ProviderInstanceId.make("acpRegistry_devin"),
              configured: true,
              config: { ...AcpRegistryDriver.defaultConfig(), agentId: "devin" },
              environment: { DEVIN_CONFIG_DIR: emptyDir },
            },
            {
              instanceId: ProviderInstanceId.make("acpRegistry_devin_2"),
              configured: true,
              config: { ...AcpRegistryDriver.defaultConfig(), agentId: "kimi" },
              environment: { DEVIN_CONFIG_DIR: emptyDir },
            },
            {
              instanceId: ProviderInstanceId.make("acpRegistry_devin_local_k"),
              configured: true,
              config: {
                ...AcpRegistryDriver.defaultConfig(),
                source: "local",
                commandPath: "/usr/bin/kimi",
              },
              environment: { DEVIN_CONFIG_DIR: emptyDir },
            },
            {
              instanceId: ProviderInstanceId.make("acpRegistry_devin_unknown"),
              configured: true,
              config: undefined,
              environment: { DEVIN_CONFIG_DIR: emptyDir },
            },
            {
              instanceId: ProviderInstanceId.make("acpRegistry_local_custom"),
              configured: true,
              config: {
                ...AcpRegistryDriver.defaultConfig(),
                source: "local",
                commandPath: "/usr/local/bin/devin-cli",
              },
              environment: { DEVIN_CONFIG_DIR: emptyDir },
            },
          ],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: false,
        });
        const records = scans.flatMap(
          (entry) => entry.files?.flatMap((file) => file.records) ?? [],
        );
        assert.deepStrictEqual(records.map((record) => record.sessionId).sort(), [
          "sess-hist",
          "sess-ld",
          "sess-reg",
          "sess-unk",
        ]);
        assert.strictEqual(
          records.reduce((sum, record) => sum + totalTokens(record.totals), 0),
          100 + 120 + 140 + 150,
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(testLayer, NodeServices.layer))),
  );

  it.effect(
    "recovers superseded attempt models across provider handoffs while enforcing app-thread run ownership",
    () =>
      Effect.gen(function* () {
        // 1. Handoff to a new Devin instance and provider thread: A recovers its first running model; B keeps projected model.
        yield* seedProviderThread({
          providerThreadId: "pt-handoff-a",
          threadId: "thread-handoff",
          providerInstanceId: "acpRegistry_devin",
          providerSessionId: "ec-handoff-a",
        });
        yield* seedProviderThread({
          providerThreadId: "pt-handoff-b",
          threadId: "thread-handoff",
          providerInstanceId: "acpRegistry_devin_2",
          providerSessionId: "ec-handoff-b",
        });
        yield* seedRun({
          runId: "run-handoff",
          threadId: "thread-handoff",
          providerInstanceId: "acpRegistry_devin_2",
          providerThreadId: "pt-handoff-b",
          payloadJson: encodeJson({
            activeAttemptId: "attempt-handoff-b",
            modelSelection: {
              instanceId: "acpRegistry_devin_2",
              model: "gpt-6-2-astra-medium",
            },
          }),
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-handoff",
          attemptId: "attempt-handoff-a",
          turnId: "turn-handoff-a",
          threadId: "thread-handoff",
          providerThreadId: "pt-handoff-a",
          providerInstanceId: "acpRegistry_devin",
          attemptOrdinal: 1,
          turnOrdinal: 1,
          attemptPayload: { nativeThreadId: "native-handoff-a" },
          turn: {
            status: "interrupted",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "partial",
              hasSubagents: false,
              inputTokens: 700,
              cachedInputTokens: 200,
              outputTokens: 55,
            },
          },
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-handoff",
          attemptId: "attempt-handoff-b",
          turnId: "turn-handoff-b",
          threadId: "thread-handoff",
          providerThreadId: "pt-handoff-b",
          providerInstanceId: "acpRegistry_devin_2",
          attemptOrdinal: 2,
          turnOrdinal: 2,
          attemptPayload: { nativeThreadId: "native-handoff-b" },
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-handoff-foreign",
          streamId: "thread-handoff",
          streamVersion: 1,
          payloadJson: encodeJson({
            id: "run-handoff",
            threadId: "thread-handoff",
            providerInstanceId: "acpRegistry_devin_2",
            providerThreadId: "pt-handoff-b",
            activeAttemptId: "attempt-handoff-a",
            status: "running",
            modelSelection: { model: "wrong-handoff-model" },
          }),
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-handoff-a-first",
          streamId: "thread-handoff",
          streamVersion: 2,
          payloadJson: encodeJson({
            id: "run-handoff",
            threadId: "thread-handoff",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-handoff-a",
            activeAttemptId: "attempt-handoff-a",
            status: "running",
            modelSelection: { model: "swe-2-1-medium" },
          }),
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-handoff-a-later",
          streamId: "thread-handoff",
          streamVersion: 3,
          payloadJson: encodeJson({
            id: "run-handoff",
            threadId: "thread-handoff",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-handoff-a",
            activeAttemptId: "attempt-handoff-a",
            status: "running",
            modelSelection: { model: "claude-opus-4-6" },
          }),
        });

        // 2. Handoff with absent or foreign event evidence leaves A present with partial tokens and unpriced.
        yield* seedProviderThread({
          providerThreadId: "pt-unpriced-a",
          threadId: "thread-handoff-unpriced",
          providerInstanceId: "acpRegistry_devin",
          providerSessionId: "ec-unpriced-a",
        });
        yield* seedProviderThread({
          providerThreadId: "pt-unpriced-b",
          threadId: "thread-handoff-unpriced",
          providerInstanceId: "acpRegistry_devin_2",
          providerSessionId: "ec-unpriced-b",
        });
        yield* seedRun({
          runId: "run-handoff-unpriced",
          threadId: "thread-handoff-unpriced",
          providerInstanceId: "acpRegistry_devin_2",
          providerThreadId: "pt-unpriced-b",
          payloadJson: encodeJson({
            activeAttemptId: "attempt-unpriced-b",
            modelSelection: {
              instanceId: "acpRegistry_devin_2",
              model: "gpt-6-2-astra-medium",
            },
          }),
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-handoff-unpriced",
          attemptId: "attempt-unpriced-a",
          turnId: "turn-unpriced-a",
          threadId: "thread-handoff-unpriced",
          providerThreadId: "pt-unpriced-a",
          providerInstanceId: "acpRegistry_devin",
          attemptOrdinal: 1,
          turnOrdinal: 1,
          attemptPayload: { nativeThreadId: "native-unpriced-a" },
          turn: {
            status: "interrupted",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "partial",
              hasSubagents: false,
              inputTokens: 320,
              outputTokens: 30,
            },
          },
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-handoff-unpriced",
          attemptId: "attempt-unpriced-b",
          turnId: "turn-unpriced-b",
          threadId: "thread-handoff-unpriced",
          providerThreadId: "pt-unpriced-b",
          providerInstanceId: "acpRegistry_devin_2",
          attemptOrdinal: 2,
          turnOrdinal: 2,
          attemptPayload: { nativeThreadId: "native-unpriced-b" },
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-unpriced-foreign-pt",
          streamId: "thread-handoff-unpriced",
          streamVersion: 1,
          payloadJson: encodeJson({
            id: "run-handoff-unpriced",
            threadId: "thread-handoff-unpriced",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-unpriced-b",
            activeAttemptId: "attempt-unpriced-a",
            status: "running",
            modelSelection: { model: "wrong-foreign-pt" },
          }),
        });

        // 3. Handoff to a non-Devin replacement keeps original Devin attempt A recoverable.
        yield* seedProviderThread({
          providerThreadId: "pt-handoff-devin",
          threadId: "thread-handoff-cursor",
          providerInstanceId: "acpRegistry_devin",
          providerSessionId: "ec-handoff-devin",
        });
        yield* seedProviderThread({
          providerThreadId: "pt-handoff-cursor",
          threadId: "thread-handoff-cursor",
          driver: "cursor",
          providerInstanceId: "cursor",
          providerSessionId: "ec-handoff-cursor",
        });
        yield* seedRun({
          runId: "run-handoff-cursor",
          threadId: "thread-handoff-cursor",
          providerInstanceId: "cursor",
          providerThreadId: "pt-handoff-cursor",
          payloadJson: encodeJson({
            activeAttemptId: "attempt-handoff-cursor",
            modelSelection: { instanceId: "cursor", model: "gpt-6-2-astra-medium" },
          }),
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-handoff-cursor",
          attemptId: "attempt-handoff-devin",
          turnId: "turn-handoff-devin",
          threadId: "thread-handoff-cursor",
          providerThreadId: "pt-handoff-devin",
          providerInstanceId: "acpRegistry_devin",
          attemptOrdinal: 1,
          turnOrdinal: 1,
          attemptPayload: { nativeThreadId: "native-handoff-devin" },
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-handoff-devin",
          streamId: "thread-handoff-cursor",
          streamVersion: 1,
          payloadJson: encodeJson({
            id: "run-handoff-cursor",
            threadId: "thread-handoff-cursor",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-handoff-devin",
            activeAttemptId: "attempt-handoff-devin",
            status: "running",
            modelSelection: { model: "claude-sonnet-4-6" },
          }),
        });

        // 4. Missing or foreign app-thread runs remain ineligible even when a stray matching event exists.
        yield* seedProviderThread({
          providerThreadId: "pt-missing-run",
          threadId: "thread-missing-run",
          providerInstanceId: "acpRegistry_devin",
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-missing",
          attemptId: "attempt-missing",
          turnId: "turn-missing",
          threadId: "thread-missing-run",
          providerThreadId: "pt-missing-run",
          attemptPayload: { nativeThreadId: "native-missing" },
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-stray-missing",
          streamId: "thread-missing-run",
          streamVersion: 1,
          payloadJson: encodeJson({
            id: "run-missing",
            threadId: "thread-missing-run",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-missing-run",
            activeAttemptId: "attempt-missing",
            status: "running",
            modelSelection: { model: "stray-missing-model" },
          }),
        });

        yield* seedProviderThread({
          providerThreadId: "pt-foreign-app",
          threadId: "thread-foreign-app",
          providerInstanceId: "acpRegistry_devin",
        });
        yield* seedRun({
          runId: "run-foreign-app",
          threadId: "thread-other-app",
          providerInstanceId: "acpRegistry_devin",
          providerThreadId: "pt-foreign-app",
          payloadJson: encodeJson({
            activeAttemptId: "attempt-foreign-app",
            modelSelection: { model: "foreign-projected-model" },
          }),
        });
        yield* seedAttemptWithTurn({
          skipRun: true,
          runId: "run-foreign-app",
          attemptId: "attempt-foreign-app",
          turnId: "turn-foreign-app",
          threadId: "thread-foreign-app",
          providerThreadId: "pt-foreign-app",
          attemptPayload: { nativeThreadId: "native-foreign-app" },
        });
        yield* seedRunUpdatedEvent({
          eventId: "ev-stray-foreign-app",
          streamId: "thread-foreign-app",
          streamVersion: 1,
          payloadJson: encodeJson({
            id: "run-foreign-app",
            threadId: "thread-foreign-app",
            providerInstanceId: "acpRegistry_devin",
            providerThreadId: "pt-foreign-app",
            activeAttemptId: "attempt-foreign-app",
            status: "running",
            modelSelection: { model: "stray-foreign-app-model" },
          }),
        });

        const result = yield* read();
        assert.strictEqual(result.malformed, 0);
        const byTurn = indexByTurnId(result);

        const handoffTurnA = result.turns.find((entry) => entry.turn.id === "turn-handoff-a");
        if (handoffTurnA === undefined) return assert.fail("expected turn-handoff-a");
        assert.strictEqual(handoffTurnA.sessionId, "native-handoff-a");
        assert.strictEqual(handoffTurnA.requestedModel, "swe-2-1-medium");
        assert.deepStrictEqual(handoffTurnA.turn.turnTokenUsage, {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 700,
          cachedInputTokens: 200,
          outputTokens: 55,
        });
        assert.deepStrictEqual(byTurn.get("turn-handoff-b"), {
          sessionId: "native-handoff-b",
          requestedModel: "gpt-6-2-astra-medium",
        });

        const unpricedTurnA = result.turns.find((entry) => entry.turn.id === "turn-unpriced-a");
        if (unpricedTurnA === undefined) return assert.fail("expected turn-unpriced-a");
        assert.strictEqual(unpricedTurnA.sessionId, "native-unpriced-a");
        assert.strictEqual(unpricedTurnA.requestedModel, undefined);
        assert.deepStrictEqual(unpricedTurnA.turn.turnTokenUsage, {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 320,
          outputTokens: 30,
        });
        assert.deepStrictEqual(byTurn.get("turn-unpriced-b"), {
          sessionId: "native-unpriced-b",
          requestedModel: "gpt-6-2-astra-medium",
        });

        assert.deepStrictEqual(byTurn.get("turn-handoff-devin"), {
          sessionId: "native-handoff-devin",
          requestedModel: "claude-sonnet-4-6",
        });
        assert.deepStrictEqual(byTurn.get("turn-missing"), {
          sessionId: "native-missing",
          requestedModel: undefined,
        });
        assert.deepStrictEqual(byTurn.get("turn-foreign-app"), {
          sessionId: "native-foreign-app",
          requestedModel: undefined,
        });
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("honors explicit allow priority with mixed included and excluded instance ids", () =>
    Effect.gen(function* () {
      const fixtures = [
        { pt: "pt-default", id: "acpRegistry_devin", session: "session-default" },
        { pt: "pt-hist", id: "acpRegistry_devin_hist", session: "session-hist" },
        { pt: "pt-excluded", id: "acpRegistry_devin_excluded", session: "session-excluded" },
        { pt: "pt-overlap", id: "acpRegistry_devin_overlap", session: "session-overlap" },
        { pt: "pt-local", id: "local-devin", session: "session-local" },
        { pt: "pt-local-overlap", id: "local-devin-overlap", session: "session-local-overlap" },
        { pt: "pt-kimi", id: "acpRegistry_kimi", session: "session-kimi" },
      ];
      for (const item of fixtures) {
        yield* seedProviderThread({
          providerThreadId: item.pt,
          providerInstanceId: item.id,
          providerSessionId: item.session,
        });
        yield* seedProviderTurn({ turnId: `turn-${item.pt}`, providerThreadId: item.pt });
      }

      const mixed = yield* read(
        ["local-devin", "local-devin-overlap", "acpRegistry_devin_overlap"],
        0,
        ["acpRegistry_devin_excluded", "acpRegistry_devin_overlap", "local-devin-overlap"],
      );
      assert.deepStrictEqual(mixed.turns.map(({ sessionId }) => sessionId).sort(), [
        "session-default",
        "session-hist",
        "session-local",
        "session-local-overlap",
        "session-overlap",
      ]);

      const excludeDefault = yield* read(["local-devin"], 0, [
        "acpRegistry_devin",
        "acpRegistry_devin_excluded",
      ]);
      assert.deepStrictEqual(excludeDefault.turns.map(({ sessionId }) => sessionId).sort(), [
        "session-hist",
        "session-local",
        "session-overlap",
      ]);

      const allowDefaultOverride = yield* read(["acpRegistry_devin", "local-devin"], 0, [
        "acpRegistry_devin",
        "acpRegistry_devin_excluded",
      ]);
      assert.deepStrictEqual(allowDefaultOverride.turns.map(({ sessionId }) => sessionId).sort(), [
        "session-default",
        "session-hist",
        "session-local",
        "session-overlap",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});
