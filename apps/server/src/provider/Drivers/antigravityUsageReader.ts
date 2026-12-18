// @effect-diagnostics-next-line nodeBuiltinImport:off - Hashing non-empty WALs on cache miss stays local to the reader without widening its Effect requirements.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's File.Info has no ctime, ino, or nanosecond mtime, which the cache fingerprint needs.
import * as NodeFSP from "node:fs/promises";
import { pipe } from "effect/Function";

import type { UsageRecord } from "@egresscode/provider-core/server/usage";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const GEN_ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_DATA_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
const GEN_TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
const STEP_ROOT_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2]);
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);

function fields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    const first = bytes[offset];
    if (first !== undefined && first < 128) {
      offset++;
      return first;
    }
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  const skipVarint = () => {
    for (let index = 0; index < 10; index++) {
      const byte = bytes[offset++];
      if (byte === undefined || (index === 9 && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      if (byte < 128) return;
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    if (wanted !== undefined && !wanted.has(number)) {
      if (wire === 0) {
        skipVarint();
      } else if (wire === 1 || wire === 5 || wire === 2) {
        const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
        if (typeof length !== "number") throw new Error("Invalid protobuf field length");
        if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
        offset += length;
      } else {
        throw new Error("Unsupported protobuf wire type");
      }
      continue;
    }
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
      if (wire !== 2) continue;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    const entries = result.get(number) ?? [];
    entries.push(value);
    result.set(number, entries);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number, wanted?: ReadonlySet<number>) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes, wanted);
};
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : UTF8_DECODER.decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
};

// Effort and routing variants share the base model's price.
export const antigravityRateModel = (model: string) => {
  const base = model.replace(/-(?:extra-low|low|medium|high|tiered|control|thinking|agent)$/, "");
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? "gemini-3.5-flash"
    : model === "gemini-3.7-flash-safety-le"
      ? "gemini-3.7-flash"
      : base === "gemini-3-flash"
        ? "gemini-3-flash-preview"
        : base;
};

function withRateModel(record: UsageRecord): UsageRecord {
  const rateModel = antigravityRateModel(record.model);
  return rateModel === record.model ? record : { ...record, rateModel };
}

function modelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const previous = models.get(id);
  models.set(id, previous === undefined || previous === model ? model : null);
}

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes, step ? STEP_ROOT_FIELDS : GEN_ROOT_FIELDS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_DATA_FIELDS);
  const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data;
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice(), USAGE_FIELDS);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry, RETRY_FIELDS), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice(), USAGE_FIELDS));
  }
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);
  return {
    model:
      names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? "",
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8, TIMESTAMP_FIELDS)) ??
        timestamp(nested(data, 1, TIMESTAMP_FIELDS)))
      : timestamp(nested(nested(data, 9, GEN_TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

interface UsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

class AntigravityDatabaseDecodeError extends Schema.TaggedError<AntigravityDatabaseDecodeError>()(
  "AntigravityDatabaseDecodeError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

const isAntigravityDatabaseDecodeError = Schema.is(AntigravityDatabaseDecodeError);

/** Page generations in bounded chunks so large context blobs never spike blocking SQLite reads or RSS. */
const GENERATION_PAGE_ROWS = 16;
const GENERATION_PAGE_MAX_BYTES = 4 * 1024 * 1024;
const STEP_PAGE_ROWS = 64;
const STEP_PAGE_MAX_BYTES = 4 * 1024 * 1024;
const METADATA_CONCURRENCY = 4;
const METADATA_BATCH_SIZE = 64;
const SQLITE_DECODE_CONCURRENCY = 2;
// Only spawn a per-DB reader worker when total bytes reach the multi-megabyte page guard; smaller DBs read faster on the main thread.
const READER_WORKER_MIN_BYTES = GENERATION_PAGE_MAX_BYTES;
const SHARD_LOAD_CONCURRENCY = 8;
const SHARD_WRITE_CONCURRENCY = 8;
const CACHE_SHARD_COUNT = 8;

// Bound active SQLite reader workers across concurrent Antigravity scans.
const sqliteDecodeLock = Semaphore.makeUnsafe(SQLITE_DECODE_CONCURRENCY);

interface CachedMetadataRow {
  readonly idx: number;
  readonly updated: unknown;
  readonly size: unknown;
  readonly contentHash: string;
  readonly entry: Metadata;
}

interface CachedTableRows {
  readonly dbVersion: string;
  readonly version: string;
  readonly rows: Map<number, CachedMetadataRow>;
}

interface ReadDatabaseStats {
  generationRowsListed: number;
  generationRowsDecoded: number;
  generationPages: number;
  stepRowsListed: number;
  stepRowsDecoded: number;
  stepPages: number;
  rowCacheHits: number;
}

interface ReadDatabaseResult {
  readonly data: DecodedDatabase;
  readonly tableRows: ReadonlyArray<readonly [table: string, cached: CachedTableRows]>;
}

const buildBoundedPages = <T extends { readonly size: unknown }>(
  rows: ReadonlyArray<T>,
  maxRows: number,
  maxBytes: number,
): Array<Array<T>> => {
  const pages: Array<Array<T>> = [];
  let page: Array<T> = [];
  let pageBytes = 0;
  for (const row of rows) {
    const rowBytes = typeof row.size === "number" && row.size > 0 ? row.size : 0;
    if (page.length > 0 && (page.length >= maxRows || pageBytes + rowBytes > maxBytes)) {
      pages.push(page);
      page = [];
      pageBytes = 0;
    }
    page.push(row);
    pageBytes += rowBytes;
  }
  if (page.length > 0) pages.push(page);
  return pages;
};

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  canonical: string,
  sessionId: string,
  fallbackTimestamp: number,
  dbVersion: string,
  walVersion: string,
  rowCache: ReadonlyMap<string, CachedTableRows> | undefined,
  stats: ReadDatabaseStats,
  onPage?: (table: "gen_metadata" | "steps", pageIndex: number) => Effect.Effect<void>,
): Effect.fn.Return<ReadDatabaseResult, AntigravityDatabaseDecodeError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  yield* sql.unsafe("PRAGMA busy_timeout = 100").pipe(
    Effect.withTracerEnabled(false),
    Effect.mapError((cause) => new AntigravityDatabaseDecodeError({ path, cause })),
  );
  const tableDdl = new Map<string, string | null>();
  for (const row of yield* sql
    .unsafe<{ readonly name: unknown; readonly sql: unknown }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
    )
    .pipe(
      Effect.withTracerEnabled(false),
      Effect.mapError((cause) => new AntigravityDatabaseDecodeError({ path, cause })),
    )) {
    if (typeof row.name === "string") {
      tableDdl.set(row.name, typeof row.sql === "string" ? row.sql : null);
    }
  }
  // Not a conversation store, e.g. agy's conversation_summaries.db index.
  if (!tableDdl.has("gen_metadata") && !tableDdl.has("steps")) {
    return { data: null, tableRows: [] };
  }
  const columnsOf = (table: string) =>
    sql.unsafe<{ readonly name: unknown }>(`PRAGMA table_info(${table})`).pipe(
      Effect.withTracerEnabled(false),
      Effect.map((rows) => new Set(rows.map((row) => row.name))),
      Effect.mapError((cause) => new AntigravityDatabaseDecodeError({ path, cause })),
    );
  const tableRows: Array<readonly [string, CachedTableRows]> = [];
  // List rowids and byte lengths first, validate DB/WAL version before rowid reuse, then fetch misses in bounded pages.
  const readMetadata = Effect.fnUntraced(function* (
    table: "gen_metadata" | "steps",
    dataCol: "data" | "metadata",
    pageRows: number,
    pageMaxBytes: number,
    step: boolean,
  ) {
    const ddl = tableDdl.get(table);
    let updatedCol: "time_updated" | "updated_at" | null = null;
    if (ddl === null || ddl === undefined || /time_updated|updated_at/i.test(ddl)) {
      const columns = yield* columnsOf(table);
      updatedCol = columns.has("time_updated")
        ? "time_updated"
        : columns.has("updated_at")
          ? "updated_at"
          : null;
    }
    // Always include WAL version; unchanged content is proven via exact DB+WAL version or per-row content hash.
    const version = `${dbVersion}/${walVersion}`;
    const listed = yield* sql
      .unsafe<{
        readonly row_id: number;
        readonly idx: unknown;
        readonly updated: unknown;
        readonly size: unknown;
      }>(
        `SELECT rowid AS row_id, idx, ${updatedCol ?? "NULL"} AS updated, octet_length(${dataCol}) AS size
         FROM ${table}
         ORDER BY rowid`,
      )
      .pipe(
        Effect.withTracerEnabled(false),
        Effect.mapError((cause) => new AntigravityDatabaseDecodeError({ path, cause })),
      );
    if (step) stats.stepRowsListed += listed.length;
    else stats.generationRowsListed += listed.length;

    const cacheKey = `${canonical}\0${table}`;
    const previous = rowCache?.get(cacheKey);
    const exactReusable = previous?.version === version ? previous.rows : undefined;
    const contentReusable =
      exactReusable === undefined && previous?.dbVersion === dbVersion ? previous.rows : undefined;
    const nextRows = new Map<number, CachedMetadataRow>();
    const misses: Array<{
      readonly row_id: number;
      readonly idx: number;
      readonly updated: unknown;
      readonly size: unknown;
    }> = [];
    const entries: Array<{ idx: number; entry: Metadata }> = [];

    for (const row of listed) {
      if (step && row.size === null) continue;
      if (typeof row.idx !== "number") {
        return yield* new AntigravityDatabaseDecodeError({ path });
      }
      const hit = exactReusable?.get(row.row_id);
      if (
        hit !== undefined &&
        hit.idx === row.idx &&
        hit.updated === row.updated &&
        hit.size === row.size
      ) {
        stats.rowCacheHits += 1;
        nextRows.set(row.row_id, hit);
        entries.push({ idx: hit.idx, entry: hit.entry });
      } else {
        misses.push({
          row_id: row.row_id,
          idx: row.idx,
          updated: row.updated,
          size: row.size,
        });
      }
    }

    const pages = buildBoundedPages(misses, pageRows, pageMaxBytes);
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const page = pages[pageIndex]!;
      if (step) stats.stepPages += 1;
      else stats.generationPages += 1;
      const firstRowId = page[0]!.row_id;
      const lastRowId = page[page.length - 1]!.row_id;
      const contiguous =
        Number.isSafeInteger(firstRowId) &&
        Number.isSafeInteger(lastRowId) &&
        lastRowId - firstRowId === page.length - 1;
      const fetched = yield* sql
        .unsafe<{
          readonly row_id: number;
          readonly idx: unknown;
          readonly data: unknown;
        }>(
          contiguous
            ? `SELECT rowid AS row_id, idx, ${dataCol} AS data
               FROM ${table}
               WHERE rowid BETWEEN ? AND ?
               ORDER BY rowid`
            : `SELECT rowid AS row_id, idx, ${dataCol} AS data
               FROM ${table}
               WHERE rowid IN (${page.map(() => "?").join(", ")})
               ORDER BY rowid`,
          contiguous ? [firstRowId, lastRowId] : page.map((row) => row.row_id),
        )
        .pipe(
          Effect.withTracerEnabled(false),
          Effect.mapError((cause) => new AntigravityDatabaseDecodeError({ path, cause })),
        );
      const byRowId = new Map<number, { readonly idx: unknown; readonly data: unknown }>();
      for (const row of fetched) {
        byRowId.set(row.row_id, row);
      }
      for (const miss of page) {
        const fetchedRow = byRowId.get(miss.row_id);
        if (fetchedRow === undefined) continue;
        if (step && fetchedRow.data === null) continue;
        const idx = fetchedRow.idx;
        if (typeof idx !== "number") {
          return yield* new AntigravityDatabaseDecodeError({ path });
        }
        const bytes = yield* decode(() => blob(fetchedRow.data));
        const contentHash = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        const contentHit = contentReusable?.get(miss.row_id);
        if (
          contentHit !== undefined &&
          contentHit.idx === idx &&
          contentHit.size === miss.size &&
          contentHit.contentHash === contentHash
        ) {
          stats.rowCacheHits += 1;
          nextRows.set(miss.row_id, {
            idx,
            updated: miss.updated,
            size: miss.size,
            contentHash,
            entry: contentHit.entry,
          });
          entries.push({ idx, entry: contentHit.entry });
        } else {
          const parsed = yield* decode(() => metadata(bytes, step));
          if (step) stats.stepRowsDecoded += 1;
          else stats.generationRowsDecoded += 1;
          nextRows.set(miss.row_id, {
            idx,
            updated: miss.updated,
            size: miss.size,
            contentHash,
            entry: parsed,
          });
          entries.push({ idx, entry: parsed });
        }
      }
      if (pageIndex + 1 < pages.length) {
        if (onPage !== undefined) {
          yield* onPage(table, pageIndex);
        }
        yield* Effect.yieldNow;
      }
    }
    tableRows.push([table, { dbVersion, version, rows: nextRows }]);
    return entries.sort((a, b) => a.idx - b.idx);
  });

  const generations = tableDdl.has("gen_metadata")
    ? yield* readMetadata(
        "gen_metadata",
        "data",
        GENERATION_PAGE_ROWS,
        GENERATION_PAGE_MAX_BYTES,
        false,
      )
    : [];
  let trajectoryTimestamp: number | null = null;
  if (tableDdl.has("trajectory_metadata_blob")) {
    for (const row of yield* sql
      .unsafe<{ readonly data: unknown }>("SELECT data FROM trajectory_metadata_blob")
      .pipe(
        Effect.withTracerEnabled(false),
        Effect.mapError((cause) => new AntigravityDatabaseDecodeError({ path, cause })),
      )) {
      trajectoryTimestamp ??= yield* decode(() =>
        pipe(
          blob(row.data),
          (bytes) => fields(bytes, TRAJECTORY_FIELDS),
          (message) => nested(message, 2, TIMESTAMP_FIELDS),
          timestamp,
        ),
      );
    }
  }
  const steps = tableDdl.has("steps")
    ? yield* readMetadata("steps", "metadata", STEP_PAGE_ROWS, STEP_PAGE_MAX_BYTES, true)
    : [];
  const data = yield* decode(() => {
    const models = new Map<number, string | null>();
    for (const { entry } of [...generations, ...steps]) {
      if (entry.modelId > 0 && isConcreteModel(entry.model))
        rememberModel(models, entry.modelId, entry.model);
    }
    return {
      sessionId,
      candidates: usageCandidates(
        sessionId,
        generations,
        steps,
        trajectoryTimestamp,
        fallbackTimestamp,
      ),
      models,
    };
  });
  return { data, tableRows };
});

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (metadata: Metadata) => modelId === 0 || metadata.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : "";
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
        const totals = {
          uncachedInputTokens: numberAt(usage, 2),
          cachedInputTokens: numberAt(usage, 5),
          cacheCreationTokens: numberAt(usage, 4),
          outputTokens,
          reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
        };
        if (
          totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            outputTokens ===
          0
        )
          continue;
        const keys = ([11, 12, 7] as const).flatMap((key) => {
          const id = textAt(usage, key);
          return id ? [`antigravity:${key}:${id}`] : [];
        });
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return records;
}

interface DecodedDatabaseData {
  readonly sessionId: string;
  readonly candidates: UsageCandidate[];
  readonly models: Map<number, string | null>;
}

type DecodedDatabase = DecodedDatabaseData | null;

interface CachedDatabase {
  readonly fingerprint: string;
  readonly statKey: string;
  readonly maxTimestampMs: number | null;
  readonly data: DecodedDatabase;
}

interface ManifestEntry {
  readonly fingerprint: string;
  readonly statKey: string;
  readonly shard: string;
  readonly isNull: boolean;
  readonly maxTimestampMs: number | null;
  readonly models: Map<number, string | null>;
}

export interface AntigravityScanStats {
  readonly probes: number;
  readonly dbStats: number;
  readonly walStats: number;
  readonly realPaths: number;
  readonly decodes: number;
  readonly generationRowsListed: number;
  readonly generationRowsDecoded: number;
  readonly generationPages: number;
  readonly stepRowsListed: number;
  readonly stepRowsDecoded: number;
  readonly stepPages: number;
  readonly rowCacheHits: number;
  readonly shardsLoaded: number;
  readonly shardsWritten: number;
  readonly cacheBytesRead: number;
  readonly cacheBytesWritten: number;
}

export type InFlightOutcome<A, E> =
  | { readonly _tag: "Success"; readonly value: A }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<E> }
  | { readonly _tag: "Interrupted" };

