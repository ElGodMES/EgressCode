import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  readDevinSessionDatabase,
  resolveDevinSessionDatabaseRecords,
} from "./devinSessionDatabase.ts";

const DAY1_SEC = 1796817600;
const DAY2_SEC = 1796904000;
const DAY1_ISO = "2026-12-09T12:00:00.000Z";
const DAY2_ISO = "2026-12-10T12:00:00.000Z";
const DAY2_START_MS = Date.parse("2026-12-10T00:00:00.000Z");

const openDatabase = (filename: string) =>
  Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );

const createDevinSchema = Effect.fn(function* (
  db: SqlClient.SqlClient,
  options?: { readonly wal?: boolean; readonly rowIdType?: string },
) {
  if (options?.wal !== false) yield* db.unsafe("PRAGMA journal_mode = WAL");
  const rowIdColumn = options?.rowIdType ?? "INTEGER PRIMARY KEY";
  yield* db.unsafe(
    `CREATE TABLE message_nodes (row_id ${rowIdColumn}, session_id TEXT NOT NULL, node_id TEXT, created_at REAL, chat_message TEXT)`,
  );
});

interface RowFixture {
  readonly rowId?: number | string;
  readonly sessionId?: string;
  readonly nodeId?: string | null;
  readonly rowCreatedAt?: number | null;
  readonly role?: unknown;
  readonly messageId?: unknown;
  readonly requestId?: unknown;
  readonly createdAt?: unknown;
  readonly model?: unknown;
  readonly metrics?: Record<string, unknown>;
  readonly content?: unknown;
  readonly metadata?: unknown;
  readonly rawChatMessage?: unknown;
}

const makeChatMessage = (input: RowFixture): unknown => {
  if ("rawChatMessage" in input) return input.rawChatMessage;
  const message: Record<string, unknown> = {
    message_id: input.messageId === undefined ? "msg-default" : input.messageId,
    content: input.content ?? "assistant response",
    metadata:
      "metadata" in input
        ? input.metadata
        : {
            request_id: input.requestId,
            created_at: input.createdAt === undefined ? DAY2_ISO : input.createdAt,
            generation_model: input.model === undefined ? "swe-2-1-high" : input.model,
            metrics: input.metrics ?? { input_tokens: 10, output_tokens: 5 },
          },
  };
  if (input.role !== null) message.role = input.role ?? "assistant";
  return JSON.stringify(message);
};

const insertRows = (db: SqlClient.SqlClient, rows: ReadonlyArray<RowFixture>) =>
  Effect.forEach(
    rows,
    (row, index) => {
      const rowId = row.rowId ?? index + 1;
      return db.unsafe(
        "INSERT INTO message_nodes (row_id, session_id, node_id, created_at, chat_message) VALUES (?, ?, ?, ?, ?)",
        [
          rowId,
          row.sessionId ?? "sess-1",
          row.nodeId === undefined ? `node-${rowId}` : row.nodeId,
          row.rowCreatedAt === undefined ? DAY2_SEC : row.rowCreatedAt,
          makeChatMessage(row),
        ],
      );
    },
    { discard: true },
  );

const withTempDb = (
  prefix: string,
  options?: { readonly wal?: boolean; readonly rowIdType?: string },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix });
    const dbPath = path.join(dir, "sessions.db");
    const db = yield* openDatabase(dbPath);
    yield* createDevinSchema(db, options);
    return { dir, dbPath, db, fileSystem, path };
  });

const writeClosedDb = <A, E, R>(
  target: string,
  setup: (db: SqlClient.SqlClient) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* openDatabase(target);
      yield* setup(db);
    }),
  );

