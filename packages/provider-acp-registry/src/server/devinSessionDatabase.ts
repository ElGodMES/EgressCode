import type { UsageTokenTotals } from "@egresscode/contracts";
import {
  parseTimestampMs,
  totalTokens,
  type UsageRecord,
} from "@egresscode/provider-core/server/usage";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

export interface DevinNativeDedupeCandidate {
  readonly dbPath: string;
  readonly record: UsageRecord;
  readonly rowCreatedAtMs: number;
  readonly messageId: string;
  readonly rowOrder: number;
}

export interface DevinNativeExplicitRequestSummary {
  readonly best: DevinNativeDedupeCandidate;
  readonly messageIds: ReadonlySet<string>;
}

/** Compact per-database sufficient summary for single- and cross-database deduplication. */
export interface DevinSessionDatabaseSummary {
  readonly explicitRequests: ReadonlyMap<string, DevinNativeExplicitRequestSummary>;
  readonly messageOnly: ReadonlyMap<string, DevinNativeDedupeCandidate>;
  readonly nodeOnly: ReadonlyMap<string, DevinNativeDedupeCandidate>;
}

export interface DevinSessionDatabaseReadResult {
  readonly path: string;
  readonly records: readonly UsageRecord[];
  /** Internal sufficient summary for cross-database deduplication before window filtering. */
  readonly summary: DevinSessionDatabaseSummary;
  /** Every session covered by a usage-bearing assistant row, including copied and out-of-window rows. */
  readonly sessionIds: ReadonlySet<string>;
  readonly missing: boolean;
  readonly error: boolean;
}

interface CachedSessionDatabase {
  readonly version: string;
  readonly records: readonly UsageRecord[];
  readonly summary: DevinSessionDatabaseSummary;
  readonly sessionIds: ReadonlySet<string>;
}

interface ProjectedDevinRow {
  readonly row_id: unknown;
  readonly session_id: unknown;
  readonly node_id: unknown;
  readonly created_at: unknown;
  readonly projected: unknown;
}

interface ParsedDevinRow {
  readonly sessionId: string;
  readonly requestId: string;
  readonly messageId: string;
  readonly dedupeKey: string;
  readonly rowCreatedAtMs: number;
  readonly record: UsageRecord;
}

const MESSAGE_PAGE_SIZE = 128;
const MAX_CACHED_DATABASES = 64;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MIN_UNIX_SECONDS = 1e8;
const UNIX_MILLISECONDS_THRESHOLD = 1e12;
const STRICT_NUMERIC_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const NUMERIC_EPOCH_PATTERN = /^\d{9,}(?:\.\d+)?$/;
const EMPTY_SESSION_IDS: ReadonlySet<string> = new Set<string>();
const EMPTY_DATABASE_SUMMARY: DevinSessionDatabaseSummary = {
  explicitRequests: new Map(),
  messageOnly: new Map(),
  nodeOnly: new Map(),
};

// Normalized snapshots keyed by canonical DB path so window changes reuse one scan.
const snapshotCache = new Map<string, CachedSessionDatabase>();
// Serialize scans with one permit to bound concurrent memory across large DBs and share cache entries.
const scanLock = Semaphore.makeUnsafe(1);

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function idText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return "";
}