// Untraced: callers already carry operation spans (scan, decodeEntry, ensureCacheLoaded).
const coalesceInFlight = Effect.fnUntraced(function* <A, E, R>(
  inFlight: Map<string, Deferred.Deferred<InFlightOutcome<A, E>>>,
  key: string,
  compute: () => Effect.Effect<A, E, R>,
) {
  while (true) {
    const fresh = yield* Deferred.make<InFlightOutcome<A, E>>();
    const existing = inFlight.get(key);
    if (existing !== undefined) {
      const outcome = yield* Deferred.await(existing);
      if (outcome._tag === "Success") return outcome.value;
      if (outcome._tag === "Failure") return yield* Effect.failCause(outcome.cause);
      continue;
    }
    inFlight.set(key, fresh);
    return yield* compute().pipe(
      Effect.onExit((exit) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (inFlight.get(key) === fresh) inFlight.delete(key);
            if (Exit.isSuccess(exit)) {
              yield* Deferred.succeed(fresh, { _tag: "Success", value: exit.value });
            } else if (Cause.hasInterruptsOnly(exit.cause)) {
              yield* Deferred.succeed(fresh, { _tag: "Interrupted" });
            } else {
              yield* Deferred.succeed(fresh, { _tag: "Failure", cause: exit.cause });
            }
          }),
        ),
      ),
    );
  }
});

export const ANTIGRAVITY_USAGE_DB_CACHE_FILE = "antigravity-usage-db-cache-v1.json";
const ANTIGRAVITY_USAGE_DB_CACHE_VERSION_V1 = 1;
const ANTIGRAVITY_USAGE_DB_CACHE_VERSION = 2;

const shardIdForKey = (canonical: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < canonical.length; index++) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const bucket = (hash >>> 0) % CACHE_SHARD_COUNT;
  return bucket.toString(16).padStart(2, "0");
};

const computeMaxTimestampMs = (data: DecodedDatabase): number | null => {
  if (data === null || data.candidates.length === 0) return null;
  let max = Number.NEGATIVE_INFINITY;
  for (const candidate of data.candidates) {
    if (candidate.record.timestampMs > max) max = candidate.record.timestampMs;
  }
  return Number.isFinite(max) ? max : null;
};

const extractStatKeyFromFingerprint = (fingerprint: string): string => {
  const slash = fingerprint.indexOf("/");
  const dbPart = slash === -1 ? fingerprint : fingerprint.slice(0, slash);
  const parts = dbPart.split(":");
  return parts.length >= 3 ? `${parts[0]}:${parts[1]}:${parts[2]}` : "";
};

export interface AntigravityUsageCacheOptions {
  readonly persistPath?: string;
  readonly onDecode?: (path: string) => void;
  readonly onStats?: (stats: AntigravityScanStats) => void;
  readonly probeLstat?: (path: string) => Effect.Effect<BigIntStat, AntigravityDatabaseDecodeError>;
  readonly onPage?: (table: "gen_metadata" | "steps", pageIndex: number) => Effect.Effect<void>;
}

export interface AntigravityUsageCache {
  readonly entries: Map<string, CachedDatabase>;
  readonly manifestEntries: Map<string, ManifestEntry>;
  readonly statPrelookup: Map<string, Set<string>>;
  readonly loadedShards: Set<string>;
  readonly dirtyShards: Set<string>;
  readonly rowCache: Map<string, CachedTableRows>;
  readonly inFlightDecodes: Map<
    string,
    Deferred.Deferred<InFlightOutcome<DecodedDatabase, AntigravityDatabaseDecodeError>>
  >;
  readonly loadInFlight: Map<string, Deferred.Deferred<InFlightOutcome<void, never>>>;
  readonly shardLoadInFlight: Map<string, Deferred.Deferred<InFlightOutcome<number, never>>>;
  readonly persistPath: string | undefined;
  readonly onDecode: ((path: string) => void) | undefined;
  readonly onStats: ((stats: AntigravityScanStats) => void) | undefined;
  readonly probeLstat:
    | ((path: string) => Effect.Effect<BigIntStat, AntigravityDatabaseDecodeError>)
    | undefined;
  readonly onPage:
    | ((table: "gen_metadata" | "steps", pageIndex: number) => Effect.Effect<void>)
    | undefined;
  loaded: boolean;
  dirty: boolean;
  readonly persistLock: Semaphore.Semaphore;
}

/** Fingerprint canonical DB/WAL paths by ino, size, mtimeNs and ctimeNs, normalizing absent and empty WALs. */
export const makeAntigravityUsageCache = (
  options?: AntigravityUsageCacheOptions,
): AntigravityUsageCache => ({
  entries: new Map(),
  manifestEntries: new Map(),
  statPrelookup: new Map(),
  loadedShards: new Set(),
  dirtyShards: new Set(),
  rowCache: new Map(),
  inFlightDecodes: new Map(),
  loadInFlight: new Map(),
  shardLoadInFlight: new Map(),
  persistPath: options?.persistPath,
  onDecode: options?.onDecode,
  onStats: options?.onStats,
  probeLstat: options?.probeLstat,
  onPage: options?.onPage,
  loaded: options?.persistPath === undefined,
  dirty: false,
  persistLock: Semaphore.makeUnsafe(1),
});

const statBigIntRaw = (file: string) => NodeFSP.stat(file, { bigint: true });
const lstatBigIntRaw = (file: string) => NodeFSP.lstat(file, { bigint: true });
type BigIntStat = Awaited<ReturnType<typeof statBigIntRaw>>;

const formatStatKey = (stat: BigIntStat) => `${stat.ino}:${stat.size}:${stat.mtimeNs}`;

const formatStatPart = (stat: BigIntStat) => `${formatStatKey(stat)}:${stat.ctimeNs}`;

const formatRowVersionPart = (stat: BigIntStat) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

const sameStat = (left: BigIntStat, right: BigIntStat) =>
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;

const sameStatExceptCtime = (left: BigIntStat, right: BigIntStat) =>
  left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;

const indexStatPrelookup = (cache: AntigravityUsageCache, canonical: string, statKey: string) => {
  if (!statKey || statKey.startsWith("0:")) return;
  let keys = cache.statPrelookup.get(statKey);
  if (keys === undefined) {
    keys = new Set<string>();
    cache.statPrelookup.set(statKey, keys);
  }
  keys.add(canonical);
};

const removeStatPrelookup = (cache: AntigravityUsageCache, canonical: string, statKey: string) => {
  if (!statKey) return;
  const keys = cache.statPrelookup.get(statKey);
  if (keys === undefined) return;
  keys.delete(canonical);
  if (keys.size === 0) cache.statPrelookup.delete(statKey);
};

const setCachedEntry = (
  cache: AntigravityUsageCache,
  canonical: string,
  fingerprint: string,
  statKey: string,
  data: DecodedDatabase,
  markDirty: boolean,
) => {
  const previous = cache.entries.get(canonical);
  const previousManifest = cache.manifestEntries.get(canonical);
  const oldStatKey = previous?.statKey ?? previousManifest?.statKey ?? "";
  if (oldStatKey && oldStatKey !== statKey) {
    removeStatPrelookup(cache, canonical, oldStatKey);
  }
  const maxTimestampMs = computeMaxTimestampMs(data);
  const shard = shardIdForKey(canonical);
  cache.entries.set(canonical, { fingerprint, statKey, maxTimestampMs, data });
  cache.manifestEntries.set(canonical, {
    fingerprint,
    statKey,
    shard,
    isNull: data === null,
    maxTimestampMs,
    models: data === null ? new Map() : new Map(data.models),
  });
  indexStatPrelookup(cache, canonical, statKey);
  if (markDirty) {
    cache.dirty = true;
    if (data !== null || (previousManifest !== undefined && !previousManifest.isNull)) {
      cache.dirtyShards.add(shard);
    }
  }
};

const deleteCachedEntry = (cache: AntigravityUsageCache, canonical: string): boolean => {
  const previous = cache.entries.get(canonical);
  const previousManifest = cache.manifestEntries.get(canonical);
  const deletedEntry = cache.entries.delete(canonical);
  const deletedManifest = cache.manifestEntries.delete(canonical);
  const existed = deletedEntry || deletedManifest;
  cache.rowCache.delete(`${canonical}\0gen_metadata`);
  cache.rowCache.delete(`${canonical}\0steps`);
  if (previous?.statKey) removeStatPrelookup(cache, canonical, previous.statKey);
  if (previousManifest?.statKey && previousManifest.statKey !== previous?.statKey) {
    removeStatPrelookup(cache, canonical, previousManifest.statKey);
  }
  if (existed) {
    cache.dirty = true;
    if (
      (previous !== undefined && previous.data !== null) ||
      (previousManifest !== undefined && !previousManifest.isNull)
    ) {
      cache.dirtyShards.add(previousManifest?.shard ?? shardIdForKey(canonical));
    }
  }
  return existed;
};