describe("readDevinSessionDatabase", () => {
  it.effect(
    "reads disjoint native token counters and excludes context_input_tokens, ACUs and non-assistant rows",
    () =>
      Effect.gen(function* () {
        const { dbPath, db } = yield* withTempDb("devin-db-core-");
        yield* insertRows(db, [
          {
            requestId: "req-1",
            messageId: "msg-1",
            metrics: {
              input_tokens: 120,
              cache_read_tokens: 4000,
              cache_creation_tokens: 80,
              output_tokens: 55,
              context_input_tokens: 4200,
              acu: 0.25,
            },
          },
          {
            requestId: "req-2",
            messageId: "msg-2",
            createdAt: "2026-12-10T12:01:00.000Z",
            model: "swe-2-1-low-lightning",
            metrics: {
              input_tokens: 0,
              cache_read_tokens: 900,
              cache_creation_tokens: null,
              output_tokens: 15,
              context_input_tokens: 900,
            },
          },
          { sessionId: "sess-user", role: "user", requestId: "req-user" },
          { sessionId: "sess-no-role", role: null, requestId: "req-no-role" },
        ]);

        const result = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(result.missing);
        assert.isFalse(result.error);
        assert.deepStrictEqual([...result.sessionIds], ["sess-1"]);
        assert.deepStrictEqual(result.records, [
          {
            provider: "devin",
            timestampMs: Date.parse(DAY2_ISO),
            model: "swe-2-1-high",
            sessionId: "sess-1",
            totals: {
              uncachedInputTokens: 120,
              cachedInputTokens: 4000,
              cacheCreationTokens: 80,
              outputTokens: 55,
              reasoningTokens: 0,
            },
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: "devin:request:req-1",
          },
          {
            provider: "devin",
            timestampMs: Date.parse("2026-12-10T12:01:00.000Z"),
            model: "swe-2-1-low-lightning",
            sessionId: "sess-1",
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 900,
              cacheCreationTokens: 0,
              outputTokens: 15,
              reasoningTokens: 0,
            },
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: "devin:request:req-2",
          },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "dedupes across sessions including mixed request/message IDs in either order, preserves distinct request IDs, scopes node fallback by session, and dedupes before window filtering",
    () =>
      Effect.gen(function* () {
        const { dbPath, db } = yield* withTempDb("devin-db-dedupe-");
        yield* insertRows(db, [
          // Copied request_id across sessions; Day 2 copy must not revive Day 1 request.
          {
            sessionId: "sess-orig",
            rowCreatedAt: DAY1_SEC,
            requestId: "req-copied",
            messageId: "msg-orig",
            createdAt: DAY1_ISO,
          },
          {
            sessionId: "sess-fork",
            rowCreatedAt: DAY2_SEC,
            requestId: "req-copied",
            messageId: "msg-orig",
            createdAt: DAY1_ISO,
          },
          // Mixed IDs order A (with request_id first, then without) and order B (without first, then with + repeat).
          { sessionId: "sess-mix-a1", requestId: "req-mix-a", messageId: "msg-mix-a" },
          { sessionId: "sess-mix-a2", requestId: null, messageId: "msg-mix-a" },
          { sessionId: "sess-mix-b1", requestId: null, messageId: "msg-mix-b" },
          { sessionId: "sess-mix-b2", requestId: "req-mix-b", messageId: "msg-mix-b" },
          { sessionId: "sess-mix-b3", requestId: "req-mix-b", messageId: "msg-mix-b-alt" },
          // Legitimately distinct request IDs sharing the fixture default message_id both count.
          { sessionId: "sess-distinct", requestId: "req-distinct-1" },
          { sessionId: "sess-distinct", requestId: "req-distinct-2" },
          // Message fallback across sessions with row Unix seconds timestamp.
          {
            sessionId: "sess-msg-a",
            rowCreatedAt: DAY1_SEC + 60,
            requestId: null,
            messageId: "msg-fb",
            createdAt: null,
          },
          {
            sessionId: "sess-msg-b",
            rowCreatedAt: DAY2_SEC + 60,
            requestId: null,
            messageId: "msg-fb",
            createdAt: null,
          },
          // Node fallback scoped by session_id + node_id (seconds and ms numeric timestamps).
          {
            sessionId: "sess-node-a",
            nodeId: "shared",
            requestId: null,
            messageId: null,
            createdAt: DAY2_SEC + 120,
          },
          {
            sessionId: "sess-node-a",
            nodeId: "shared",
            requestId: null,
            messageId: null,
            createdAt: DAY2_SEC + 180,
          },
          {
            sessionId: "sess-node-b",
            nodeId: "shared",
            requestId: null,
            messageId: null,
            createdAt: (DAY2_SEC + 240) * 1000,
          },
        ]);

        const all = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(all.error);
        assert.deepStrictEqual(
          all.records.map((r) => [r.dedupeKey, r.sessionId, r.timestampMs]),
          [
            ["devin:request:req-copied", "sess-orig", Date.parse(DAY1_ISO)],
            ["devin:request:req-mix-a", "sess-mix-a1", Date.parse(DAY2_ISO)],
            ["devin:message:msg-mix-b", "sess-mix-b1", Date.parse(DAY2_ISO)],
            ["devin:request:req-distinct-1", "sess-distinct", Date.parse(DAY2_ISO)],
            ["devin:request:req-distinct-2", "sess-distinct", Date.parse(DAY2_ISO)],
            ["devin:message:msg-fb", "sess-msg-a", (DAY1_SEC + 60) * 1000],
            ["devin:node:sess-node-a:shared", "sess-node-a", (DAY2_SEC + 120) * 1000],
            ["devin:node:sess-node-b:shared", "sess-node-b", (DAY2_SEC + 240) * 1000],
          ],
        );

        const expectedSessions = [
          "sess-distinct",
          "sess-fork",
          "sess-mix-a1",
          "sess-mix-a2",
          "sess-mix-b1",
          "sess-mix-b2",
          "sess-mix-b3",
          "sess-msg-a",
          "sess-msg-b",
          "sess-node-a",
          "sess-node-b",
          "sess-orig",
        ];
        assert.deepStrictEqual([...all.sessionIds].sort(), expectedSessions);

        const day2Only = yield* readDevinSessionDatabase(dbPath, DAY2_START_MS);
        assert.deepStrictEqual(
          day2Only.records.map((r) => r.dedupeKey),
          [
            "devin:request:req-mix-a",
            "devin:message:msg-mix-b",
            "devin:request:req-distinct-1",
            "devin:request:req-distinct-2",
            "devin:node:sess-node-a:shared",
            "devin:node:sess-node-b:shared",
          ],
        );
        assert.deepStrictEqual([...day2Only.sessionIds].sort(), expectedSessions);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips zero, malformed, non-integral, unsafe/overflowing metrics and invalid dates without suppressing valid rows, and falls back to row time for short/invalid numeric dates",
    () =>
      Effect.gen(function* () {
        const { dbPath, db } = yield* withTempDb("devin-db-malformed-");
        const bad = (sessionId: string, overrides: RowFixture = {}): RowFixture => ({
          sessionId,
          requestId: "req-later-valid",
          ...overrides,
        });

        yield* insertRows(db, [
          bad("s-bad-json", { rawChatMessage: "{broken" }),
          bad("s-json5", { rawChatMessage: "{role:'assistant'}" }),
          bad("s-null", { rawChatMessage: null }),
          bad("s-blob", {
            rawChatMessage: new Uint8Array(Buffer.from(makeChatMessage({}) as string)),
          }),
          bad("s-zero", {
            metrics: {
              input_tokens: 0,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
              output_tokens: 0,
              context_input_tokens: 99999,
              acu: 2.5,
            },
          }),
          bad("s-nomodel", { model: "" }),
          bad("s-nots", { rowCreatedAt: null, createdAt: "not-a-timestamp" }),
          bad("s-huge-ts", { rowCreatedAt: null, createdAt: 1e300 }),
          bad("s-oob-ts", { rowCreatedAt: null, createdAt: 9e15 }),
          bad("s-short-ts", { rowCreatedAt: null, createdAt: "12345" }),
          bad("s-noid", { nodeId: null, messageId: null, requestId: null }),
          bad("s-neg", { metrics: { input_tokens: -5, output_tokens: 10 } }),
          bad("s-bool", { metrics: { input_tokens: true, output_tokens: 10 } }),
          bad("s-float", { metrics: { input_tokens: 1.5, output_tokens: 10 } }),
          bad("s-unsafe-1", { metrics: { input_tokens: 1e300, output_tokens: 10 } }),
          bad("s-unsafe-2", { metrics: { input_tokens: 1.5e20, output_tokens: 10 } }),
          bad("s-overflow", {
            metrics: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 },
          }),
          bad("s-nonobj", { metadata: "not-an-object" }),
          // Short numeric string and out-of-range numeric metadata dates fall back to row Unix seconds.
          {
            sessionId: "sess-fb-short",
            rowCreatedAt: DAY2_SEC,
            requestId: "req-fb-short",
            messageId: "m-fb-1",
            createdAt: "12345",
            metrics: { input_tokens: 30, output_tokens: 10 },
          },
          {
            sessionId: "sess-fb-oob",
            rowCreatedAt: DAY2_SEC + 30,
            requestId: "req-fb-oob",
            messageId: "m-fb-2",
            createdAt: 1e300,
            metrics: { input_tokens: 40, output_tokens: 10 },
          },
          // Valid row sharing request_id with earlier skipped rows must still count.
          {
            sessionId: "sess-valid",
            requestId: "req-later-valid",
            messageId: "m-valid",
            createdAt: "2026-12-10T12:01:00.000Z",
            metrics: { input_tokens: 75, output_tokens: 25 },
          },
        ]);

        const result = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(result.missing);
        assert.isFalse(result.error);
        assert.deepStrictEqual([...result.sessionIds].sort(), [
          "sess-fb-oob",
          "sess-fb-short",
          "sess-valid",
        ]);
        assert.deepStrictEqual(
          result.records.map((r) => [r.dedupeKey, r.timestampMs, r.totals.uncachedInputTokens]),
          [
            ["devin:request:req-fb-short", DAY2_SEC * 1000, 30],
            ["devin:request:req-fb-oob", (DAY2_SEC + 30) * 1000, 40],
            ["devin:request:req-later-valid", Date.parse("2026-12-10T12:01:00.000Z"), 75],
          ],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "pages message_nodes in row_id order across pages on the real WAL worker and marks invalid paging keys as partial",
    () =>
      Effect.gen(function* () {
        const { dbPath, db } = yield* withTempDb("devin-db-paging-");
        const secretBody = `SECRET_PROMPT_CONTENT_${"x".repeat(64 * 1024)}`;
        yield* insertRows(
          db,
          Array.from({ length: 260 }, (_, index) => ({
            rowId: index * 3 - 15,
            sessionId: "sess-paged",
            rowCreatedAt: DAY2_SEC + index,
            requestId: `req-${index}`,
            messageId: `msg-${index}`,
            createdAt: DAY2_SEC + index,
            content: secretBody,
          })),
        );

        const result = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(result.error);
        assert.strictEqual(result.records.length, 260);
        assert.strictEqual(result.records[0]?.dedupeKey, "devin:request:req-0");
        assert.strictEqual(result.records[128]?.dedupeKey, "devin:request:req-128");
        assert.strictEqual(result.records[259]?.dedupeKey, "devin:request:req-259");
        assert.isFalse(JSON.stringify(result.records).includes("SECRET_PROMPT_CONTENT_"));

        // Non-numeric and unsafe numeric row_ids on a full page fail as partial instead of caching page 1.
        const textKeyDb = yield* withTempDb("devin-db-text-key-", { rowIdType: "TEXT" });
        yield* insertRows(
          textKeyDb.db,
          Array.from({ length: 130 }, (_, i) => ({
            rowId: `row-${String(i).padStart(3, "0")}`,
            sessionId: "sess-text-key",
            requestId: `req-text-${i}`,
          })),
        );
        const textKeyResult = yield* readDevinSessionDatabase(textKeyDb.dbPath);
        assert.isFalse(textKeyResult.missing);
        assert.isTrue(textKeyResult.error);
        assert.deepStrictEqual(textKeyResult.records, []);

        const hugeKeyDb = yield* withTempDb("devin-db-huge-key-", { rowIdType: "REAL" });
        yield* insertRows(hugeKeyDb.db, [
          ...Array.from({ length: 127 }, (_, i) => ({ rowId: i + 1, requestId: `req-huge-${i}` })),
          { rowId: 1e20, requestId: "req-huge-127" },
        ]);
        const hugeKeyResult = yield* readDevinSessionDatabase(hugeKeyDb.dbPath);
        assert.isFalse(hugeKeyResult.missing);
        assert.isTrue(hugeKeyResult.error);
        assert.deepStrictEqual(hugeKeyResult.records, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses cached WAL snapshots across windows and path aliases and invalidates on WAL-only commits",
    () =>
      Effect.gen(function* () {
        const { dir, dbPath, db, fileSystem, path } = yield* withTempDb("devin-db-wal-cache-");
        yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
        yield* insertRows(db, [
          {
            sessionId: "sess-w1",
            rowCreatedAt: DAY1_SEC,
            requestId: "req-w1",
            messageId: "msg-w1",
            createdAt: DAY1_ISO,
          },
        ]);

        const narrow = yield* readDevinSessionDatabase(dbPath, DAY2_START_MS);
        assert.isFalse(narrow.error);
        assert.deepStrictEqual(narrow.records, []);
        assert.deepStrictEqual([...narrow.sessionIds], ["sess-w1"]);

        // Unnormalized path alias must hit the same canonical cache entry.
        const aliasPath = `${dir}${path.sep}.${path.sep}sessions.db`;
        assert.notStrictEqual(aliasPath, dbPath);
        const wider = yield* readDevinSessionDatabase(aliasPath, 0);
        assert.strictEqual(wider.path, narrow.path);
        assert.strictEqual(wider.sessionIds, narrow.sessionIds);
        assert.deepStrictEqual(
          wider.records.map((r) => r.dedupeKey),
          ["devin:request:req-w1"],
        );

        const full1 = yield* readDevinSessionDatabase(dbPath);
        const full2 = yield* readDevinSessionDatabase(aliasPath);
        assert.strictEqual(full2.records, full1.records);
        assert.strictEqual(full2.sessionIds, narrow.sessionIds);

        // WAL-only commit (without checkpoint) invalidates the cached snapshot.
        yield* insertRows(db, [
          { rowId: 2, sessionId: "sess-w2", requestId: "req-w2", messageId: "msg-w2" },
        ]);
        assert.isAbove(Number((yield* fileSystem.stat(`${dbPath}-wal`)).size), 0);

        const afterWal = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(afterWal.error);
        assert.notStrictEqual(afterWal.sessionIds, narrow.sessionIds);
        assert.deepStrictEqual(
          afterWal.records.map((r) => r.dedupeKey),
          ["devin:request:req-w1", "devin:request:req-w2"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "invalidates cache when the database file is replaced on disk (including non-WAL fallback)",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-db-replace-" });
        const dbPath = path.join(dir, "sessions.db");
        const replacementPath = path.join(dir, "replacement.db");

        const writeRow = (target: string, row: RowFixture) =>
          writeClosedDb(target, (db) =>
            createDevinSchema(db, { wal: false }).pipe(Effect.andThen(insertRows(db, [row]))),
          );

        yield* writeRow(dbPath, {
          sessionId: "sess-old",
          requestId: "req-old",
          messageId: "msg-old",
        });
        const first = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(first.error);
        assert.deepStrictEqual(
          first.records.map((r) => r.dedupeKey),
          ["devin:request:req-old"],
        );

        yield* writeRow(replacementPath, {
          sessionId: "sess-new",
          requestId: "req-new",
          messageId: "msg-new",
        });
        yield* fileSystem.remove(dbPath);
        yield* fileSystem.rename(replacementPath, dbPath);

        const replaced = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(replaced.error);
        assert.notStrictEqual(replaced.sessionIds, first.sessionIds);
        assert.deepStrictEqual(
          replaced.records.map((r) => r.dedupeKey),
          ["devin:request:req-new"],
        );
        assert.deepStrictEqual([...replaced.sessionIds], ["sess-new"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "treats absent DB as benign without creating files, and unreadable or incompatible DBs as partial without caching failures",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-db-errors-" });

        const missing = yield* readDevinSessionDatabase(path.join(dir, "absent.db"));
        assert.isTrue(missing.missing);
        assert.isFalse(missing.error);
        assert.deepStrictEqual(missing.records, []);
        assert.deepStrictEqual(yield* fileSystem.readDirectory(dir), []);

        const dirAsDb = path.join(dir, "dir.db");
        yield* fileSystem.makeDirectory(dirAsDb);
        assert.isTrue((yield* readDevinSessionDatabase(dirAsDb)).error);

        const corruptPath = path.join(dir, "corrupt.db");
        yield* fileSystem.writeFileString(corruptPath, "not a sqlite database");
        assert.isTrue((yield* readDevinSessionDatabase(corruptPath)).error);

        const incompatiblePath = path.join(dir, "incompatible.db");
        yield* writeClosedDb(incompatiblePath, (db) =>
          db.unsafe("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)"),
        );
        assert.isTrue((yield* readDevinSessionDatabase(incompatiblePath)).error);

        const missingColsPath = path.join(dir, "missing-cols.db");
        yield* writeClosedDb(missingColsPath, (db) =>
          db.unsafe("CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY)"),
        );
        assert.isTrue((yield* readDevinSessionDatabase(missingColsPath)).error);

        yield* fileSystem.remove(missingColsPath);
        yield* writeClosedDb(missingColsPath, (db) =>
          createDevinSchema(db, { wal: false }).pipe(
            Effect.andThen(
              insertRows(db, [
                { sessionId: "sess-rec", requestId: "req-rec", messageId: "msg-rec" },
              ]),
            ),
          ),
        );
        const recovered = yield* readDevinSessionDatabase(missingColsPath);
        assert.isFalse(recovered.missing);
        assert.isFalse(recovered.error);
        assert.deepStrictEqual(
          recovered.records.map((r) => r.dedupeKey),
          ["devin:request:req-rec"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "dedupes mixed request/message IDs identically across all permutations, preserves shared-placeholder requests, and picks earliest before window filtering",
    () =>
      Effect.gen(function* () {
        const permute = <T>(items: readonly T[]): T[][] => {
          if (items.length <= 1) return [[...items]];
          const out: T[][] = [];
          for (let i = 0; i < items.length; i += 1) {
            const rest = [...items.slice(0, i), ...items.slice(i + 1)];
            for (const tail of permute(rest)) out.push([items[i]!, ...tail]);
          }
          return out;
        };

        interface Spec {
          readonly tag: string;
          readonly req: string | null;
          readonly msg: string;
          readonly tsMs: number;
        }
        const patterns: ReadonlyArray<{
          readonly name: string;
          readonly rows: readonly Spec[];
          readonly expected: readonly { readonly tag: string; readonly tsMs: number }[];
        }> = [
          {
            name: "single-msg-before-two-req",
            rows: [
              { tag: "m-early", req: null, msg: "m", tsMs: DAY1_SEC * 1000 },
              { tag: "r-b", req: "r", msg: "b", tsMs: DAY2_SEC * 1000 },
              { tag: "r-m", req: "r", msg: "m", tsMs: (DAY2_SEC + 10) * 1000 },
            ],
            expected: [{ tag: "m-early", tsMs: DAY1_SEC * 1000 }],
          },
          {
            name: "two-msg-two-req",
            rows: [
              { tag: "m-early", req: null, msg: "m", tsMs: DAY1_SEC * 1000 },
              { tag: "b-mid", req: null, msg: "b", tsMs: (DAY1_SEC + 60) * 1000 },
              { tag: "r-m", req: "r", msg: "m", tsMs: DAY2_SEC * 1000 },
              { tag: "r-b", req: "r", msg: "b", tsMs: (DAY2_SEC + 10) * 1000 },
            ],
            expected: [{ tag: "m-early", tsMs: DAY1_SEC * 1000 }],
          },
          {
            name: "two-req-shared-placeholder-and-bound-msg",
            rows: [
              { tag: "r-m", req: "r", msg: "m", tsMs: DAY2_SEC * 1000 },
              { tag: "r2-m", req: "r2", msg: "m", tsMs: (DAY2_SEC + 20) * 1000 },
              { tag: "r2-b", req: "r2", msg: "b", tsMs: (DAY2_SEC + 10) * 1000 },
              { tag: "b-early", req: null, msg: "b", tsMs: DAY1_SEC * 1000 },
              { tag: "m-ambig", req: null, msg: "m", tsMs: (DAY1_SEC - 60) * 1000 },
            ],
            expected: [
              { tag: "b-early", tsMs: DAY1_SEC * 1000 },
              { tag: "r-m", tsMs: DAY2_SEC * 1000 },
            ],
          },
          {
            name: "two-req-shared-c-and-bound-m",
            rows: [
              { tag: "m-early", req: null, msg: "m", tsMs: DAY1_SEC * 1000 },
              { tag: "r-b", req: "r", msg: "b", tsMs: DAY2_SEC * 1000 },
              { tag: "r-c", req: "r", msg: "c", tsMs: (DAY2_SEC + 10) * 1000 },
              { tag: "r-m", req: "r", msg: "m", tsMs: (DAY2_SEC + 20) * 1000 },
              { tag: "r2-c", req: "r2", msg: "c", tsMs: (DAY2_SEC + 30) * 1000 },
            ],
            expected: [
              { tag: "m-early", tsMs: DAY1_SEC * 1000 },
              { tag: "r2-c", tsMs: (DAY2_SEC + 30) * 1000 },
            ],
          },
        ];

        const { dbPath, db } = yield* withTempDb("devin-db-mixed-perms-");
        const fixtures: RowFixture[] = [];
        const expectedSessions: string[] = [];
        const expectedByGroup = new Map<
          string,
          readonly { readonly sessionId: string; readonly tsMs: number }[]
        >();

        let groupIndex = 0;
        for (const pattern of patterns) {
          for (const order of permute(pattern.rows)) {
            const prefix = `g${groupIndex}:${pattern.name}:`;
            groupIndex += 1;
            expectedByGroup.set(
              prefix,
              pattern.expected
                .map(({ tag, tsMs }) => ({ sessionId: `${prefix}${tag}`, tsMs }))
                .toSorted((a, b) => a.sessionId.localeCompare(b.sessionId)),
            );
            for (const row of order) {
              const sessionId = `${prefix}${row.tag}`;
              expectedSessions.push(sessionId);
              fixtures.push({
                rowId: fixtures.length + 1,
                sessionId,
                rowCreatedAt: Math.floor(row.tsMs / 1000),
                requestId: row.req === null ? null : `${prefix}${row.req}`,
                messageId: `${prefix}${row.msg}`,
                createdAt: row.tsMs,
              });
            }
          }
        }
        yield* db.withTransaction(insertRows(db, fixtures));

        const full = yield* readDevinSessionDatabase(dbPath);
        const day2 = yield* readDevinSessionDatabase(dbPath, DAY2_START_MS);
        assert.isFalse(full.error);
        assert.isFalse(day2.error);
        assert.strictEqual(full.sessionIds.size, expectedSessions.length);
        assert.strictEqual(day2.sessionIds.size, expectedSessions.length);

        const groupOf = (records: typeof full.records) => {
          const grouped = new Map<
            string,
            Array<{ readonly sessionId: string; readonly tsMs: number }>
          >();
          for (const record of records) {
            const prefix = record.sessionId.slice(0, record.sessionId.lastIndexOf(":") + 1);
            const list = grouped.get(prefix) ?? [];
            list.push({ sessionId: record.sessionId, tsMs: record.timestampMs });
            grouped.set(prefix, list);
          }
          return grouped;
        };

        const fullByGroup = groupOf(full.records);
        const day2ByGroup = groupOf(day2.records);
        for (const [prefix, expected] of expectedByGroup) {
          const actualFull = (fullByGroup.get(prefix) ?? []).toSorted((a, b) =>
            a.sessionId.localeCompare(b.sessionId),
          );
          assert.deepStrictEqual(actualFull, expected, `full mismatch for ${prefix}`);
          const actualDay2 = (day2ByGroup.get(prefix) ?? []).toSorted((a, b) =>
            a.sessionId.localeCompare(b.sessionId),
          );
          assert.deepStrictEqual(
            actualDay2,
            expected.filter((item) => item.tsMs >= DAY2_START_MS),
            `narrow mismatch for ${prefix}`,
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves equal-total conflicting token splits deterministically across row order and database placement",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly firstMetrics: Record<string, number>;
          readonly secondMetrics: Record<string, number>;
          readonly expectedTotals: {
            readonly uncachedInputTokens: number;
            readonly cachedInputTokens: number;
            readonly cacheCreationTokens: number;
            readonly outputTokens: number;
            readonly reasoningTokens: number;
          };
        }> = [
          {
            name: "uncached-vs-cache-read",
            firstMetrics: {
              input_tokens: 10,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
              output_tokens: 5,
            },
            secondMetrics: {
              input_tokens: 0,
              cache_read_tokens: 10,
              cache_creation_tokens: 0,
              output_tokens: 5,
            },
            expectedTotals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 10,
              cacheCreationTokens: 0,
              outputTokens: 5,
              reasoningTokens: 0,
            },
          },
          {
            name: "cache-read-vs-cache-creation",
            firstMetrics: {
              input_tokens: 2,
              cache_read_tokens: 8,
              cache_creation_tokens: 0,
              output_tokens: 5,
            },
            secondMetrics: {
              input_tokens: 2,
              cache_read_tokens: 0,
              cache_creation_tokens: 8,
              output_tokens: 5,
            },
            expectedTotals: {
              uncachedInputTokens: 2,
              cachedInputTokens: 0,
              cacheCreationTokens: 8,
              outputTokens: 5,
              reasoningTokens: 0,
            },
          },
        ];

        for (const testCase of cases) {
          const firstSplit: RowFixture = {
            sessionId: `sess-split-${testCase.name}`,
            rowCreatedAt: DAY1_SEC,
            requestId: null,
            messageId: `msg-split-${testCase.name}`,
            createdAt: DAY1_ISO,
            model: "swe-2-1-high",
            metrics: testCase.firstMetrics,
          };
          const secondSplit: RowFixture = {
            sessionId: `sess-split-${testCase.name}`,
            rowCreatedAt: DAY1_SEC,
            requestId: null,
            messageId: `msg-split-${testCase.name}`,
            createdAt: DAY1_ISO,
            model: "swe-2-1-high",
            metrics: testCase.secondMetrics,
          };
          const explicitBinding: RowFixture = {
            sessionId: `sess-split-bind-${testCase.name}`,
            rowCreatedAt: DAY2_SEC,
            requestId: `req-split-${testCase.name}`,
            messageId: `msg-split-${testCase.name}`,
            createdAt: DAY2_ISO,
            model: "swe-2-1-high",
            metrics: { input_tokens: 10, output_tokens: 5 },
          };

          const forward = yield* withTempDb(`devin-db-split-fwd-${testCase.name}-`);
          yield* insertRows(forward.db, [firstSplit, secondSplit, explicitBinding]);
          const reversed = yield* withTempDb(`devin-db-split-rev-${testCase.name}-`);
          yield* insertRows(reversed.db, [secondSplit, firstSplit, explicitBinding]);

          const forwardFull = yield* readDevinSessionDatabase(forward.dbPath);
          const reversedFull = yield* readDevinSessionDatabase(reversed.dbPath);
          const forwardWindow = yield* readDevinSessionDatabase(forward.dbPath, DAY2_START_MS);
          const reversedWindow = yield* readDevinSessionDatabase(reversed.dbPath, DAY2_START_MS);

          assert.strictEqual(forwardFull.records.length, 1, testCase.name);
          assert.strictEqual(reversedFull.records.length, 1, testCase.name);
          assert.deepStrictEqual(
            forwardFull.records[0]!.totals,
            testCase.expectedTotals,
            testCase.name,
          );
          assert.deepStrictEqual(
            reversedFull.records[0]!.totals,
            testCase.expectedTotals,
            testCase.name,
          );
          assert.strictEqual(forwardFull.records[0]!.timestampMs, Date.parse(DAY1_ISO));
          assert.strictEqual(reversedFull.records[0]!.timestampMs, Date.parse(DAY1_ISO));
          assert.deepStrictEqual(forwardWindow.records, [], testCase.name);
          assert.deepStrictEqual(reversedWindow.records, [], testCase.name);

          const placements: ReadonlyArray<{
            readonly label: string;
            readonly aRows: ReadonlyArray<RowFixture>;
            readonly bRows: ReadonlyArray<RowFixture>;
          }> = [
            {
              label: "first-in-a",
              aRows: [firstSplit, explicitBinding],
              bRows: [secondSplit],
            },
            {
              label: "second-in-a-binding-in-b",
              aRows: [secondSplit],
              bRows: [firstSplit, explicitBinding],
            },
            {
              label: "second-in-a-binding-in-a",
              aRows: [secondSplit, explicitBinding],
              bRows: [firstSplit],
            },
          ];

          for (const placement of placements) {
            const dbA = yield* withTempDb(`devin-db-split-a-${testCase.name}-`);
            yield* insertRows(dbA.db, placement.aRows);
            const dbB = yield* withTempDb(`devin-db-split-b-${testCase.name}-`);
            yield* insertRows(dbB.db, placement.bRows);
            assert.isTrue(dbA.dbPath < dbB.dbPath, `${testCase.name}:${placement.label}`);

            const readA = yield* readDevinSessionDatabase(dbA.dbPath);
            const readB = yield* readDevinSessionDatabase(dbB.dbPath);

            const abRecords = [
              ...resolveDevinSessionDatabaseRecords([readA.summary, readB.summary]).values(),
            ].flat();
            const baRecords = [
              ...resolveDevinSessionDatabaseRecords([readB.summary, readA.summary]).values(),
            ].flat();
            assert.strictEqual(abRecords.length, 1, `${testCase.name}:${placement.label}:ab`);
            assert.strictEqual(baRecords.length, 1, `${testCase.name}:${placement.label}:ba`);
            assert.deepStrictEqual(
              abRecords[0]!.totals,
              testCase.expectedTotals,
              `${testCase.name}:${placement.label}:ab`,
            );
            assert.deepStrictEqual(
              baRecords[0]!.totals,
              testCase.expectedTotals,
              `${testCase.name}:${placement.label}:ba`,
            );
            assert.strictEqual(abRecords[0]!.timestampMs, Date.parse(DAY1_ISO));
            assert.strictEqual(baRecords[0]!.timestampMs, Date.parse(DAY1_ISO));
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses cached snapshot when first read auto-creates an empty WAL and still invalidates on real WAL commits and checkpoints",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-db-empty-wal-" });
        const dbPath = path.join(dir, "sessions.db");
        const walPath = `${dbPath}-wal`;

        yield* writeClosedDb(dbPath, (db) =>
          createDevinSchema(db, { wal: true }).pipe(
            Effect.andThen(
              insertRows(db, [{ sessionId: "sess-1", requestId: "req-1", messageId: "msg-1" }]),
            ),
          ),
        );
        assert.isFalse(yield* fileSystem.exists(walPath));

        const first = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(first.error);
        assert.deepStrictEqual(
          first.records.map((r) => r.dedupeKey),
          ["devin:request:req-1"],
        );

        // SQLite creates a 0-byte WAL when opening a cleanly closed WAL database read-only;
        // if the platform removes it on close, create a 0-byte WAL explicitly to verify equivalence.
        if (!(yield* fileSystem.exists(walPath))) {
          yield* fileSystem.writeFileString(walPath, "");
        }
        assert.strictEqual(Number((yield* fileSystem.stat(walPath)).size), 0);

        const second = yield* readDevinSessionDatabase(dbPath);
        assert.isFalse(second.error);
        assert.strictEqual(second.records, first.records);
        assert.strictEqual(second.sessionIds, first.sessionIds);

        // A real WAL-only commit must still invalidate the cached snapshot.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* openDatabase(dbPath);
            yield* writer.unsafe("PRAGMA wal_autocheckpoint = 0");
            yield* insertRows(writer, [
              { rowId: 2, sessionId: "sess-2", requestId: "req-2", messageId: "msg-2" },
            ]);
            assert.isAbove(Number((yield* fileSystem.stat(walPath)).size), 0);

            const afterWal = yield* readDevinSessionDatabase(dbPath);
            assert.isFalse(afterWal.error);
            assert.notStrictEqual(afterWal.records, first.records);
            assert.deepStrictEqual(
              afterWal.records.map((r) => r.dedupeKey),
              ["devin:request:req-1", "devin:request:req-2"],
            );

            // Transitioning from a nonempty WAL back to a truncated empty WAL also invalidates.
            yield* writer.unsafe("PRAGMA wal_checkpoint(TRUNCATE)");
            assert.strictEqual(Number((yield* fileSystem.stat(walPath)).size), 0);
            const afterTruncate = yield* readDevinSessionDatabase(dbPath);
            assert.isFalse(afterTruncate.error);
            assert.notStrictEqual(afterTruncate.records, afterWal.records);
            assert.strictEqual(afterTruncate.records.length, 2);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
