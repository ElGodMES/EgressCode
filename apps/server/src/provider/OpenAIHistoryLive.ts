import type { ProviderTurnId } from "@egresscode/contracts";
import {
  OpenAIHistoryError,
  OpenAIHistoryStore,
  type OpenAIHistoryEntry,
  type OpenAIHistoryItemKind,
  type OpenAIHistoryScope,
  type OpenAIHistoryStatus,
} from "@egresscode/provider-openai/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

type OpenAIHistoryPayload = OpenAIHistoryEntry["payload"];

interface HistoryRow {
  readonly provider_turn_id: string | null;
  readonly run_ordinal: number;
  readonly item_index: number;
  readonly item_kind: OpenAIHistoryItemKind;
  readonly call_id: string | null;
  readonly status: OpenAIHistoryStatus;
  readonly payload_json: string;
  readonly created_at_ms: number;
}

const isOpenAIHistoryError = Schema.is(OpenAIHistoryError);

const mapSqlError = (operation: string) => (cause: unknown) =>
  new OpenAIHistoryError({
    operation,
    detail: `OpenAI conversation history ${operation} failed.`,
    cause,
  });

const parsePayload = (raw: string): Effect.Effect<OpenAIHistoryPayload, OpenAIHistoryError> =>
  Effect.try({
    // @effect-diagnostics-next-line globalJsonInEffect:off -- Persisted rows are validated by SQLite json_valid and typed as opaque SDK replay payloads.
    try: () => JSON.parse(raw) as OpenAIHistoryPayload,
    catch: (cause) =>
      new OpenAIHistoryError({
        operation: "load",
        detail: "Persisted OpenAI conversation history item is corrupt JSON.",
        cause,
      }),
  });

const stringifyPayload = (
  payload: OpenAIHistoryPayload,
): Effect.Effect<string, OpenAIHistoryError> =>
  Effect.try({
    // @effect-diagnostics-next-line globalJsonInEffect:off -- SDK replay items are plain JSON objects serialized directly into SQLite payload_json.
    try: () => JSON.stringify(payload),
    catch: (cause) =>
      new OpenAIHistoryError({
        operation: "append",
        detail: "Could not serialize OpenAI conversation history item.",
        cause,
      }),
  });