function parseTokenField(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isValidTimestampMs(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_DATE_MS;
}

function numericEpochToMs(value: number): number | null {
  if (!Number.isFinite(value) || value < MIN_UNIX_SECONDS) return null;
  const ms = value >= UNIX_MILLISECONDS_THRESHOLD ? Math.trunc(value) : Math.round(value * 1000);
  return isValidTimestampMs(ms) ? ms : null;
}

function parseDevinTimestampMs(value: unknown): number | null {
  if (typeof value === "number") return numericEpochToMs(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (STRICT_NUMERIC_PATTERN.test(trimmed)) {
    return NUMERIC_EPOCH_PATTERN.test(trimmed) ? numericEpochToMs(Number(trimmed)) : null;
  }
  const parsed = parseTimestampMs(trimmed);
  return parsed !== null && isValidTimestampMs(parsed) ? parsed : null;
}

function parseProjectedDevinRow(row: ProjectedDevinRow): ParsedDevinRow | null {
  const sessionId = nonEmptyText(row.session_id);
  if (!sessionId || typeof row.projected !== "string") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.projected);
  } catch {
    return null;
  }
  const projected = object(parsed);
  const uncachedInputTokens = parseTokenField(projected.input_tokens);
  const cachedInputTokens = parseTokenField(projected.cache_read_tokens);
  const cacheCreationTokens = parseTokenField(projected.cache_creation_tokens);
  const outputTokens = parseTokenField(projected.output_tokens);
  if (
    uncachedInputTokens === null ||
    cachedInputTokens === null ||
    cacheCreationTokens === null ||
    outputTokens === null
  ) {
    return null;
  }

  // Native Devin CLI metrics already separate uncached input, cache reads, cache writes and output.
  const totals: UsageTokenTotals = {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: 0,
  };
  const total = totalTokens(totals);
  if (total <= 0 || !Number.isSafeInteger(total)) return null;

  const model = nonEmptyText(projected.generation_model);
  if (!model) return null;

  const rowTimestampMs = parseDevinTimestampMs(row.created_at);
  const timestampMs = parseDevinTimestampMs(projected.created_at) ?? rowTimestampMs;
  if (timestampMs === null) return null;
  const rowCreatedAtMs = rowTimestampMs ?? timestampMs;

  const requestId = idText(projected.request_id);
  const messageId = idText(projected.message_id);
  const nodeId = idText(row.node_id);
  const dedupeKey = requestId
    ? `devin:request:${requestId}`
    : messageId
      ? `devin:message:${messageId}`
      : nodeId
        ? `devin:node:${sessionId}:${nodeId}`
        : null;
  if (dedupeKey === null) return null;

  return {
    sessionId,
    requestId,
    messageId,
    dedupeKey,
    rowCreatedAtMs,
    record: {
      provider: "devin",
      timestampMs,
      model,
      sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey,
    },
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareTokenTotals(left: UsageTokenTotals, right: UsageTokenTotals): number {
  const totalOrder = totalTokens(left) - totalTokens(right);
  if (totalOrder !== 0) return totalOrder;
  if (left.uncachedInputTokens !== right.uncachedInputTokens) {
    return left.uncachedInputTokens - right.uncachedInputTokens;
  }
  if (left.cachedInputTokens !== right.cachedInputTokens) {
    return left.cachedInputTokens - right.cachedInputTokens;
  }
  if (left.cacheCreationTokens !== right.cacheCreationTokens) {
    return left.cacheCreationTokens - right.cacheCreationTokens;
  }
  if (left.outputTokens !== right.outputTokens) {
    return left.outputTokens - right.outputTokens;
  }
  return left.reasoningTokens - right.reasoningTokens;
}

function compareNativeCandidate(
  left: DevinNativeDedupeCandidate,
  right: DevinNativeDedupeCandidate,
): number {
  if (left.record.timestampMs !== right.record.timestampMs) {
    return left.record.timestampMs - right.record.timestampMs;
  }
  if (left.rowCreatedAtMs !== right.rowCreatedAtMs) {
    return left.rowCreatedAtMs - right.rowCreatedAtMs;
  }
  const sessionOrder = compareText(left.record.sessionId, right.record.sessionId);
  if (sessionOrder !== 0) return sessionOrder;
  const keyOrder = compareText(left.record.dedupeKey ?? "", right.record.dedupeKey ?? "");
  if (keyOrder !== 0) return keyOrder;
  const messageOrder = compareText(left.messageId, right.messageId);
  if (messageOrder !== 0) return messageOrder;
  const modelOrder = compareText(left.record.model, right.record.model);
  if (modelOrder !== 0) return modelOrder;
  const tokenOrder = compareTokenTotals(left.record.totals, right.record.totals);
  if (tokenOrder !== 0) return tokenOrder;
  return compareText(left.dbPath, right.dbPath);
}

export function resolveDevinSessionDatabaseRecords(
  summaries: ReadonlyArray<DevinSessionDatabaseSummary>,
): ReadonlyMap<string, readonly UsageRecord[]> {
  const explicitRequests = new Map<
    string,
    { best: DevinNativeDedupeCandidate; readonly messageIds: Set<string> }
  >();
  const messageOnly = new Map<string, DevinNativeDedupeCandidate>();
  const nodeOnly = new Map<string, DevinNativeDedupeCandidate>();

  for (const summary of summaries) {
    for (const [requestId, group] of summary.explicitRequests) {
      const existing = explicitRequests.get(requestId);
      if (existing === undefined) {
        explicitRequests.set(requestId, {
          best: group.best,
          messageIds: new Set(group.messageIds),
        });
      } else {
        for (const messageId of group.messageIds) existing.messageIds.add(messageId);
        if (compareNativeCandidate(group.best, existing.best) < 0) {
          existing.best = group.best;
        }
      }
    }
    for (const [messageId, candidate] of summary.messageOnly) {
      const existing = messageOnly.get(messageId);
      if (existing === undefined || compareNativeCandidate(candidate, existing) < 0) {
        messageOnly.set(messageId, candidate);
      }
    }
    for (const [dedupeKey, candidate] of summary.nodeOnly) {
      const existing = nodeOnly.get(dedupeKey);
      if (existing === undefined || compareNativeCandidate(candidate, existing) < 0) {
        nodeOnly.set(dedupeKey, candidate);
      }
    }
  }

  const requestsByMessage = new Map<string, Set<string>>();
  for (const [requestId, group] of explicitRequests) {
    for (const messageId of group.messageIds) {
      let owners = requestsByMessage.get(messageId);
      if (owners === undefined) {
        owners = new Set<string>();
        requestsByMessage.set(messageId, owners);
      }
      owners.add(requestId);
    }
  }

  // Bind message-only copies to a uniquely matching explicit request; drop ambiguous placeholders.
  const boundMessageWinner = new Map<string, DevinNativeDedupeCandidate>();
  const winners: DevinNativeDedupeCandidate[] = [];
  for (const [messageId, candidate] of messageOnly) {
    const owners = requestsByMessage.get(messageId);
    if (owners === undefined || owners.size === 0) {
      winners.push(candidate);
      continue;
    }
    if (owners.size === 1) {
      const onlyRequestId = owners.values().next().value!;
      const existing = boundMessageWinner.get(onlyRequestId);
      if (existing === undefined || compareNativeCandidate(candidate, existing) < 0) {
        boundMessageWinner.set(onlyRequestId, candidate);
      }
    }
  }

  for (const [requestId, group] of explicitRequests) {
    const boundCandidate = boundMessageWinner.get(requestId);
    winners.push(
      boundCandidate !== undefined && compareNativeCandidate(boundCandidate, group.best) < 0
        ? boundCandidate
        : group.best,
    );
  }

  for (const candidate of nodeOnly.values()) {
    winners.push(candidate);
  }

  const byDbPath = new Map<string, DevinNativeDedupeCandidate[]>();
  for (const winner of winners) {
    const list = byDbPath.get(winner.dbPath);
    if (list === undefined) {
      byDbPath.set(winner.dbPath, [winner]);
    } else {
      list.push(winner);
    }
  }

  const recordsByDbPath = new Map<string, readonly UsageRecord[]>();
  for (const [dbPath, list] of byDbPath) {
    list.sort((left, right) => left.rowOrder - right.rowOrder);
    recordsByDbPath.set(
      dbPath,
      list.map((candidate) => candidate.record),
    );
  }
  return recordsByDbPath;
}

const statOptional = (fileSystem: FileSystem.FileSystem, target: string) =>
  fileSystem.stat(target).pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (cause) =>
        isNotFound(cause)
          ? Effect.succeed(Option.none<FileSystem.File.Info>())
          : Effect.fail(cause),
    }),
  );