const isMissingFileError = (cause: unknown): boolean => {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { readonly code?: unknown }).code
      : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
};

const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0");

const isWalJournalDatabase = (filePath: string, dbSize: bigint, wal: WalSnapshot) =>
  wal._tag === "NonEmpty"
    ? Effect.succeed(true)
    : dbSize < 20n
      ? Effect.succeed(false)
      : Effect.tryPromise({
          try: async () => {
            const handle = await NodeFSP.open(filePath, "r");
            try {
              const header = Buffer.alloc(20);
              const { bytesRead } = await handle.read(header, 0, 20, 0);
              return (
                bytesRead === 20 &&
                header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC) &&
                header[18] === 2 &&
                header[19] === 2
              );
            } finally {
              await handle.close();
            }
          },
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));

type WalSnapshot =
  | { readonly _tag: "AbsentOrEmpty" }
  | { readonly _tag: "NonEmpty"; readonly stat: BigIntStat; readonly part: string };

const statBigInt = (file: string) =>
  Effect.tryPromise({
    try: () => statBigIntRaw(file),
    catch: (cause) => new AntigravityDatabaseDecodeError({ path: file, cause }),
  });

const lstatBigInt = (file: string) =>
  Effect.tryPromise({
    try: () => lstatBigIntRaw(file),
    catch: (cause) => new AntigravityDatabaseDecodeError({ path: file, cause }),
  });

const statWal = (walPath: string): Effect.Effect<WalSnapshot, AntigravityDatabaseDecodeError> =>
  Effect.tryPromise({
    try: async (): Promise<WalSnapshot> => {
      try {
        const stat = await statBigIntRaw(walPath);
        return stat.size === 0n
          ? { _tag: "AbsentOrEmpty" }
          : { _tag: "NonEmpty", stat, part: formatStatPart(stat) };
      } catch (cause) {
        if (isMissingFileError(cause)) return { _tag: "AbsentOrEmpty" };
        throw cause;
      }
    },
    catch: (cause) => new AntigravityDatabaseDecodeError({ path: walPath, cause }),
  });

const buildFingerprint = (dbStat: BigIntStat, wal: WalSnapshot) =>
  `${formatStatPart(dbStat)}/${wal._tag === "NonEmpty" ? wal.part : "-"}`;

const hashFile = (filePath: string) =>
  Effect.tryPromise({
    try: async () => {
      const bytes = await NodeFSP.readFile(filePath);
      return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    },
    catch: (cause) => new AntigravityDatabaseDecodeError({ path: filePath, cause }),
  });

type PersistedCandidateTuple = readonly [
  timestampMs: number,
  model: string,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  modelId: number,
  modelQuality: number,
  timestampQuality: number,
  keys: readonly string[],
];

interface PersistedDatabaseData {
  readonly sessionId: string;
  readonly models: ReadonlyArray<readonly [number, string | null]>;
  readonly candidates: ReadonlyArray<PersistedCandidateTuple>;
}

interface PersistedManifestEntry {
  readonly fingerprint: string;
  readonly statKey: string;
  readonly shard: string;
  readonly isNull: boolean;
  readonly maxTimestampMs: number | null;
  readonly models: ReadonlyArray<readonly [number, string | null]>;
}

interface PersistedManifestDocumentV2 {
  readonly version: typeof ANTIGRAVITY_USAGE_DB_CACHE_VERSION;
  readonly shardCount: number;
  readonly entries: Record<string, PersistedManifestEntry>;
}

interface PersistedShardDocumentV2 {
  readonly version: typeof ANTIGRAVITY_USAGE_DB_CACHE_VERSION;
  readonly shard: string;
  readonly entries: Record<
    string,
    {
      readonly fingerprint: string;
      readonly data: PersistedDatabaseData;
    }
  >;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const parseModelPairs = (raw: unknown): Map<number, string | null> | null => {
  if (!Array.isArray(raw)) return null;
  const models = new Map<number, string | null>();
  for (const pair of raw) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [id, name] = pair;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      (name !== null && typeof name !== "string")
    ) {
      return null;
    }
    models.set(id, name);
  }
  return models;
};

const parsePersistedDatabaseData = (raw: unknown): DecodedDatabaseData | null => {
  if (!isRecord(raw) || typeof raw.sessionId !== "string") return null;
  if (!Array.isArray(raw.candidates)) return null;
  const models = parseModelPairs(raw.models);
  if (models === null) return null;
  const candidates: UsageCandidate[] = [];
  for (const tuple of raw.candidates) {
    if (!Array.isArray(tuple) || tuple.length !== 12) return null;
    const [
      timestampMs,
      model,
      uncachedInputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      dedupeKey,
      modelId,
      modelQuality,
      timestampQuality,
      keys,
    ] = tuple;
    if (
      typeof timestampMs !== "number" ||
      !Number.isFinite(timestampMs) ||
      typeof model !== "string" ||
      !isNonNegativeFinite(uncachedInputTokens) ||
      !isNonNegativeFinite(cachedInputTokens) ||
      !isNonNegativeFinite(cacheCreationTokens) ||
      !isNonNegativeFinite(outputTokens) ||
      !isNonNegativeFinite(reasoningTokens) ||
      (dedupeKey !== null && (typeof dedupeKey !== "string" || dedupeKey.length === 0)) ||
      typeof modelId !== "number" ||
      !Number.isSafeInteger(modelId) ||
      modelId < 0 ||
      typeof modelQuality !== "number" ||
      !Number.isSafeInteger(modelQuality) ||
      modelQuality < 0 ||
      modelQuality > 4 ||
      typeof timestampQuality !== "number" ||
      !Number.isSafeInteger(timestampQuality) ||
      timestampQuality < 0 ||
      timestampQuality > 2 ||
      !Array.isArray(keys) ||
      !keys.every((key): key is string => typeof key === "string")
    ) {
      return null;
    }
    candidates.push({
      record: {
        provider: "antigravity",
        sessionId: raw.sessionId,
        timestampMs,
        model,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey,
      },
      modelId,
      modelQuality,
      keys,
      timestampQuality,
    });
  }
  return { sessionId: raw.sessionId, candidates, models };
};

const serializeDatabaseData = (data: DecodedDatabaseData): PersistedDatabaseData => ({
  sessionId: data.sessionId,
  models: [...data.models.entries()],
  candidates: data.candidates.map((candidate) => [
    candidate.record.timestampMs,
    candidate.record.model,
    candidate.record.totals.uncachedInputTokens,
    candidate.record.totals.cachedInputTokens,
    candidate.record.totals.cacheCreationTokens,
    candidate.record.totals.outputTokens,
    candidate.record.totals.reasoningTokens,
    candidate.record.dedupeKey,
    candidate.modelId,
    candidate.modelQuality,
    candidate.timestampQuality,
    candidate.keys,
  ]),
});

const parsePersistedCacheDocument = (
  raw: string,
): {
  readonly v1Entries: Map<string, CachedDatabase>;
  readonly manifestEntries: Map<string, ManifestEntry>;
} => {
  const v1Entries = new Map<string, CachedDatabase>();
  const manifestEntries = new Map<string, ManifestEntry>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { v1Entries, manifestEntries };
  }
  if (!isRecord(parsed) || !isRecord(parsed.entries)) {
    return { v1Entries, manifestEntries };
  }
  if (parsed.version === ANTIGRAVITY_USAGE_DB_CACHE_VERSION_V1) {
    for (const [canonical, entry] of Object.entries(parsed.entries)) {
      if (
        !isRecord(entry) ||
        typeof entry.fingerprint !== "string" ||
        entry.fingerprint.length === 0
      ) {
        continue;
      }
      const statKey = extractStatKeyFromFingerprint(entry.fingerprint);
      if (entry.data === null) {
        v1Entries.set(canonical, {
          fingerprint: entry.fingerprint,
          statKey,
          maxTimestampMs: null,
          data: null,
        });
        continue;
      }
      const decoded = parsePersistedDatabaseData(entry.data);
      if (decoded !== null) {
        v1Entries.set(canonical, {
          fingerprint: entry.fingerprint,
          statKey,
          maxTimestampMs: computeMaxTimestampMs(decoded),
          data: decoded,
        });
      }
    }
    return { v1Entries, manifestEntries };
  }
  if (
    parsed.version !== ANTIGRAVITY_USAGE_DB_CACHE_VERSION ||
    parsed.shardCount !== CACHE_SHARD_COUNT
  ) {
    return { v1Entries, manifestEntries };
  }
  for (const [canonical, entry] of Object.entries(parsed.entries)) {
    if (
      !isRecord(entry) ||
      typeof entry.fingerprint !== "string" ||
      entry.fingerprint.length === 0 ||
      typeof entry.statKey !== "string" ||
      typeof entry.shard !== "string" ||
      entry.shard.length === 0 ||
      typeof entry.isNull !== "boolean" ||
      (entry.maxTimestampMs !== null &&
        (typeof entry.maxTimestampMs !== "number" || !Number.isFinite(entry.maxTimestampMs)))
    ) {
      continue;
    }
    const models = parseModelPairs(entry.models);
    if (models === null) continue;
    manifestEntries.set(canonical, {
      fingerprint: entry.fingerprint,
      statKey: entry.statKey,
      shard: entry.shard,
      isNull: entry.isNull,
      maxTimestampMs: entry.maxTimestampMs,
      models,
    });
  }
  return { v1Entries, manifestEntries };
};