export const layer: Layer.Layer<OpenAIHistoryStore, never, SqlClient.SqlClient> = Layer.effect(
  OpenAIHistoryStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const load = Effect.fn("OpenAIHistoryLive.load")(function* (scope: OpenAIHistoryScope) {
      const rows = yield* sql<HistoryRow>`
        SELECT
          provider_turn_id,
          run_ordinal,
          item_index,
          item_kind,
          call_id,
          status,
          payload_json,
          created_at_ms
        FROM openai_conversation_history
        WHERE provider_thread_id = ${scope.providerThreadId}
          AND provider_instance_id = ${scope.providerInstanceId}
          AND ec_project_id = ${scope.projectId}
          AND ec_thread_id = ${scope.threadId}
          AND target_key = ${scope.targetKey}
        ORDER BY run_ordinal ASC, item_index ASC, id ASC
      `.pipe(Effect.mapError(mapSqlError("load")));

      const entries: Array<OpenAIHistoryEntry> = [];
      for (const row of rows) {
        const payload = yield* parsePayload(row.payload_json);
        entries.push({
          providerTurnId: row.provider_turn_id as ProviderTurnId | null,
          runOrdinal: row.run_ordinal,
          itemIndex: row.item_index,
          itemKind: row.item_kind,
          callId: row.call_id,
          status: row.status,
          payload,
          createdAtMs: row.created_at_ms,
        });
      }
      return entries;
    });

    const append = Effect.fn("OpenAIHistoryLive.append")(function* (input: {
      readonly scope: OpenAIHistoryScope;
      readonly entries: ReadonlyArray<OpenAIHistoryEntry>;
    }) {
      if (input.entries.length === 0) return;
      const serialized = yield* Effect.forEach(input.entries, (entry) =>
        stringifyPayload(entry.payload).pipe(Effect.map((payloadJson) => ({ entry, payloadJson }))),
      );
      yield* sql
        .withTransaction(
          Effect.forEach(
            serialized,
            ({ entry, payloadJson }) => sql`
              INSERT INTO openai_conversation_history (
                provider_thread_id,
                provider_instance_id,
                ec_project_id,
                ec_thread_id,
                target_key,
                provider_turn_id,
                run_ordinal,
                item_index,
                item_kind,
                call_id,
                status,
                payload_json,
                created_at_ms
              ) VALUES (
                ${input.scope.providerThreadId},
                ${input.scope.providerInstanceId},
                ${input.scope.projectId},
                ${input.scope.threadId},
                ${input.scope.targetKey},
                ${entry.providerTurnId},
                ${entry.runOrdinal},
                ${entry.itemIndex},
                ${entry.itemKind},
                ${entry.callId},
                ${entry.status},
                ${payloadJson},
                ${entry.createdAtMs}
              )
            `,
            { discard: true },
          ),
        )
        .pipe(Effect.mapError(mapSqlError("append")));
    });

    const settlePendingCall = Effect.fn("OpenAIHistoryLive.settlePendingCall")(function* (input: {
      readonly scope: OpenAIHistoryScope;
      readonly callId: string;
      readonly committedEntries: ReadonlyArray<OpenAIHistoryEntry>;
    }) {
      const serialized = yield* Effect.forEach(input.committedEntries, (entry) =>
        stringifyPayload(entry.payload).pipe(Effect.map((payloadJson) => ({ entry, payloadJson }))),
      );
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const pendingRows = yield* sql<{ readonly id: number }>`
              SELECT id
              FROM openai_conversation_history
              WHERE provider_thread_id = ${input.scope.providerThreadId}
                AND provider_instance_id = ${input.scope.providerInstanceId}
                AND ec_project_id = ${input.scope.projectId}
                AND ec_thread_id = ${input.scope.threadId}
                AND target_key = ${input.scope.targetKey}
                AND call_id = ${input.callId}
                AND status = 'interrupted'
              LIMIT 1
            `;
            if (pendingRows.length === 0) {
              return false;
            }
            yield* sql`
              DELETE FROM openai_conversation_history
              WHERE provider_thread_id = ${input.scope.providerThreadId}
                AND provider_instance_id = ${input.scope.providerInstanceId}
                AND ec_project_id = ${input.scope.projectId}
                AND ec_thread_id = ${input.scope.threadId}
                AND target_key = ${input.scope.targetKey}
                AND call_id = ${input.callId}
                AND status = 'interrupted'
            `;
            yield* Effect.forEach(
              serialized,
              ({ entry, payloadJson }) => sql`
                INSERT INTO openai_conversation_history (
                  provider_thread_id,
                  provider_instance_id,
                  ec_project_id,
                  ec_thread_id,
                  target_key,
                  provider_turn_id,
                  run_ordinal,
                  item_index,
                  item_kind,
                  call_id,
                  status,
                  payload_json,
                  created_at_ms
                ) VALUES (
                  ${input.scope.providerThreadId},
                  ${input.scope.providerInstanceId},
                  ${input.scope.projectId},
                  ${input.scope.threadId},
                  ${input.scope.targetKey},
                  ${entry.providerTurnId},
                  ${entry.runOrdinal},
                  ${entry.itemIndex},
                  ${entry.itemKind},
                  ${entry.callId},
                  ${entry.status},
                  ${payloadJson},
                  ${entry.createdAtMs}
                )
              `,
              { discard: true },
            );
            return true;
          }),
        )
        .pipe(Effect.mapError(mapSqlError("settlePendingCall")));
    });

    const clearInterruptedCalls = Effect.fn("OpenAIHistoryLive.clearInterruptedCalls")(
      function* (input: {
        readonly scope: OpenAIHistoryScope;
        readonly callIds: ReadonlyArray<string>;
      }) {
        if (input.callIds.length === 0) return;
        yield* sql
          .withTransaction(
            Effect.forEach(
              input.callIds,
              (callId) => sql`
                DELETE FROM openai_conversation_history
                WHERE provider_thread_id = ${input.scope.providerThreadId}
                  AND provider_instance_id = ${input.scope.providerInstanceId}
                  AND ec_project_id = ${input.scope.projectId}
                  AND ec_thread_id = ${input.scope.threadId}
                  AND target_key = ${input.scope.targetKey}
                  AND call_id = ${callId}
                  AND status = 'interrupted'
              `,
              { discard: true },
            ),
          )
          .pipe(Effect.mapError(mapSqlError("clearInterruptedCalls")));
      },
    );

    const rollback = Effect.fn("OpenAIHistoryLive.rollback")(function* (input: {
      readonly scope: OpenAIHistoryScope;
      readonly keepThroughRunOrdinal: number;
      readonly keepThroughProviderTurnId?: ProviderTurnId | undefined;
    }) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (input.keepThroughProviderTurnId !== undefined) {
              const cutoffRows = yield* sql<{
                readonly run_ordinal: number;
                readonly item_index: number;
                readonly id: number;
              }>`
                SELECT run_ordinal, item_index, id
                FROM openai_conversation_history
                WHERE provider_thread_id = ${input.scope.providerThreadId}
                  AND provider_instance_id = ${input.scope.providerInstanceId}
                  AND ec_project_id = ${input.scope.projectId}
                  AND ec_thread_id = ${input.scope.threadId}
                  AND target_key = ${input.scope.targetKey}
                  AND provider_turn_id = ${input.keepThroughProviderTurnId}
                ORDER BY run_ordinal DESC, item_index DESC, id DESC
                LIMIT 1
              `;
              const cutoff = cutoffRows[0];
              if (cutoff === undefined) {
                return yield* new OpenAIHistoryError({
                  operation: "rollback",
                  detail: `Provider turn "${input.keepThroughProviderTurnId}" was not found in scoped OpenAI history.`,
                });
              }
              yield* sql`
                DELETE FROM openai_conversation_history
                WHERE provider_thread_id = ${input.scope.providerThreadId}
                  AND provider_instance_id = ${input.scope.providerInstanceId}
                  AND ec_project_id = ${input.scope.projectId}
                  AND ec_thread_id = ${input.scope.threadId}
                  AND target_key = ${input.scope.targetKey}
                  AND (
                    run_ordinal > ${cutoff.run_ordinal}
                    OR (
                      run_ordinal = ${cutoff.run_ordinal}
                      AND (
                        item_index > ${cutoff.item_index}
                        OR (item_index = ${cutoff.item_index} AND id > ${cutoff.id})
                      )
                    )
                  )
              `;
              return;
            }
            yield* sql`
              DELETE FROM openai_conversation_history
              WHERE provider_thread_id = ${input.scope.providerThreadId}
                AND provider_instance_id = ${input.scope.providerInstanceId}
                AND ec_project_id = ${input.scope.projectId}
                AND ec_thread_id = ${input.scope.threadId}
                AND target_key = ${input.scope.targetKey}
                AND run_ordinal > ${input.keepThroughRunOrdinal}
            `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isOpenAIHistoryError(cause) ? cause : mapSqlError("rollback")(cause),
          ),
        );
    });

    const fork = Effect.fn("OpenAIHistoryLive.fork")(function* (input: {
      readonly sourceScope: OpenAIHistoryScope;
      readonly targetScope: OpenAIHistoryScope;
      readonly throughRunOrdinal?: number | undefined;
      readonly throughProviderTurnId?: ProviderTurnId | undefined;
      readonly preserveUnresolvedInterruptedCalls?: boolean | undefined;
    }) {
      const preserveUnresolved =
        input.preserveUnresolvedInterruptedCalls ??
        input.sourceScope.projectId === input.targetScope.projectId;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            let sourceRows: ReadonlyArray<HistoryRow>;
            if (input.throughProviderTurnId !== undefined) {
              const cutoffRows = yield* sql<{
                readonly run_ordinal: number;
                readonly item_index: number;
                readonly id: number;
              }>`
                SELECT run_ordinal, item_index, id
                FROM openai_conversation_history
                WHERE provider_thread_id = ${input.sourceScope.providerThreadId}
                  AND provider_instance_id = ${input.sourceScope.providerInstanceId}
                  AND ec_project_id = ${input.sourceScope.projectId}
                  AND ec_thread_id = ${input.sourceScope.threadId}
                  AND target_key = ${input.sourceScope.targetKey}
                  AND provider_turn_id = ${input.throughProviderTurnId}
                ORDER BY run_ordinal DESC, item_index DESC, id DESC
                LIMIT 1
              `;
              const cutoff = cutoffRows[0];
              if (cutoff === undefined) {
                return yield* new OpenAIHistoryError({
                  operation: "fork",
                  detail: `Provider turn "${input.throughProviderTurnId}" was not found in scoped OpenAI history.`,
                });
              }
              sourceRows = yield* sql<HistoryRow>`
                SELECT
                  provider_turn_id,
                  run_ordinal,
                  item_index,
                  item_kind,
                  call_id,
                  status,
                  payload_json,
                  created_at_ms
                FROM openai_conversation_history
                WHERE provider_thread_id = ${input.sourceScope.providerThreadId}
                  AND provider_instance_id = ${input.sourceScope.providerInstanceId}
                  AND ec_project_id = ${input.sourceScope.projectId}
                  AND ec_thread_id = ${input.sourceScope.threadId}
                  AND target_key = ${input.sourceScope.targetKey}
                  AND (
                    run_ordinal < ${cutoff.run_ordinal}
                    OR (
                      run_ordinal = ${cutoff.run_ordinal}
                      AND (
                        item_index < ${cutoff.item_index}
                        OR (item_index = ${cutoff.item_index} AND id <= ${cutoff.id})
                      )
                    )
                  )
                ORDER BY run_ordinal ASC, item_index ASC, id ASC
              `;
            } else if (input.throughRunOrdinal !== undefined) {
              sourceRows = yield* sql<HistoryRow>`
                SELECT
                  provider_turn_id,
                  run_ordinal,
                  item_index,
                  item_kind,
                  call_id,
                  status,
                  payload_json,
                  created_at_ms
                FROM openai_conversation_history
                WHERE provider_thread_id = ${input.sourceScope.providerThreadId}
                  AND provider_instance_id = ${input.sourceScope.providerInstanceId}
                  AND ec_project_id = ${input.sourceScope.projectId}
                  AND ec_thread_id = ${input.sourceScope.threadId}
                  AND target_key = ${input.sourceScope.targetKey}
                  AND run_ordinal <= ${input.throughRunOrdinal}
                ORDER BY run_ordinal ASC, item_index ASC, id ASC
              `;
            } else {
              sourceRows = yield* sql<HistoryRow>`
                SELECT
                  provider_turn_id,
                  run_ordinal,
                  item_index,
                  item_kind,
                  call_id,
                  status,
                  payload_json,
                  created_at_ms
                FROM openai_conversation_history
                WHERE provider_thread_id = ${input.sourceScope.providerThreadId}
                  AND provider_instance_id = ${input.sourceScope.providerInstanceId}
                  AND ec_project_id = ${input.sourceScope.projectId}
                  AND ec_thread_id = ${input.sourceScope.threadId}
                  AND target_key = ${input.sourceScope.targetKey}
                ORDER BY run_ordinal ASC, item_index ASC, id ASC
              `;
            }

            const settledCallIds = new Set<string>();
            for (const row of sourceRows) {
              if (
                row.status === "committed" &&
                row.item_kind === "function_call_output" &&
                row.call_id !== null
              ) {
                settledCallIds.add(row.call_id);
              }
            }

            const rebasedRows: Array<HistoryRow> = [];
            for (const row of sourceRows) {
              const keepRow =
                row.status === "committed" ||
                (preserveUnresolved &&
                  row.status === "interrupted" &&
                  row.item_kind === "function_call" &&
                  row.call_id !== null &&
                  !settledCallIds.has(row.call_id));
              if (!keepRow) continue;
              rebasedRows.push(row);
            }

            yield* sql`
              DELETE FROM openai_conversation_history
              WHERE provider_thread_id = ${input.targetScope.providerThreadId}
                AND provider_instance_id = ${input.targetScope.providerInstanceId}
                AND ec_project_id = ${input.targetScope.projectId}
                AND ec_thread_id = ${input.targetScope.threadId}
                AND target_key = ${input.targetScope.targetKey}
            `;

            yield* Effect.forEach(
              rebasedRows,
              (row, rebasedIndex) => sql`
                INSERT INTO openai_conversation_history (
                  provider_thread_id,
                  provider_instance_id,
                  ec_project_id,
                  ec_thread_id,
                  target_key,
                  provider_turn_id,
                  run_ordinal,
                  item_index,
                  item_kind,
                  call_id,
                  status,
                  payload_json,
                  created_at_ms
                ) VALUES (
                  ${input.targetScope.providerThreadId},
                  ${input.targetScope.providerInstanceId},
                  ${input.targetScope.projectId},
                  ${input.targetScope.threadId},
                  ${input.targetScope.targetKey},
                  ${row.provider_turn_id},
                  0,
                  ${rebasedIndex},
                  ${row.item_kind},
                  ${row.call_id},
                  ${row.status},
                  ${row.payload_json},
                  ${row.created_at_ms}
                )
              `,
              { discard: true },
            );
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isOpenAIHistoryError(cause) ? cause : mapSqlError("fork")(cause),
          ),
        );
    });

    const clear = Effect.fn("OpenAIHistoryLive.clear")(function* (scope: OpenAIHistoryScope) {
      yield* sql`
        DELETE FROM openai_conversation_history
        WHERE provider_thread_id = ${scope.providerThreadId}
          AND provider_instance_id = ${scope.providerInstanceId}
          AND ec_project_id = ${scope.projectId}
          AND ec_thread_id = ${scope.threadId}
          AND target_key = ${scope.targetKey}
      `.pipe(Effect.mapError(mapSqlError("clear")));
    });

    return OpenAIHistoryStore.of({
      load,
      append,
      settlePendingCall,
      clearInterruptedCalls,
      rollback,
      fork,
      clear,
    });
  }),
);
