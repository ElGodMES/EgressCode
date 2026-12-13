import { OrchestrationV2ProviderTurnJson } from "@egresscode/contracts";
import {
  DevinOrchestrationUsage,
  DevinOrchestrationUsageReadError,
  type DevinOrchestrationTurn,
  type DevinOrchestrationUsageResult,
} from "@egresscode/provider-acp-registry/server";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeTurn = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJson),
);

const STREAM_BATCH_SIZE = 900;

const nonBlank = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const attemptEventKey = (
  streamId: string,
  runId: string,
  attemptId: string,
  providerInstanceId: string,
  providerThreadId: string,
): string => JSON.stringify([streamId, runId, attemptId, providerInstanceId, providerThreadId]);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const read: DevinOrchestrationUsage["Service"]["read"] = Effect.fn(
    "DevinOrchestrationUsage.read",
  )(
    function* ({ instanceIds, excludedInstanceIds, windowStartMs }) {
      // Derived ids (`acpRegistry_devin`, `acpRegistry_devin_2`, ...) match without
      // settings unless explicitly configured as non-Devin; configured ids cover local installs.
      const includedSet = new Set(instanceIds);
      const extraIds = [...includedSet].filter(
        (id) => id !== "acpRegistry_devin" && !id.startsWith("acpRegistry_devin_"),
      );
      const excludedPrefixIds = [...new Set(excludedInstanceIds ?? [])].filter(
        (id) =>
          !includedSet.has(id) &&
          (id === "acpRegistry_devin" || id.startsWith("acpRegistry_devin_")),
      );
      // Provider threads can rotate native sessions across recovery; join the turn's
      // original attempt and run by PK and guard JSON so corrupt side rows stay safe.
      const rows = yield* sql<{
        readonly payload_json: string;
        readonly provider_session_id: string | null;
        readonly provider_thread_id: string;
        readonly provider_instance_id: string;
        readonly attempt_id: string | null;
        readonly attempt_thread_id: string | null;
        readonly attempt_run_id: string | null;
        readonly run_id: string | null;
        readonly attempt_native_thread_id: string | null;
        readonly thread_native_thread_id: string | null;
        readonly projected_model_trusted: number;
        readonly run_requested_model: string | null;
      }>`
      SELECT turn.payload_json AS payload_json,
        thread.provider_session_id AS provider_session_id,
        thread.provider_thread_id AS provider_thread_id,
        thread.provider_instance_id AS provider_instance_id,
        attempt.attempt_id AS attempt_id,
        attempt.thread_id AS attempt_thread_id,
        attempt.run_id AS attempt_run_id,
        run.run_id AS run_id,
        CASE
          WHEN json_valid(attempt.payload_json)
          THEN CASE
            WHEN json_type(attempt.payload_json, '$.nativeThreadId') = 'text'
            THEN json_extract(attempt.payload_json, '$.nativeThreadId')
          END
        END AS attempt_native_thread_id,
        CASE
          WHEN json_valid(thread.payload_json)
          THEN CASE
            WHEN json_type(thread.payload_json, '$.nativeThreadRef.nativeId') = 'text'
            THEN json_extract(thread.payload_json, '$.nativeThreadRef.nativeId')
          END
        END AS thread_native_thread_id,
        CASE
          WHEN attempt.attempt_id IS NOT NULL
            AND run.run_id IS NOT NULL
            AND (
              run.provider_thread_id IS NULL
              OR run.provider_thread_id = attempt.provider_thread_id
            )
            AND COALESCE(run.provider_instance_id, run.provider) = thread.provider_instance_id
            AND json_valid(run.payload_json)
          THEN CASE
            WHEN json_type(run.payload_json) = 'object'
              AND (
                (
                  json_type(run.payload_json, '$.activeAttemptId') = 'text'
                  AND json_extract(run.payload_json, '$.activeAttemptId') = attempt.attempt_id
                )
                OR (
                  (
                    json_type(run.payload_json, '$.activeAttemptId') IS NULL
                    OR json_type(run.payload_json, '$.activeAttemptId') = 'null'
                  )
                  AND attempt.attempt_ordinal = 1
                  AND NOT EXISTS (
                    SELECT 1
                    FROM orchestration_v2_projection_run_attempts AS sibling
                    WHERE sibling.run_id = attempt.run_id
                      AND sibling.attempt_ordinal > 1
                  )
                )
              )
            THEN 1
            ELSE 0
          END
          ELSE 0
        END AS projected_model_trusted,
        CASE
          WHEN json_valid(run.payload_json)
          THEN CASE
            WHEN json_type(run.payload_json, '$.modelSelection.model') = 'text'
            THEN json_extract(run.payload_json, '$.modelSelection.model')
          END
        END AS run_requested_model
      FROM orchestration_v2_projection_provider_threads AS thread
      JOIN orchestration_v2_projection_provider_turns AS turn
        ON turn.provider_thread_id = thread.provider_thread_id
        AND (thread.thread_id IS NULL OR thread.thread_id = turn.thread_id)
      LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
        AND attempt.thread_id = turn.thread_id
        AND attempt.provider_thread_id = turn.provider_thread_id
        AND COALESCE(attempt.provider_instance_id, attempt.provider) = thread.provider_instance_id
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = attempt.run_id
        AND run.thread_id = attempt.thread_id
      WHERE thread.driver = 'acpRegistry'
        AND (
          thread.provider_instance_id = 'acpRegistry_devin'
          OR thread.provider_instance_id GLOB 'acpRegistry_devin_*'
          ${extraIds.length === 0 ? sql`` : sql`OR thread.provider_instance_id IN ${sql.in(extraIds)}`}
        )
        ${excludedPrefixIds.length === 0 ? sql`` : sql`AND thread.provider_instance_id NOT IN ${sql.in(excludedPrefixIds)}`}
    `.pipe(NodeSqliteClient.readOnly);

      interface PendingTurn {
        readonly sessionId: string;
        readonly turn: DevinOrchestrationTurn["turn"];
        readonly projectedModel: string | null;
        readonly eventLookupKey: string | null;
      }
      const pending: PendingTurn[] = [];
      const neededKeys = new Set<string>();
      const neededStreamIds = new Set<string>();
      let malformed = 0;
      for (const row of rows) {
        const decoded = decodeTurn(row.payload_json);
        if (Option.isNone(decoded)) {
          malformed += 1;
          continue;
        }
        const turn = decoded.value;
        const timestamp = turn.completedAt ?? turn.startedAt;
        if (timestamp === null || DateTime.toEpochMillis(timestamp) < windowStartMs) continue;
        const sessionId =
          nonBlank(turn.nativeThreadRef?.nativeId) ??
          nonBlank(row.attempt_native_thread_id) ??
          nonBlank(row.thread_native_thread_id) ??
          nonBlank(row.provider_session_id) ??
          nonBlank(row.provider_thread_id) ??
          row.provider_thread_id;
        if (row.projected_model_trusted === 1) {
          pending.push({
            sessionId,
            turn,
            projectedModel: nonBlank(row.run_requested_model),
            eventLookupKey: null,
          });
        } else if (
          row.attempt_id !== null &&
          row.attempt_thread_id !== null &&
          row.attempt_run_id !== null &&
          row.run_id !== null
        ) {
          const eventLookupKey = attemptEventKey(
            row.attempt_thread_id,
            row.attempt_run_id,
            row.attempt_id,
            row.provider_instance_id,
            row.provider_thread_id,
          );
          neededKeys.add(eventLookupKey);
          neededStreamIds.add(row.attempt_thread_id);
          pending.push({ sessionId, turn, projectedModel: null, eventLookupKey });
        } else {
          pending.push({ sessionId, turn, projectedModel: null, eventLookupKey: null });
        }
      }

      // Superseded attempts cannot reuse the run's current modelSelection; recover their
      // first matching running selection in persisted sequence order via batched stream lookups.
      const firstRunningModelByAttempt = new Map<string, string | null>();
      if (neededStreamIds.size > 0) {
        const streamIds = [...neededStreamIds];
        for (let offset = 0; offset < streamIds.length; offset += STREAM_BATCH_SIZE) {
          const chunk = streamIds.slice(offset, offset + STREAM_BATCH_SIZE);
          const eventRows = yield* sql<{
            readonly stream_id: string;
            readonly run_id: string;
            readonly active_attempt_id: string;
            readonly provider_instance_id: string;
            readonly provider_thread_id: string;
            readonly requested_model: string | null;
          }>`
          SELECT event.stream_id AS stream_id,
            CASE
              WHEN json_valid(event.payload_json)
              THEN json_extract(event.payload_json, '$.id')
            END AS run_id,
            CASE
              WHEN json_valid(event.payload_json)
              THEN json_extract(event.payload_json, '$.activeAttemptId')
            END AS active_attempt_id,
            CASE
              WHEN json_valid(event.payload_json)
              THEN json_extract(event.payload_json, '$.providerInstanceId')
            END AS provider_instance_id,
            CASE
              WHEN json_valid(event.payload_json)
              THEN json_extract(event.payload_json, '$.providerThreadId')
            END AS provider_thread_id,
            CASE
              WHEN json_valid(event.payload_json)
              THEN CASE
                WHEN json_type(event.payload_json, '$.modelSelection.model') = 'text'
                THEN json_extract(event.payload_json, '$.modelSelection.model')
              END
            END AS requested_model
          FROM orchestration_events AS event
          WHERE event.aggregate_kind = 'thread'
            AND event.application_event_version = 2
            AND event.stream_id IN ${sql.in(chunk)}
            AND event.event_type = 'run.updated'
            AND CASE
              WHEN json_valid(event.payload_json)
              THEN json_type(event.payload_json) = 'object'
                AND json_type(event.payload_json, '$.status') = 'text'
                AND json_extract(event.payload_json, '$.status') = 'running'
                AND json_type(event.payload_json, '$.id') = 'text'
                AND json_type(event.payload_json, '$.activeAttemptId') = 'text'
                AND json_type(event.payload_json, '$.threadId') = 'text'
                AND json_extract(event.payload_json, '$.threadId') = event.stream_id
                AND json_type(event.payload_json, '$.providerInstanceId') = 'text'
                AND json_type(event.payload_json, '$.providerThreadId') = 'text'
              ELSE 0
            END = 1
          ORDER BY event.stream_id, event.sequence
        `.pipe(NodeSqliteClient.readOnly);
          for (const eventRow of eventRows) {
            const key = attemptEventKey(
              eventRow.stream_id,
              eventRow.run_id,
              eventRow.active_attempt_id,
              eventRow.provider_instance_id,
              eventRow.provider_thread_id,
            );
            if (!neededKeys.has(key) || firstRunningModelByAttempt.has(key)) continue;
            firstRunningModelByAttempt.set(key, nonBlank(eventRow.requested_model));
          }
        }
      }

      const turns: DevinOrchestrationTurn[] = pending.map((entry) => {
        const requestedModel =
          entry.eventLookupKey === null
            ? entry.projectedModel
            : (firstRunningModelByAttempt.get(entry.eventLookupKey) ?? null);
        return {
          sessionId: entry.sessionId,
          turn: entry.turn,
          ...(requestedModel === null ? {} : { requestedModel }),
        };
      });
      const result: DevinOrchestrationUsageResult = { turns, malformed };
      return result;
    },
    Effect.mapError((cause) => new DevinOrchestrationUsageReadError({ cause })),
  );
  return DevinOrchestrationUsage.of({ read });
});

export const layer = Layer.effect(DevinOrchestrationUsage, make);