const parsePersistedShard = (raw: string, expectedShard: string): Map<string, CachedDatabase> => {
  const result = new Map<string, CachedDatabase>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return result;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== ANTIGRAVITY_USAGE_DB_CACHE_VERSION ||
    parsed.shard !== expectedShard ||
    !isRecord(parsed.entries)
  ) {
    return result;
  }
  for (const [canonical, entry] of Object.entries(parsed.entries)) {
    if (
      !isRecord(entry) ||
      typeof entry.fingerprint !== "string" ||
      entry.fingerprint.length === 0
    ) {
      continue;
    }
    const decoded = parsePersistedDatabaseData(entry.data);
    if (decoded !== null) {
      result.set(canonical, {
        fingerprint: entry.fingerprint,
        statKey: extractStatKeyFromFingerprint(entry.fingerprint),
        maxTimestampMs: computeMaxTimestampMs(decoded),
        data: decoded,
      });
    }
  }
  return result;
};

const serializePersistedManifest = (entries: ReadonlyMap<string, ManifestEntry>): string => {
  const serializedEntries: PersistedManifestDocumentV2["entries"] = Object.create(null);
  for (const [canonical, entry] of entries) {
    serializedEntries[canonical] = {
      fingerprint: entry.fingerprint,
      statKey: entry.statKey,
      shard: entry.shard,
      isNull: entry.isNull,
      maxTimestampMs: entry.maxTimestampMs,
      models: [...entry.models.entries()],
    };
  }
  const document: PersistedManifestDocumentV2 = {
    version: ANTIGRAVITY_USAGE_DB_CACHE_VERSION,
    shardCount: CACHE_SHARD_COUNT,
    entries: serializedEntries,
  };
  return JSON.stringify(document);
};

const serializePersistedShardEntries = (
  shard: string,
  shardEntries: ReadonlyArray<readonly [canonical: string, cached: CachedDatabase]>,
): { readonly count: number; readonly payload: string } => {
  const serializedEntries: PersistedShardDocumentV2["entries"] = Object.create(null);
  let count = 0;
  for (const [canonical, cached] of shardEntries) {
    if (cached.data === null) continue;
    serializedEntries[canonical] = {
      fingerprint: cached.fingerprint,
      data: serializeDatabaseData(cached.data),
    };
    count += 1;
  }
  const document: PersistedShardDocumentV2 = {
    version: ANTIGRAVITY_USAGE_DB_CACHE_VERSION,
    shard,
    entries: serializedEntries,
  };
  return { count, payload: JSON.stringify(document) };
};

const shardFilePath = (pathService: Path.Path, persistPath: string, shard: string) =>
  pathService.join(`${persistPath}.shards`, `shard-${shard}.json`);

let atomicWriteSequence = 0;

