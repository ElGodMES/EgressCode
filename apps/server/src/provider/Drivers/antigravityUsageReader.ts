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
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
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

/** Generation rows can hold megabytes of context; read one at a time to bound blocking statement.all(). */
const GENERATION_PAGE_ROWS = 1;
const STEP_PAGE_ROWS = 64;
const METADATA_CONCURRENCY = 4;
const METADATA_BATCH_SIZE = 64;

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  yield* sql.unsafe("PRAGMA busy_timeout = 100");
  return yield* Effect.gen(function* () {
    const tables = new Set(
      (yield* sql.unsafe<{ readonly name: unknown }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )).map((row) => row.name),
    );
    // Not a conversation store, e.g. agy's conversation_summaries.db index.
    if (!tables.has("gen_metadata") && !tables.has("steps")) return null;
    // Seek by rowid regardless of indexes; idx normally aliases rowid, but sort for layouts where it does not.
    const readMetadata = Effect.fnUntraced(function* (
      query: string,
      pageRows: number,
      step: boolean,
    ) {
      const entries: Array<{ idx: number; entry: Metadata }> = [];
      let after = -Infinity;
      while (true) {
        const rows = yield* sql
          .unsafe<{
            readonly row_id: number;
            readonly idx: unknown;
            readonly data: unknown;
          }>(query, [after, pageRows])
          .pipe(Effect.withTracerEnabled(false));
        for (const row of rows) {
          // Filter outside SQL to bound scans to one page, including rows without metadata.
          if (step && row.data === null) continue;
          const idx = row.idx;
          if (typeof idx !== "number") {
            return yield* new AntigravityDatabaseDecodeError({ path });
          }
          entries.push({ idx, entry: yield* decode(() => metadata(blob(row.data), step)) });
        }
        if (rows.length < pageRows) break;
        after = rows[rows.length - 1]!.row_id;
        yield* Effect.yieldNow;
      }
      return entries.sort((a, b) => a.idx - b.idx);
    });
    const generations = tables.has("gen_metadata")
      ? yield* readMetadata(
          "SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?",
          GENERATION_PAGE_ROWS,
          false,
        )
      : [];
    let trajectoryTimestamp: number | null = null;
    if (tables.has("trajectory_metadata_blob")) {
      for (const row of yield* sql.unsafe<{ readonly data: unknown }>(
        "SELECT data FROM trajectory_metadata_blob",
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
    const steps = tables.has("steps")
      ? yield* readMetadata(
          "SELECT rowid AS row_id, idx, metadata AS data FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?",
          STEP_PAGE_ROWS,
          true,
        )
      : [];
    return yield* decode(() => {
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
  }).pipe(sql.withTransaction);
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

type DecodedDatabase = Effect.Success<ReturnType<typeof readDatabase>>;

interface CachedDatabase {
  readonly fingerprint: string;
  readonly data: DecodedDatabase;
}

export type InFlightOutcome<A, E> =
  | { readonly _tag: "Success"; readonly value: A }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<E> }
  | { readonly _tag: "Interrupted" };

// Untraced: callers already carry operation spans (scan, decodeEntry, ensureCacheLoaded).
export const coalesceInFlight = Effect.fnUntraced(function* <A, E, R>(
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
const ANTIGRAVITY_USAGE_DB_CACHE_VERSION = 1;

export interface AntigravityUsageCacheOptions {
  readonly persistPath?: string;
  readonly onDecode?: (path: string) => void;
}

export interface AntigravityUsageCache {
  readonly entries: Map<string, CachedDatabase>;
  readonly inFlightDecodes: Map<
    string,
    Deferred.Deferred<InFlightOutcome<DecodedDatabase, AntigravityDatabaseDecodeError>>
  >;
  readonly loadInFlight: Map<string, Deferred.Deferred<InFlightOutcome<void, never>>>;
  readonly persistPath: string | undefined;
  readonly onDecode: ((path: string) => void) | undefined;
  loaded: boolean;
  dirty: boolean;
  persistTail: Deferred.Deferred<void> | undefined;
}

/** Fingerprint canonical DB/WAL paths by ino, size, mtimeNs and ctimeNs, normalizing absent and empty WALs. */
export const makeAntigravityUsageCache = (
  options?: AntigravityUsageCacheOptions,
): AntigravityUsageCache => ({
  entries: new Map(),
  inFlightDecodes: new Map(),
  loadInFlight: new Map(),
  persistPath: options?.persistPath,
  onDecode: options?.onDecode,
  loaded: options?.persistPath === undefined,
  dirty: false,
  persistTail: undefined,
});

const statBigIntRaw = (file: string) => NodeFSP.stat(file, { bigint: true });
type BigIntStat = Awaited<ReturnType<typeof statBigIntRaw>>;

const formatStatPart = (stat: BigIntStat) =>
  `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

const sameStat = (left: BigIntStat, right: BigIntStat) =>
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;

const sameStatExceptCtime = (left: BigIntStat, right: BigIntStat) =>
  left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;

const isMissingFileError = (cause: unknown): boolean => {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { readonly code?: unknown }).code
      : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
};

type WalSnapshot =
  | { readonly _tag: "AbsentOrEmpty" }
  | { readonly _tag: "NonEmpty"; readonly stat: BigIntStat; readonly part: string };

const statBigInt = (file: string) =>
  Effect.tryPromise({
    try: () => statBigIntRaw(file),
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

interface PersistedCacheDocument {
  readonly version: number;
  readonly entries: Record<
    string,
    {
      readonly fingerprint: string;
      readonly data: PersistedDatabaseData | null;
    }
  >;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const parsePersistedDatabaseData = (raw: unknown): NonNullable<DecodedDatabase> | null => {
  if (!isRecord(raw) || typeof raw.sessionId !== "string") return null;
  if (!Array.isArray(raw.models) || !Array.isArray(raw.candidates)) return null;
  const models = new Map<number, string | null>();
  for (const pair of raw.models) {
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

const parsePersistedCache = (raw: string): Map<string, CachedDatabase> => {
  const result = new Map<string, CachedDatabase>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return result;
  }
  if (!isRecord(parsed) || parsed.version !== ANTIGRAVITY_USAGE_DB_CACHE_VERSION) return result;
  if (!isRecord(parsed.entries)) return result;
  for (const [canonical, entry] of Object.entries(parsed.entries)) {
    if (
      !isRecord(entry) ||
      typeof entry.fingerprint !== "string" ||
      entry.fingerprint.length === 0
    ) {
      continue;
    }
    if (entry.data === null) {
      result.set(canonical, { fingerprint: entry.fingerprint, data: null });
      continue;
    }
    const decoded = parsePersistedDatabaseData(entry.data);
    if (decoded !== null) {
      result.set(canonical, { fingerprint: entry.fingerprint, data: decoded });
    }
  }
  return result;
};

const serializePersistedCache = (entries: ReadonlyMap<string, CachedDatabase>): string => {
  const serializedEntries: PersistedCacheDocument["entries"] = Object.create(null);
  for (const [canonical, cached] of entries) {
    serializedEntries[canonical] = {
      fingerprint: cached.fingerprint,
      data:
        cached.data === null
          ? null
          : {
              sessionId: cached.data.sessionId,
              models: [...cached.data.models.entries()],
              candidates: cached.data.candidates.map((candidate) => [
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
            },
    };
  }
  const document: PersistedCacheDocument = {
    version: ANTIGRAVITY_USAGE_DB_CACHE_VERSION,
    entries: serializedEntries,
  };
  return JSON.stringify(document);
};

// Untraced: called only inside persistCache, which already carries a span.
const withPersistLock = Effect.fnUntraced(function* <A, E, R>(
  cache: AntigravityUsageCache,
  effect: Effect.Effect<A, E, R>,
) {
  const next = yield* Deferred.make<void>();
  const previous = cache.persistTail;
  cache.persistTail = next;
  return yield* Effect.gen(function* () {
    if (previous !== undefined) yield* Deferred.await(previous);
    return yield* effect;
  }).pipe(
    Effect.ensuring(
      Deferred.succeed(next, undefined).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (cache.persistTail === next) cache.persistTail = undefined;
          }),
        ),
      ),
    ),
  );
});

const ensureCacheLoaded = Effect.fn("antigravityUsageReader.ensureCacheLoaded")(function* (
  cache: AntigravityUsageCache,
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
        const parsed = parsePersistedCache(raw);
        for (const [key, entry] of parsed) {
          if (!cache.entries.has(key)) cache.entries.set(key, entry);
        }
      }
      cache.loaded = true;
    }),
  );
});

const persistCacheIfDirty = Effect.fn("antigravityUsageReader.persistCache")(function* (
  cache: AntigravityUsageCache,
) {
  const persistPath = cache.persistPath;
  if (persistPath === undefined) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  yield* withPersistLock(
    cache,
    Effect.gen(function* () {
      if (!cache.dirty) return;
      cache.dirty = false;
      const payload = serializePersistedCache(cache.entries);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const dir = pathService.dirname(persistPath);
          yield* fileSystem.makeDirectory(dir, { recursive: true });
          const tmpFile = yield* fileSystem.makeTempFileScoped({
            directory: dir,
            prefix: "antigravity-usage-cache-",
          });
          yield* fileSystem.writeFileString(tmpFile, payload, { mode: 0o600 });
          yield* fileSystem.rename(tmpFile, persistPath);
        }),
      ).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            cache.dirty = true;
          }),
        ),
      );
    }),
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
  if (cache !== undefined) {
    yield* ensureCacheLoaded(cache);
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
    data: NonNullable<CachedDatabase["data"]>;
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
    fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => pathService.resolve(directory)));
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
    readonly mtimeMs: number;
    readonly fingerprint: string;
  };
  type ProbedEntry =
    | { readonly kind: "skip" }
    | { readonly kind: "directory"; readonly path: string }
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
    if (cache?.onDecode !== undefined) {
      yield* Effect.sync(() => cache.onDecode?.(entry.path));
    }
    const decoded = yield* readDatabase(
      entry.path,
      pathService.basename(entry.path, ".db"),
      entry.mtimeMs,
    ).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: entry.path, readonly: true })),
      Effect.mapError((cause) =>
        isAntigravityDatabaseDecodeError(cause)
          ? cause
          : new AntigravityDatabaseDecodeError({ path: entry.path, cause }),
      ),
    );
    if (cache !== undefined) {
      // Recheck after SQLite closes: Windows read-only SELECT can bump WAL ctime without modifying bytes.
      const postDb = yield* statBigInt(entry.path).pipe(Effect.option);
      const postWal = yield* statWal(walPath).pipe(Effect.option);
      let stableFingerprint: string | null = null;
      if (
        postDb._tag === "Some" &&
        postWal._tag === "Some" &&
        sameStat(entry.dbStat, postDb.value)
      ) {
        if (entry.wal._tag === "AbsentOrEmpty") {
          if (postWal.value._tag === "AbsentOrEmpty") {
            stableFingerprint = buildFingerprint(postDb.value, postWal.value);
          }
        } else if (postWal.value._tag === "NonEmpty") {
          if (sameStat(entry.wal.stat, postWal.value.stat)) {
            stableFingerprint = buildFingerprint(postDb.value, postWal.value);
          } else if (
            sameStatExceptCtime(entry.wal.stat, postWal.value.stat) &&
            preWalHash._tag === "Some"
          ) {
            const postWalHash = yield* hashFile(walPath).pipe(Effect.option);
            if (postWalHash._tag === "Some" && postWalHash.value === preWalHash.value) {
              stableFingerprint = buildFingerprint(postDb.value, postWal.value);
            }
          }
        }
      }
      if (stableFingerprint !== null) {
        cache.entries.set(entry.canonical, { fingerprint: stableFingerprint, data: decoded });
        cache.dirty = true;
      } else if (cache.entries.delete(entry.canonical)) {
        cache.dirty = true;
      }
    }
    return decoded;
  });

  const walk = Effect.fn("antigravityUsageReader.walk")(function* (
    directory: string,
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
            Effect.tap((canonicalDir) => Effect.sync(() => failedDirectories.add(canonicalDir))),
            Effect.as(null),
          );
        },
      }),
    );
    if (names === null) return;
    names.sort((a, b) => a.localeCompare(b));
    // Untraced: probes thousands of directory entries; walk spans the directory.
    const probeEntry = Effect.fnUntraced(function* (name: string): Effect.fn.Return<ProbedEntry> {
      const path = pathService.join(directory, name);
      // Like a directory listing's entry types: symlinks are neither files nor directories.
      const isLink = Exit.isSuccess(yield* Effect.exit(fileSystem.readLink(path)));
      if (isLink) return { kind: "skip" };
      const type = yield* fileSystem.stat(path).pipe(
        Effect.map((info) => info.type),
        Effect.orElseSucceed(() => null),
      );
      if (type === "Directory") return { kind: "directory", path };
      if ((type !== "File" && type !== null) || !name.endsWith(".db")) {
        return { kind: "skip" };
      }
      return yield* Effect.gen(function* () {
        const canonical = yield* fileSystem.realPath(path);
        if (visited.has(canonical)) return { kind: "skip" as const };
        const dbStat = yield* statBigInt(path);
        const wal = yield* statWal(`${path}-wal`);
        return {
          kind: "database" as const,
          path,
          canonical,
          dbStat,
          wal,
          mtimeMs: Number(dbStat.mtimeMs),
          fingerprint: buildFingerprint(dbStat, wal),
        };
      }).pipe(Effect.orElseSucceed(() => ({ kind: "error" as const, path })));
    });
    for (let offset = 0; offset < names.length; offset += METADATA_BATCH_SIZE) {
      const batch = names.slice(offset, offset + METADATA_BATCH_SIZE);
      const probed = yield* Effect.forEach(batch, probeEntry, {
        concurrency: METADATA_CONCURRENCY,
      });
      for (const entry of probed) {
        if (entry.kind === "skip") continue;
        if (entry.kind === "directory") {
          if (nestedRoots.size > 0) {
            const canonicalSubdir = yield* canonicalizeDir(entry.path);
            if (nestedRoots.has(normalizePathForCompare(canonicalSubdir))) {
              continue;
            }
          }
          yield* walk(entry.path, root, modelScope, nestedRoots);
          continue;
        }
        if (entry.kind === "error") {
          errors.push(entry.path);
          continue;
        }
        if (visited.has(entry.canonical)) continue;
        visited.add(entry.canonical);
        const cached = cache?.entries.get(entry.canonical);
        const data =
          cached?.fingerprint === entry.fingerprint
            ? cached.data
            : yield* (
                cache !== undefined
                  ? coalesceInFlight(
                      cache.inFlightDecodes,
                      `${entry.canonical}\0${entry.fingerprint}`,
                      () => decodeEntry(entry),
                    )
                  : decodeEntry(entry)
              ).pipe(
                Effect.catch(() => {
                  if (cache !== undefined && cache.entries.delete(entry.canonical)) {
                    cache.dirty = true;
                  }
                  errors.push(entry.path);
                  return Effect.succeed(null);
                }),
              );
        if (data === null) continue;
        const models = scopeModels(modelScope);
        for (const [id, model] of data.models) {
          rememberModel(models, id, model);
        }
        const fileIndex = files.length;
        files.push({ root, path: entry.path, records: [] });
        pending.push({ data, fileIndex, modelScope });
      }
    }
  });
  const resolvedRoots: Array<{
    readonly directory: string;
    readonly canonical: string;
    readonly normalizedCanonical: string;
    readonly modelScope: string;
  }> = [];
  for (const { directory, modelScope } of roots) {
    const canonical = yield* canonicalizeDir(directory);
    resolvedRoots.push({
      directory,
      canonical,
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
    yield* walk(current.directory, current.directory, current.modelScope, nestedRoots);
  }
  if (cache !== undefined) {
    for (const key of cache.entries.keys()) {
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
      if (!insideFailedDirectory && cache.entries.delete(key)) {
        cache.dirty = true;
      }
    }
    yield* persistCacheIfDirty(cache);
  }
  for (const { data, fileIndex, modelScope } of pending) {
    const models = modelsByScope.get(modelScope);
    for (const [index, candidate] of data.candidates.entries()) {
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
  return { files, errors };
});