const fileStamp = (info: Option.Option<FileSystem.File.Info>): string =>
  Option.match(info, {
    onNone: () => "none",
    onSome: (stat) =>
      `${stat.dev}:${Option.getOrNull(stat.ino)}:${Option.getOrNull(stat.birthtime)?.getTime()}:${stat.size}:${Option.getOrNull(stat.mtime)?.getTime()}`,
  });

// An absent WAL and a 0-byte WAL created on first read-only open carry no SQLite frames.
const walStamp = (info: Option.Option<FileSystem.File.Info>): string =>
  Option.match(info, {
    onNone: () => "none",
    onSome: (stat) => (BigInt(stat.size) === 0n ? "none" : fileStamp(info)),
  });

function setCachedSnapshot(canonicalPath: string, entry: CachedSessionDatabase): void {
  snapshotCache.delete(canonicalPath);
  snapshotCache.set(canonicalPath, entry);
  if (snapshotCache.size > MAX_CACHED_DATABASES) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest !== undefined) snapshotCache.delete(oldest);
  }
}

function buildResult(
  canonicalPath: string,
  entry: CachedSessionDatabase,
  windowStartMs?: number,
): DevinSessionDatabaseReadResult {
  const records =
    windowStartMs !== undefined
      ? entry.records.filter((record) => record.timestampMs >= windowStartMs)
      : entry.records;
  return {
    path: canonicalPath,
    records,
    summary: entry.summary,
    sessionIds: entry.sessionIds,
    missing: false,
    error: false,
  };
}

const VALID_ASSISTANT_PREDICATE = `CASE
  WHEN typeof(chat_message) = 'text' AND json_valid(chat_message)
    THEN chat_message ->> '$.role' = 'assistant'
  ELSE 0
END = 1`;

