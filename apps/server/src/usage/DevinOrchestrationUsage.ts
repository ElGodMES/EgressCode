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

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const read: DevinOrchestrationUsage["Service"]["read"] = Effect.fn(
    "DevinOrchestrationUsage.read",
  )(function* ({ instanceIds, windowStartMs }) {
    // Derived ids (`acpRegistry_devin`, `acpRegistry_devin_2`, …) match without
    // settings; configured ids cover local Devin installs and renamed instances.
    const extraIds = [...new Set(instanceIds)].filter(
      (id) => id !== "acpRegistry_devin" && !id.startsWith("acpRegistry_devin_"),
    );
    const rows = yield* sql<{
      readonly payload_json: string;
      readonly provider_session_id: string | null;
      readonly provider_thread_id: string;
    }>`
      SELECT turn.payload_json AS payload_json,
        thread.provider_session_id AS provider_session_id,
        thread.provider_thread_id AS provider_thread_id
      FROM orchestration_v2_projection_provider_turns AS turn
      JOIN orchestration_v2_projection_provider_threads AS thread
        ON thread.provider_thread_id = turn.provider_thread_id
      WHERE thread.driver = 'acpRegistry'
        AND (
          thread.provider_instance_id = 'acpRegistry_devin'
          OR thread.provider_instance_id GLOB 'acpRegistry_devin_*'
          ${extraIds.length === 0 ? sql`` : sql`OR thread.provider_instance_id IN ${sql.in(extraIds)}`}
        )
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new DevinOrchestrationUsageReadError({ cause })),
    );
    const turns: DevinOrchestrationTurn[] = [];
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
      turns.push({ sessionId: row.provider_session_id ?? row.provider_thread_id, turn });
    }
    const result: DevinOrchestrationUsageResult = { turns, malformed };
    return result;
  });
  return DevinOrchestrationUsage.of({ read });
});

export const layer = Layer.effect(DevinOrchestrationUsage, make);