// Write a unique sibling temp file in the target directory instead of mkdtemp+rmdir per file.
const atomicWriteFileInDir = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
  payload: string,
) {
  atomicWriteSequence += 1;
  const tmpFile = `${targetPath}.${process.pid}.${atomicWriteSequence}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  yield* fileSystem.writeFileString(tmpFile, payload, { flag: "wx", mode: 0o600 }).pipe(
    Effect.andThen(fileSystem.rename(tmpFile, targetPath)),
    Effect.tap(() =>
      Effect.sync(() => {
        renamed = true;
      }),
    ),
    Effect.onExit(() => (renamed ? Effect.void : fileSystem.remove(tmpFile).pipe(Effect.ignore))),
  );
});

const findShardsNeedingHydration = (cache: AntigravityUsageCache): string[] => {
  if (cache.dirtyShards.size === 0) return [];
  const shards = new Set<string>();
  for (const [canonical, manifest] of cache.manifestEntries) {
    if (
      !manifest.isNull &&
      cache.dirtyShards.has(manifest.shard) &&
      !cache.loadedShards.has(manifest.shard) &&
      !cache.entries.has(canonical)
    ) {
      shards.add(manifest.shard);
    }
  }
  return [...shards];
};

const ensureCacheLoaded = Effect.fn("antigravityUsageReader.ensureCacheLoaded")(function* (
  cache: AntigravityUsageCache,
  ioCounters?: { cacheBytesRead: number },
) {
  const persistPath = cache.persistPath;
  if (cache.loaded || persistPath === undefined) return;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* coalesceInFlight(cache.loadInFlight, "load", () =>
    Effect.gen(function* () {
      if (cache.loaded) return;
      const raw = yield* fileSystem
        .readFileString(persistPath)
        .pipe(Effect.orElseSucceed((): string | null => null));
      if (raw !== null) {
        if (ioCounters !== undefined) ioCounters.cacheBytesRead += Buffer.byteLength(raw, "utf8");
        const { v1Entries, manifestEntries } = parsePersistedCacheDocument(raw);
        for (const [canonical, entry] of v1Entries) {
          if (!cache.entries.has(canonical)) {
            setCachedEntry(cache, canonical, entry.fingerprint, entry.statKey, entry.data, true);
          } else if (entry.data !== null) {
            cache.dirty = true;
            cache.dirtyShards.add(shardIdForKey(canonical));
          }
        }
        for (const [canonical, entry] of manifestEntries) {
          if (!cache.manifestEntries.has(canonical)) {
            cache.manifestEntries.set(canonical, entry);
            indexStatPrelookup(cache, canonical, entry.statKey);
          }
          if (entry.isNull && !cache.entries.has(canonical)) {
            cache.entries.set(canonical, {
              fingerprint: entry.fingerprint,
              statKey: entry.statKey,
              maxTimestampMs: null,
              data: null,
            });
          }
        }
      }
      cache.loaded = true;
    }),
  );
});

const ensureShardLoaded = Effect.fn("antigravityUsageReader.ensureShardLoaded")(function* (
  cache: AntigravityUsageCache,
  shard: string,
  fileSystem: FileSystem.FileSystem,
  pathService: Path.Path,
  ioCounters?: { shardsLoaded: number; cacheBytesRead: number },
) {
  const persistPath = cache.persistPath;
  if (persistPath === undefined || cache.loadedShards.has(shard)) return;
  const bytesRead = yield* coalesceInFlight(cache.shardLoadInFlight, shard, () =>
    Effect.gen(function* () {
      if (cache.loadedShards.has(shard)) return 0;
      const file = shardFilePath(pathService, persistPath, shard);
      const raw = yield* fileSystem
        .readFileString(file)
        .pipe(Effect.orElseSucceed((): string | null => null));
      let bytes = 0;
      if (raw !== null) {
        bytes = Buffer.byteLength(raw, "utf8");
        const parsed = parsePersistedShard(raw, shard);
        for (const [canonical, entry] of parsed) {
          const manifest = cache.manifestEntries.get(canonical);
          if (
            manifest !== undefined &&
            manifest.fingerprint === entry.fingerprint &&
            !cache.entries.has(canonical)
          ) {
            cache.entries.set(canonical, entry);
          }
        }
      }
      cache.loadedShards.add(shard);
      return bytes;
    }),
  );
  if (ioCounters !== undefined && bytesRead > 0) {
    ioCounters.shardsLoaded += 1;
    ioCounters.cacheBytesRead += bytesRead;
  }
});

const persistCacheIfDirty = Effect.fn("antigravityUsageReader.persistCache")(function* (
  cache: AntigravityUsageCache,
  ioCounters?: { shardsWritten: number; cacheBytesWritten: number },
) {
  const persistPath = cache.persistPath;
  if (persistPath === undefined) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  yield* cache.persistLock.withPermit(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        while (true) {
          if (!cache.dirty && cache.dirtyShards.size === 0) return;
          // Hydrate dirty shards with unloaded disk siblings before clearing dirty state;
          // re-check after hydration in case concurrent scans dirtied additional unloaded shards.
          const shardsNeedingHydration = findShardsNeedingHydration(cache);
          if (shardsNeedingHydration.length > 0) {
            yield* restore(
              Effect.forEach(
                shardsNeedingHydration,
                (shard) => ensureShardLoaded(cache, shard, fileSystem, pathService),
                {
                  concurrency: SHARD_LOAD_CONCURRENCY,
                  discard: true,
                },
              ),
            );
            continue;
          }

          // Snapshot shards and manifest together without yielding so concurrent mutations
          // cannot leak unwritten entries into the published manifest.
          const shardsToWrite = [...cache.dirtyShards];
          for (const shard of shardsToWrite) {
            cache.loadedShards.add(shard);
          }
          const entriesByShard = new Map<string, Array<readonly [string, CachedDatabase]>>();
          for (const shard of shardsToWrite) {
            entriesByShard.set(shard, []);
          }
          if (shardsToWrite.length > 0) {
            for (const [canonical, cached] of cache.entries) {
              if (cached.data === null) continue;
              const bucket = entriesByShard.get(shardIdForKey(canonical));
              if (bucket !== undefined) bucket.push([canonical, cached]);
            }
          }
          let hasNonEmptyShard = false;
          const shardPlans = shardsToWrite.map((shard) => {
            const target = shardFilePath(pathService, persistPath, shard);
            const { count, payload } = serializePersistedShardEntries(
              shard,
              entriesByShard.get(shard) ?? [],
            );
            if (count > 0) hasNonEmptyShard = true;
            return { target, count, payload };
          });
          const manifestPayload = serializePersistedManifest(cache.manifestEntries);
          cache.dirty = false;
          cache.dirtyShards.clear();

          yield* restore(
            Effect.gen(function* () {
              const dirToCreate = hasNonEmptyShard
                ? `${persistPath}.shards`
                : pathService.dirname(persistPath);
              yield* fileSystem.makeDirectory(dirToCreate, { recursive: true });
              if (shardPlans.length > 0) {
                yield* Effect.forEach(
                  shardPlans,
                  (plan) =>
                    plan.count === 0
                      ? fileSystem.remove(plan.target).pipe(Effect.ignore)
                      : atomicWriteFileInDir(fileSystem, plan.target, plan.payload).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              if (ioCounters !== undefined) {
                                ioCounters.shardsWritten += 1;
                                ioCounters.cacheBytesWritten += Buffer.byteLength(
                                  plan.payload,
                                  "utf8",
                                );
                              }
                            }),
                          ),
                        ),
                  { concurrency: SHARD_WRITE_CONCURRENCY, discard: true },
                );
              }
              yield* atomicWriteFileInDir(fileSystem, persistPath, manifestPayload);
              if (ioCounters !== undefined) {
                ioCounters.cacheBytesWritten += Buffer.byteLength(manifestPayload, "utf8");
              }
            }),
          ).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? Effect.sync(() => {
                    cache.dirty = true;
                    for (const shard of shardsToWrite) cache.dirtyShards.add(shard);
                  })
                : Effect.void,
            ),
            Effect.ignore,
          );
          return;
        }
      }),
    ),
  );
});

export interface AntigravityUsageDirectory {
  readonly directory: string;
  readonly modelScope?: string;
}

export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly (string | AntigravityUsageDirectory)[],
  sinceMs: number,
  cache?: AntigravityUsageCache,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const stats = {
    probes: 0,
    dbStats: 0,
    walStats: 0,
    realPaths: 0,
    decodes: 0,
    generationRowsListed: 0,
    generationRowsDecoded: 0,
    generationPages: 0,
    stepRowsListed: 0,
    stepRowsDecoded: 0,
    stepPages: 0,
    rowCacheHits: 0,
    shardsLoaded: 0,
    shardsWritten: 0,
    cacheBytesRead: 0,
    cacheBytesWritten: 0,
  };
  if (cache !== undefined) {
    yield* ensureCacheLoaded(cache, stats);
  }
  const roots: ReadonlyArray<{ readonly directory: string; readonly modelScope: string }> = (
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories
  ).map((entry) =>
    typeof entry === "string"
      ? { directory: entry, modelScope: "" }
      : { directory: entry.directory, modelScope: entry.modelScope ?? "" },
  );
  const files: Array<{ root: string; path: string; records: UsageRecord[] }> = [];
  const errors: string[] = [];
  const modelsByScope = new Map<string, Map<number, string | null>>();
  const scopeModels = (modelScope: string) => {
    let models = modelsByScope.get(modelScope);
    if (models === undefined) {
      models = new Map<number, string | null>();
      modelsByScope.set(modelScope, models);
    }
    return models;
  };
  const pending: Array<{
    data: DecodedDatabaseData;
    maxTimestampMs: number | null;
    fileIndex: number;
    modelScope: string;
  }> = [];
  const identities = new Map<string, number>();
  const groups: Array<
    UsageCandidate & { parent: number; size: number; owner: number; fileIndex: number }
  > = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };
  const append = (candidate: UsageCandidate, fileIndex: number) => {
    const index = groups.length;
    groups.push({ ...candidate, parent: index, size: 1, owner: index, fileIndex });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  };
  const visited = new Set<string>();
  const walkedRoots = new Set<string>();
  const failedDirectories = new Set<string>();
  const canonicalizeDir = (directory: string) =>
    fileSystem.realPath(directory).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          stats.realPaths += 1;
        }),
      ),
      Effect.map((canonical) => ({ canonical, exact: true as const })),
      Effect.orElseSucceed(() => ({
        canonical: pathService.resolve(directory),
        exact: false as const,
      })),
    );
  const normalizePathForCompare = (value: string) =>
    pathService.sep === "\\" ? value.toLowerCase() : value;
  const isWithinDirectory = (directory: string, target: string) => {
    const rel = pathService.relative(
      normalizePathForCompare(directory),
      normalizePathForCompare(target),
    );
    return (
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${pathService.sep}`) && !pathService.isAbsolute(rel))
    );
  };
  type DatabaseProbedEntry = {
    readonly kind: "database";
    readonly path: string;
    readonly canonical: string;
    readonly dbStat: BigIntStat;
    readonly wal: WalSnapshot;
    readonly statKey: string;
    readonly mtimeMs: number;
    readonly fingerprint: string;
  };
  type ProbedEntry =
    | { readonly kind: "skip" }
    | {
        readonly kind: "directory";
        readonly path: string;
        readonly canonical: string;
        readonly canonicalExact: boolean;
      }
    | { readonly kind: "error"; readonly path: string }
    | DatabaseProbedEntry;

  const decodeEntry = Effect.fn("antigravityUsageReader.decodeEntry")(function* (
    entry: DatabaseProbedEntry,
  ) {
    const walPath = `${entry.path}-wal`;
    const preWalHash =
      entry.wal._tag === "NonEmpty"
        ? yield* hashFile(walPath).pipe(Effect.option)
        : Option.none<string>();
    const totalDbBytes =
      entry.dbStat.size + (entry.wal._tag === "NonEmpty" ? entry.wal.stat.size : 0n);
    const useReaderWorker =
      totalDbBytes >= BigInt(READER_WORKER_MIN_BYTES) &&
      (yield* isWalJournalDatabase(entry.path, entry.dbStat.size, entry.wal));
    const dbVersion = formatRowVersionPart(entry.dbStat);
    const walVersion =
      entry.wal._tag === "NonEmpty"
        ? preWalHash._tag === "Some"
          ? `sha256:${preWalHash.value}`
          : formatRowVersionPart(entry.wal.stat)
        : "-";
    stats.decodes += 1;
    if (cache?.onDecode !== undefined) {
      yield* Effect.sync(() => cache.onDecode?.(entry.path));
    }
    const readResult = yield* readDatabase(
      entry.path,
      entry.canonical,
      pathService.basename(entry.path, ".db"),
      entry.mtimeMs,
      dbVersion,
      walVersion,
      cache?.rowCache,
      stats,
      cache?.onPage,
    ).pipe(
      // Keep every paged SQLite read (small, non-WAL, and reader-worker WAL) inside one read transaction.
      (read) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(read).pipe(Effect.withTracerEnabled(false)),
        ).pipe(NodeSqliteClient.readOnly),
      Effect.provide(
        NodeSqliteClient.layer({
          filename: entry.path,
          readonly: true,
          readerWorker: useReaderWorker,
        }),
      ),
      sqliteDecodeLock.withPermit,
      Effect.mapError((cause) =>
        isAntigravityDatabaseDecodeError(cause)
          ? cause
          : new AntigravityDatabaseDecodeError({ path: entry.path, cause }),
      ),
    );
    const decoded = readResult.data;
    if (cache !== undefined) {
      // Recheck after SQLite closes: Windows read-only SELECT can bump WAL ctime without modifying bytes.
      const [postDb, postWal] = yield* Effect.all(
        [statBigInt(entry.path).pipe(Effect.option), statWal(walPath).pipe(Effect.option)],
        { concurrency: 2 },
      );
      let stableFingerprint: string | null = null;
      let stableWalVersion = walVersion;
      if (
        postDb._tag === "Some" &&
        postWal._tag === "Some" &&
        sameStat(entry.dbStat, postDb.value)
      ) {
        if (entry.wal._tag === "AbsentOrEmpty") {
          if (postWal.value._tag === "AbsentOrEmpty") {
            stableFingerprint = buildFingerprint(postDb.value, postWal.value);
            stableWalVersion = "-";
          }
        } else if (postWal.value._tag === "NonEmpty") {
          if (sameStat(entry.wal.stat, postWal.value.stat)) {
            stableFingerprint = buildFingerprint(postDb.value, postWal.value);
            stableWalVersion =
              preWalHash._tag === "Some"
                ? `sha256:${preWalHash.value}`
                : formatRowVersionPart(postWal.value.stat);
          } else if (
            sameStatExceptCtime(entry.wal.stat, postWal.value.stat) &&
            preWalHash._tag === "Some"
          ) {
            const postWalHash = yield* hashFile(walPath).pipe(Effect.option);
            if (postWalHash._tag === "Some" && postWalHash.value === preWalHash.value) {
              stableFingerprint = buildFingerprint(postDb.value, postWal.value);
              stableWalVersion = `sha256:${preWalHash.value}`;
            }
          }
        }
      }
      if (stableFingerprint !== null) {
        setCachedEntry(cache, entry.canonical, stableFingerprint, entry.statKey, decoded, true);
        for (const [table, cachedRows] of readResult.tableRows) {
          cache.rowCache.set(`${entry.canonical}\0${table}`, {
            dbVersion: cachedRows.dbVersion,
            version: `${dbVersion}/${stableWalVersion}`,
            rows: cachedRows.rows,
          });
        }
      } else {
        deleteCachedEntry(cache, entry.canonical);
      }
    }
    return decoded;
  });

  const processDatabaseEntries = Effect.fnUntraced(function* (
    entries: ReadonlyArray<DatabaseProbedEntry>,
    root: string,
    modelScope: string,
  ) {
    if (entries.length === 0) return;
    const unique: DatabaseProbedEntry[] = [];
    for (const entry of entries) {
      if (visited.has(entry.canonical)) continue;
      visited.add(entry.canonical);
      unique.push(entry);
    }
    if (unique.length === 0) return;

    if (cache !== undefined) {
      const shardsToLoad = new Set<string>();
      for (const entry of unique) {
        const mem = cache.entries.get(entry.canonical);
        if (
          mem !== undefined &&
          mem.statKey === entry.statKey &&
          mem.fingerprint === entry.fingerprint
        ) {
          continue;
        }
        const manifest = cache.manifestEntries.get(entry.canonical);
        if (
          manifest !== undefined &&
          manifest.statKey === entry.statKey &&
          manifest.fingerprint === entry.fingerprint &&
          !manifest.isNull &&
          !cache.loadedShards.has(manifest.shard)
        ) {
          shardsToLoad.add(manifest.shard);
        }
      }
      if (shardsToLoad.size > 0) {
        yield* Effect.forEach(
          [...shardsToLoad],
          (shard) => ensureShardLoaded(cache, shard, fileSystem, pathService, stats),
          { concurrency: SHARD_LOAD_CONCURRENCY, discard: true },
        );
      }
    }

    const resolved = new Map<string, { readonly ok: boolean; readonly data: DecodedDatabase }>();
    const misses: DatabaseProbedEntry[] = [];
    for (const entry of unique) {
      const cached = cache?.entries.get(entry.canonical);
      if (
        cached !== undefined &&
        cached.statKey === entry.statKey &&
        cached.fingerprint === entry.fingerprint
      ) {
        resolved.set(entry.canonical, { ok: true, data: cached.data });
      } else {
        misses.push(entry);
      }
    }

    if (misses.length > 0) {
      const decodedMisses = yield* Effect.forEach(
        misses,
        (entry) =>
          (cache !== undefined
            ? coalesceInFlight(
                cache.inFlightDecodes,
                `${entry.canonical}\0${entry.fingerprint}`,
                () => decodeEntry(entry),
              )
            : decodeEntry(entry)
          ).pipe(
            Effect.map((data) => ({ canonical: entry.canonical, ok: true as const, data })),
            Effect.catch(() => {
              if (cache !== undefined) {
                deleteCachedEntry(cache, entry.canonical);
              }
              return Effect.succeed({
                canonical: entry.canonical,
                ok: false as const,
                data: null as DecodedDatabase,
              });
            }),
          ),
        // Pipeline async WAL hashing/post-stats across misses; sqliteDecodeLock still bounds active SQLite reads.
        { concurrency: METADATA_CONCURRENCY },
      );
      for (const outcome of decodedMisses) {
        resolved.set(outcome.canonical, outcome);
      }
    }

    for (const entry of unique) {
      const outcome = resolved.get(entry.canonical);
      if (outcome === undefined || !outcome.ok) {
        errors.push(entry.path);
        continue;
      }
      if (outcome.data === null) continue;
      const models = scopeModels(modelScope);
      for (const [id, model] of outcome.data.models) {
        rememberModel(models, id, model);
      }
      const fileIndex = files.length;
      files.push({ root, path: entry.path, records: [] });
      pending.push({
        data: outcome.data,
        maxTimestampMs:
          cache?.entries.get(entry.canonical)?.maxTimestampMs ??
          computeMaxTimestampMs(outcome.data),
        fileIndex,
        modelScope,
      });
    }
  });

  const walk = Effect.fn("antigravityUsageReader.walk")(function* (
    directory: string,
    canonicalDirectory: string,
    dirCanonicalExact: boolean,
    root: string,
    modelScope: string,
    nestedRoots: ReadonlySet<string>,
  ): Effect.fn.Return<void> {
    const names = yield* fileSystem.readDirectory(directory).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (cause.reason._tag === "NotFound") return Effect.succeed(null);
          errors.push(directory);
          return canonicalizeDir(directory).pipe(
            Effect.tap(({ canonical }) => Effect.sync(() => failedDirectories.add(canonical))),
            Effect.as(null),
          );
        },
      }),
    );
    if (names === null) return;
    names.sort((a, b) => a.localeCompare(b));
    if (names.length === 0) return;

    const nameLookup = new Set(names.map(normalizePathForCompare));
    const hasWalEntry = (dbName: string) =>
      nameLookup.has(normalizePathForCompare(`${dbName}-wal`));

    // Read dirent types in one syscall to skip non-.db files and symlinks without per-entry lstat.
    const direntByName =
      cache?.probeLstat === undefined
        ? yield* Effect.tryPromise({
            try: async () => {
              const dirents = await NodeFSP.readdir(directory, { withFileTypes: true });
              const map = new Map<string, (typeof dirents)[number]>();
              for (const dirent of dirents) map.set(dirent.name, dirent);
              return map;
            },
            catch: () => new Map<string, never>(),
          }).pipe(Effect.orElseSucceed(() => new Map<string, never>()))
        : undefined;

    const lstatEntry = (target: string) =>
      cache?.probeLstat !== undefined ? cache.probeLstat(target) : lstatBigInt(target);

    // Untraced: probes thousands of directory entries; walk spans the directory.
    const probeEntry = Effect.fnUntraced(function* (name: string): Effect.fn.Return<ProbedEntry> {
      const path = pathService.join(directory, name);
      const dirent = direntByName?.get(name);
      if (dirent !== undefined) {
        if (dirent.isSymbolicLink()) return { kind: "skip" };
        if (dirent.isDirectory()) {
          return {
            kind: "directory",
            path,
            canonical: pathService.join(canonicalDirectory, name),
            canonicalExact: dirCanonicalExact,
          };
        }
        if (dirent.isFile() && !name.endsWith(".db")) {
          return { kind: "skip" };
        }
      }
      stats.probes += 1;
      stats.dbStats += 1;
      const statResult = yield* lstatEntry(path).pipe(Effect.option);
      if (Option.isNone(statResult)) {
        return name.endsWith(".db") ? { kind: "error", path } : { kind: "skip" };
      }
      const dbStat = statResult.value;
      if (dbStat.isSymbolicLink()) return { kind: "skip" };
      if (dbStat.isDirectory()) {
        return {
          kind: "directory",
          path,
          canonical: pathService.join(canonicalDirectory, name),
          canonicalExact: dirCanonicalExact,
        };
      }
      if (!dbStat.isFile() || !name.endsWith(".db")) {
        return { kind: "skip" };
      }
      const statKey = formatStatKey(dbStat);
      let canonical: string;
      if (dirCanonicalExact) {
        canonical = pathService.join(canonicalDirectory, name);
      } else {
        const preCandidates = cache?.statPrelookup.get(statKey);
        const expectedNorm = normalizePathForCompare(pathService.join(canonicalDirectory, name));
        let preMatched: string | undefined;
        if (preCandidates !== undefined) {
          for (const candidate of preCandidates) {
            if (normalizePathForCompare(candidate) === expectedNorm) {
              preMatched = candidate;
              break;
            }
          }
        }
        if (preMatched !== undefined) {
          canonical = preMatched;
        } else {
          const resolvedReal = yield* fileSystem.realPath(path).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                stats.realPaths += 1;
              }),
            ),
            Effect.option,
          );
          if (Option.isNone(resolvedReal)) return { kind: "error", path };
          canonical = resolvedReal.value;
        }
      }
      if (visited.has(canonical)) return { kind: "skip" };
      let wal: WalSnapshot = { _tag: "AbsentOrEmpty" };
      if (hasWalEntry(name)) {
        stats.walStats += 1;
        const walResult = yield* statWal(`${path}-wal`).pipe(Effect.option);
        if (Option.isNone(walResult)) return { kind: "error", path };
        wal = walResult.value;
      }
      return {
        kind: "database",
        path,
        canonical,
        dbStat,
        wal,
        statKey,
        mtimeMs: Number(dbStat.mtimeMs),
        fingerprint: buildFingerprint(dbStat, wal),
      };
    });

    for (let offset = 0; offset < names.length; offset += METADATA_BATCH_SIZE) {
      const batch = names.slice(offset, offset + METADATA_BATCH_SIZE);
      const probed = yield* Effect.forEach(batch, probeEntry, {
        concurrency: METADATA_CONCURRENCY,
      });
      let pendingDbs: DatabaseProbedEntry[] = [];
      for (const entry of probed) {
        if (entry.kind === "skip") continue;
        if (entry.kind === "database") {
          pendingDbs.push(entry);
          continue;
        }
        if (pendingDbs.length > 0) {
          yield* processDatabaseEntries(pendingDbs, root, modelScope);
          pendingDbs = [];
        }
        if (entry.kind === "directory") {
          const subdirCanonical = entry.canonicalExact
            ? { canonical: entry.canonical, exact: true as const }
            : yield* canonicalizeDir(entry.path);
          if (
            nestedRoots.size > 0 &&
            nestedRoots.has(normalizePathForCompare(subdirCanonical.canonical))
          ) {
            continue;
          }
          yield* walk(
            entry.path,
            subdirCanonical.canonical,
            subdirCanonical.exact,
            root,
            modelScope,
            nestedRoots,
          );
          continue;
        }
        errors.push(entry.path);
      }
      if (pendingDbs.length > 0) {
        yield* processDatabaseEntries(pendingDbs, root, modelScope);
      }
    }
  });
  const resolvedRoots: Array<{
    readonly directory: string;
    readonly canonical: string;
    readonly canonicalExact: boolean;
    readonly normalizedCanonical: string;
    readonly modelScope: string;
  }> = [];
  for (const { directory, modelScope } of roots) {
    const { canonical, exact } = yield* canonicalizeDir(directory);
    resolvedRoots.push({
      directory,
      canonical,
      canonicalExact: exact,
      normalizedCanonical: normalizePathForCompare(canonical),
      modelScope,
    });
  }
  for (const current of resolvedRoots) {
    walkedRoots.add(current.canonical);
    const nestedRoots = new Set<string>();
    for (const other of resolvedRoots) {
      if (
        other.normalizedCanonical !== current.normalizedCanonical &&
        isWithinDirectory(current.canonical, other.canonical)
      ) {
        nestedRoots.add(other.normalizedCanonical);
      }
    }
    yield* walk(
      current.directory,
      current.canonical,
      current.canonicalExact,
      current.directory,
      current.modelScope,
      nestedRoots,
    );
  }
  if (cache !== undefined) {
    const knownKeys = new Set<string>([...cache.manifestEntries.keys(), ...cache.entries.keys()]);
    for (const key of knownKeys) {
      if (visited.has(key)) continue;
      let belongsToWalkedRoot = false;
      for (const walkedRoot of walkedRoots) {
        if (isWithinDirectory(walkedRoot, key)) {
          belongsToWalkedRoot = true;
          break;
        }
      }
      if (!belongsToWalkedRoot) continue;
      let insideFailedDirectory = false;
      for (const failedDir of failedDirectories) {
        if (isWithinDirectory(failedDir, key)) {
          insideFailedDirectory = true;
          break;
        }
      }
      if (!insideFailedDirectory) {
        deleteCachedEntry(cache, key);
      }
    }
    yield* persistCacheIfDirty(cache, stats);
  }

  // Bound union-find work when sinceMs is finite while preserving cross-DB dedup bridges.
  let activePendingIndices: Set<number> | null = null;
  if (Number.isFinite(sinceMs) || sinceMs > Number.NEGATIVE_INFINITY) {
    activePendingIndices = new Set<number>();
    const activeKeys = new Set<string>();
    for (let index = 0; index < pending.length; index++) {
      const item = pending[index]!;
      if (item.maxTimestampMs !== null && item.maxTimestampMs >= sinceMs) {
        activePendingIndices.add(index);
        for (const candidate of item.data.candidates) {
          for (const key of candidate.keys) activeKeys.add(key);
        }
      }
    }
    if (activeKeys.size > 0 && activePendingIndices.size < pending.length) {
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (let index = 0; index < pending.length; index++) {
          if (activePendingIndices.has(index)) continue;
          const item = pending[index]!;
          let intersects = false;
          for (const candidate of item.data.candidates) {
            for (const key of candidate.keys) {
              if (activeKeys.has(key)) {
                intersects = true;
                break;
              }
            }
            if (intersects) break;
          }
          if (intersects) {
            activePendingIndices.add(index);
            expanded = true;
            for (const candidate of item.data.candidates) {
              for (const key of candidate.keys) activeKeys.add(key);
            }
          }
        }
      }
    }
  }

  for (let pendingIndex = 0; pendingIndex < pending.length; pendingIndex++) {
    if (activePendingIndices !== null && !activePendingIndices.has(pendingIndex)) continue;
    const { data, fileIndex, modelScope } = pending[pendingIndex]!;
    const models = modelsByScope.get(modelScope);
    for (const [index, candidate] of data.candidates.entries()) {
      if (candidate.keys.length === 0 && candidate.record.timestampMs < sinceMs) continue;
      const learned = models?.get(candidate.modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      append(
        {
          ...candidate,
          record: { ...candidate.record, model },
          modelQuality:
            candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        },
        fileIndex,
      );
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }
  for (const [index, group] of groups.entries()) {
    if (group.parent === index && group.record.timestampMs >= sinceMs) {
      files[group.fileIndex]!.records.push(withRateModel(group.record));
    }
  }
  yield* Effect.annotateCurrentSpan({
    "usage.probes": stats.probes,
    "usage.decodes": stats.decodes,
    "usage.database_rows": stats.generationRowsListed + stats.stepRowsListed,
    "usage.database_pages": stats.generationPages + stats.stepPages,
    "usage.row_cache_hits": stats.rowCacheHits,
  });
  if (cache?.onStats !== undefined) {
    yield* Effect.sync(() => cache.onStats?.(stats));
  }
  return { files, errors };
});