const PROJECTED_USAGE_FIELDS = `CASE
  WHEN typeof(chat_message) = 'text' AND json_valid(chat_message)
    THEN json_object(
      'message_id', chat_message -> '$.message_id',
      'request_id', chat_message -> '$.metadata.request_id',
      'created_at', chat_message -> '$.metadata.created_at',
      'generation_model', chat_message -> '$.metadata.generation_model',
      'input_tokens', chat_message -> '$.metadata.metrics.input_tokens',
      'cache_read_tokens', chat_message -> '$.metadata.metrics.cache_read_tokens',
      'cache_creation_tokens', chat_message -> '$.metadata.metrics.cache_creation_tokens',
      'output_tokens', chat_message -> '$.metadata.metrics.output_tokens'
    )
END`;

export const readDevinSessionDatabase = Effect.fn("readDevinSessionDatabase")(function* (
  filename: string,
  windowStartMs?: number,
): Effect.fn.Return<DevinSessionDatabaseReadResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(filename);

  let canonicalError = false;
  const canonicalPath = yield* fileSystem.realPath(filename).pipe(
    Effect.catchTags({
      PlatformError: (cause) => {
        if (!isNotFound(cause)) canonicalError = true;
        return Effect.succeed<string | null>(null);
      },
    }),
  );
  if (canonicalPath === null) {
    snapshotCache.delete(resolved);
    return {
      path: resolved,
      records: [],
      summary: EMPTY_DATABASE_SUMMARY,
      sessionIds: EMPTY_SESSION_IDS,
      missing: !canonicalError,
      error: canonicalError,
    };
  }

  let statFailed = false;
  // Captured before opening SQLite so any commit racing the scan invalidates this stamp.
  const walPath = `${canonicalPath}-wal`;
  const [mainInfo, walInfo] = yield* Effect.all([
    statOptional(fileSystem, canonicalPath),
    statOptional(fileSystem, walPath),
  ]).pipe(
    Effect.catchTags({
      PlatformError: () => {
        statFailed = true;
        return Effect.succeed<
          readonly [Option.Option<FileSystem.File.Info>, Option.Option<FileSystem.File.Info>]
        >([Option.none(), Option.none()]);
      },
    }),
  );

  if (statFailed) {
    snapshotCache.delete(canonicalPath);
    return {
      path: canonicalPath,
      records: [],
      summary: EMPTY_DATABASE_SUMMARY,
      sessionIds: EMPTY_SESSION_IDS,
      missing: false,
      error: true,
    };
  }
  if (Option.isNone(mainInfo)) {
    snapshotCache.delete(canonicalPath);
    return {
      path: canonicalPath,
      records: [],
      summary: EMPTY_DATABASE_SUMMARY,
      sessionIds: EMPTY_SESSION_IDS,
      missing: true,
      error: false,
    };
  }
  if (mainInfo.value.type !== "File" || (Option.isSome(walInfo) && walInfo.value.type !== "File")) {
    snapshotCache.delete(canonicalPath);
    return {
      path: canonicalPath,
      records: [],
      summary: EMPTY_DATABASE_SUMMARY,
      sessionIds: EMPTY_SESSION_IDS,
      missing: false,
      error: true,
    };
  }

  const version = `${fileStamp(mainInfo)}/${walStamp(walInfo)}`;

  const cached = snapshotCache.get(canonicalPath);
  if (cached !== undefined && cached.version === version) {
    yield* Effect.annotateCurrentSpan({
      "usage.database_rows": 0,
      "usage.database_pages": 0,
      "usage.database_cache_hit": true,
    });
    return buildResult(canonicalPath, cached, windowStartMs);
  }

  const sessionIds = new Set<string>();
  const explicitRequests = new Map<
    string,
    { best: DevinNativeDedupeCandidate; readonly messageIds: Set<string> }
  >();
  const messageOnly = new Map<string, DevinNativeDedupeCandidate>();
  const nodeOnly = new Map<string, DevinNativeDedupeCandidate>();
  let rowOrder = 0;
  let databaseRows = 0;
  let databasePages = 0;
  let error = false;

  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Fail promptly on live-writer locks instead of stalling the server.
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const tables = yield* sql.unsafe<{ readonly name: unknown }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_nodes'",
    );
    if (tables.length === 0) {
      error = true;
      return;
    }
    const columns = new Set(
      (yield* sql.unsafe<{ readonly name: unknown }>("PRAGMA table_info(message_nodes)")).map(
        (row) => row.name,
      ),
    );
    if (!columns.has("row_id") || !columns.has("session_id") || !columns.has("chat_message")) {
      error = true;
      return;
    }
    const nodeIdColumn = columns.has("node_id") ? "node_id" : "NULL AS node_id";
    const createdAtColumn = columns.has("created_at") ? "created_at" : "NULL AS created_at";

    let lastRowId: number | null = null;
    while (true) {
      const where: string =
        lastRowId === null
          ? `row_id IS NOT NULL AND ${VALID_ASSISTANT_PREDICATE}`
          : `row_id > ? AND ${VALID_ASSISTANT_PREDICATE}`;
      const params: ReadonlyArray<number> =
        lastRowId === null ? [MESSAGE_PAGE_SIZE] : [lastRowId, MESSAGE_PAGE_SIZE];
      databasePages += 1;
      // Omit per-page spans; the enclosing scan records row and page counts.
      const rows: ReadonlyArray<ProjectedDevinRow> = yield* sql
        .unsafe<ProjectedDevinRow>(
          `SELECT row_id, session_id, ${nodeIdColumn}, ${createdAtColumn}, ${PROJECTED_USAGE_FIELDS} AS projected
           FROM message_nodes
           WHERE ${where}
           ORDER BY row_id ASC
           LIMIT ?`,
          params,
        )
        .pipe(Effect.withTracerEnabled(false));
      databaseRows += rows.length;
      for (const row of rows) {
        const parsed = parseProjectedDevinRow(row);
        if (parsed === null) continue;
        // Retain copied sessions before deduping so downstream fallbacks do not double-count them.
        sessionIds.add(parsed.sessionId);
        const candidate: DevinNativeDedupeCandidate = {
          dbPath: canonicalPath,
          record: parsed.record,
          rowCreatedAtMs: parsed.rowCreatedAtMs,
          messageId: parsed.messageId,
          rowOrder: rowOrder++,
        };
        if (parsed.requestId) {
          const group = explicitRequests.get(parsed.requestId);
          if (group === undefined) {
            const messageIds = new Set<string>();
            if (parsed.messageId) messageIds.add(parsed.messageId);
            explicitRequests.set(parsed.requestId, { best: candidate, messageIds });
          } else {
            if (parsed.messageId) group.messageIds.add(parsed.messageId);
            if (compareNativeCandidate(candidate, group.best) < 0) group.best = candidate;
          }
        } else if (parsed.messageId) {
          const existing = messageOnly.get(parsed.messageId);
          if (existing === undefined || compareNativeCandidate(candidate, existing) < 0) {
            messageOnly.set(parsed.messageId, candidate);
          }
        } else {
          const existing = nodeOnly.get(parsed.dedupeKey);
          if (existing === undefined || compareNativeCandidate(candidate, existing) < 0) {
            nodeOnly.set(parsed.dedupeKey, candidate);
          }
        }
      }
      if (rows.length < MESSAGE_PAGE_SIZE) break;
      const tailRowId: unknown = rows[rows.length - 1]?.row_id;
      if (
        typeof tailRowId !== "number" ||
        !Number.isSafeInteger(tailRowId) ||
        (lastRowId !== null && tailRowId <= lastRowId)
      ) {
        error = true;
        break;
      }
      lastRowId = tailRowId;
      yield* Effect.yieldNow;
    }
  }).pipe(
    (read) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
    // Run the scan on a read-only reader worker so large databases do not block the event loop.
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename: canonicalPath, readonly: true, readerWorker: true }),
    ),
    Effect.catchTags({
      SqlError: () => {
        error = true;
        return Effect.void;
      },
    }),
  );

  yield* Effect.annotateCurrentSpan({
    "usage.database_rows": databaseRows,
    "usage.database_pages": databasePages,
    "usage.database_cache_hit": false,
  });

  if (error) {
    snapshotCache.delete(canonicalPath);
    return {
      path: canonicalPath,
      records: [],
      summary: EMPTY_DATABASE_SUMMARY,
      sessionIds: EMPTY_SESSION_IDS,
      missing: false,
      error: true,
    };
  }

  const summary: DevinSessionDatabaseSummary = { explicitRequests, messageOnly, nodeOnly };
  const records = resolveDevinSessionDatabaseRecords([summary]).get(canonicalPath) ?? [];
  const entry: CachedSessionDatabase = { version, records, summary, sessionIds };
  setCachedSnapshot(canonicalPath, entry);
  return buildResult(canonicalPath, entry, windowStartMs);
}, scanLock.withPermit);
