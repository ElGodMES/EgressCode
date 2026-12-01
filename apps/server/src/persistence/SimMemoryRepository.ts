import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";

import {
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SIM_MEMORY_MAX_DETAIL_LENGTH,
  SimMemoryObservationResult,
  SimMemoryScope,
  SimMemoryStatus,
  SimModelStat,
  SimTransferStatus,
  ThreadId,
  TrimmedNonEmptyString,
  normalizeSimMemoryText,
} from "@egresscode/contracts";

import { JAVASCRIPT_TRIM_WHITESPACE } from "../orchestration-v2/deferredCommandMessage.ts";
import { PersistenceDecodeError, PersistenceSqlError, toPersistenceSqlError } from "./Errors.ts";

const SIM_MEMORY_OUTCOME_SOURCES = ["verify", "review", "receipt", "checklist", "manual"] as const;
export const SimMemoryOutcomeSource = Schema.Literals(SIM_MEMORY_OUTCOME_SOURCES);
export type SimMemoryOutcomeSource = typeof SimMemoryOutcomeSource.Type;

export type SimMemoryRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export const SimMemoryRecordRow = Schema.Struct({
  recordId: Schema.String,
  lessonId: Schema.String,
  originProjectId: Schema.NullOr(ProjectId),
  projectId: Schema.NullOr(ProjectId),
  scope: SimMemoryScope,
  status: SimMemoryStatus,
  supersedesId: Schema.NullOr(Schema.String),
  revision: PositiveInt,
  contentHash: Schema.String,
  payloadJson: Schema.NullOr(Schema.String),
  pendingJson: Schema.NullOr(Schema.String),
  lastRequestId: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type SimMemoryRecordRow = typeof SimMemoryRecordRow.Type;

export const SimMemoryInjectionRow = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  model: Schema.String,
  recordId: Schema.String,
  revision: PositiveInt,
  injectedAt: IsoDateTime,
});
export type SimMemoryInjectionRow = typeof SimMemoryInjectionRow.Type;

export const SimMemoryOutcomeRow = Schema.Struct({
  recordId: Schema.String,
  revision: PositiveInt,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  model: Schema.String,
  evidenceKey: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(RunId),
  source: SimMemoryOutcomeSource,
  result: SimMemoryObservationResult,
  summary: Schema.String,
  observedAt: IsoDateTime,
});
export type SimMemoryOutcomeRow = typeof SimMemoryOutcomeRow.Type;

export interface SimMemoryListRecordsFilter {
  readonly scope?: SimMemoryScope | undefined;
  readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly includeGlobal?: boolean | undefined;
  readonly statuses?: ReadonlyArray<SimMemoryStatus> | undefined;
  readonly onlyPending?: boolean | undefined;
}

export interface SimMemoryInsertRecordInput {
  readonly recordId: string;
  readonly lessonId: string;
  readonly originProjectId: ProjectId | null;
  readonly projectId: ProjectId | null;
  readonly scope: SimMemoryScope;
  readonly status: SimMemoryStatus;
  readonly supersedesId?: string | null | undefined;
  readonly revision?: number | undefined;
  readonly contentHash: string;
  readonly payloadJson: string | null;
  readonly pendingJson?: string | null | undefined;
  readonly lastRequestId?: string | null | undefined;
  readonly updatedAt: IsoDateTime;
}

export type SimMemoryInsertResult =
  | { readonly status: "inserted"; readonly record: SimMemoryRecordRow }
  | { readonly status: "already_exists"; readonly existing: SimMemoryRecordRow };

export interface SimMemoryUpdateRecordCasInput {
  readonly recordId: string;
  readonly expectedRevision: number;
  /** null requires pending_json IS NULL; string requires exact match; undefined skips check. */
  readonly expectedPendingJson?: string | null | undefined;
  /** Only for atomically completing a same-revision service receipt with no lesson changes. */
  readonly finalizeReceiptOnly?: boolean | undefined;
  /** Defaults to expectedRevision + 1; same revision is allowed only for guarded pending intent or receipt changes. */
  readonly nextRevision?: number | undefined;
  readonly lessonId?: string | undefined;
  readonly originProjectId?: ProjectId | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly scope?: SimMemoryScope | undefined;
  readonly status?: SimMemoryStatus | undefined;
  readonly supersedesId?: string | null | undefined;
  readonly contentHash?: string | undefined;
  readonly payloadJson?: string | null | undefined;
  readonly pendingJson?: string | null | undefined;
  readonly lastRequestId?: string | null | undefined;
  readonly updatedAt: IsoDateTime;
}

export type SimMemoryCasResult =
  | { readonly status: "updated"; readonly record: SimMemoryRecordRow }
  | { readonly status: "not_found" }
  | { readonly status: "revision_conflict"; readonly current: SimMemoryRecordRow }
  | { readonly status: "pending_conflict"; readonly current: SimMemoryRecordRow };

export interface SimMemorySupersedeRecordCasInput {
  readonly supersededId: string;
  readonly expectedRevision: number;
  readonly expectedPendingJson?: string | null | undefined;
  /** Defaults to expectedRevision + 1; must be an integer > expectedRevision. */
  readonly nextSupersededRevision?: number | undefined;
  readonly supersededPayloadJson?: string | undefined;
  readonly supersededPendingJson?: string | null | undefined;
  readonly supersededLastRequestId?: string | null | undefined;
  readonly replacement: Omit<SimMemoryInsertRecordInput, "supersedesId">;
  readonly updatedAt: IsoDateTime;
}

export type SimMemorySupersedeResult =
  | {
      readonly status: "superseded";
      readonly superseded: SimMemoryRecordRow;
      readonly replacement: SimMemoryRecordRow;
    }
  | { readonly status: "not_found" }
  | { readonly status: "revision_conflict"; readonly current: SimMemoryRecordRow }
  | { readonly status: "pending_conflict"; readonly current: SimMemoryRecordRow }
  | { readonly status: "already_superseded"; readonly current: SimMemoryRecordRow }
  | { readonly status: "already_exists"; readonly existing: SimMemoryRecordRow };

export interface SimMemoryInjectedRef {
  readonly recordId: string;
  readonly revision: number;
}

export interface SimMemoryRecordInjectionsInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly model: string;
  readonly injectedAt: IsoDateTime;
  readonly records: ReadonlyArray<SimMemoryInjectedRef>;
}

export interface SimMemoryRecordInjectionsResult {
  readonly insertedRecordIds: ReadonlyArray<string>;
}

export interface SimMemoryListRunInjectionsInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly model: string;
}

export interface SimMemoryRecordOutcomeInput {
  readonly recordId: string;
  readonly revision: number;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly model: string;
  readonly evidenceKey: string;
  readonly threadId?: ThreadId | null | undefined;
  readonly runId?: RunId | null | undefined;
  readonly source: SimMemoryOutcomeSource;
  readonly result: SimMemoryObservationResult;
  readonly summary: string;
  readonly observedAt: IsoDateTime;
}

export interface SimMemoryRecordRunOutcomesInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly model: string;
  readonly evidenceKey: string;
  readonly source: SimMemoryOutcomeSource;
  readonly result: SimMemoryObservationResult;
  readonly summary: string;
  readonly observedAt: IsoDateTime;
}

export interface SimMemoryRecordRevisionTarget {
  readonly recordId: string;
  readonly revision: number;
}

export interface SimMemoryRevisionModelStats {
  readonly revision: number;
  readonly stats: ReadonlyArray<SimModelStat>;
}

export type SimMemoryMalformedIdentityReason =
  | "non_text_record_id"
  | "non_text_lesson_id"
  | "non_text_origin_project_id"
  | "non_text_project_id"
  | "non_text_supersedes_id"
  | "non_text_content_hash"
  | "non_text_last_request_id"
  | "non_text_thread_id"
  | "non_text_run_id"
  | "non_text_provider_instance_id"
  | "non_text_model"
  | "non_text_evidence_key"
  | "non_text_summary"
  | "invalid_utf8_record_id"
  | "invalid_utf8_lesson_id"
  | "invalid_utf8_origin_project_id"
  | "invalid_utf8_project_id"
  | "invalid_utf8_supersedes_id"
  | "invalid_utf8_content_hash"
  | "invalid_utf8_last_request_id"
  | "invalid_utf8_thread_id"
  | "invalid_utf8_run_id"
  | "invalid_utf8_provider_instance_id"
  | "invalid_utf8_model"
  | "invalid_utf8_evidence_key"
  | "invalid_utf8_summary"
  | "invalid_encoded_record_id"
  | "invalid_encoded_lesson_id"
  | "invalid_encoded_origin_project_id"
  | "invalid_encoded_project_id"
  | "invalid_encoded_supersedes_id"
  | "invalid_encoded_content_hash"
  | "invalid_encoded_last_request_id"
  | "invalid_encoded_thread_id"
  | "invalid_encoded_run_id"
  | "invalid_encoded_provider_instance_id"
  | "invalid_encoded_model"
  | "invalid_encoded_evidence_key"
  | "invalid_encoded_summary"
  | "invalid_origin_project_id"
  | "invalid_project_id"
  | "invalid_thread_id"
  | "invalid_run_id"
  | "invalid_provider_instance_id"
  | "invalid_model"
  | "invalid_evidence_key"
  | "invalid_revision"
  | "empty_record_id"
  | "empty_lesson_id"
  | "empty_content_hash"
  | "missing_project_id"
  | "missing_global_payload"
  | "self_supersedes"
  | "invalid_payload_json"
  | "invalid_pending_json"
  | "invalid_record_row"
  | "invalid_injection_row"
  | "invalid_outcome_row"
  | "duplicate_origin_project_lesson";

export interface SimMemoryRejectedRowDiagnostic {
  readonly table: "sim_memory_records" | "sim_memory_injections" | "sim_memory_model_outcomes";
  readonly rowId: string;
  readonly recordId: string;
  readonly revision: number | null;
  readonly rawRevision?: string | undefined;
  readonly revisionStorageType?: string | undefined;
  readonly recordIdStorageType?: string | undefined;
  readonly lessonIdStorageType?: string | undefined;
  readonly originProjectIdStorageType?: string | undefined;
  readonly projectIdStorageType?: string | undefined;
  readonly supersedesIdStorageType?: string | undefined;
  readonly contentHashStorageType?: string | undefined;
  readonly lastRequestIdStorageType?: string | undefined;
  readonly evidenceKey?: string | undefined;
  readonly evidenceKeyStorageType?: string | undefined;
  readonly summaryStorageType?: string | undefined;
  readonly threadId?: string | undefined;
  readonly threadIdStorageType?: string | undefined;
  readonly runId?: string | undefined;
  readonly runIdStorageType?: string | undefined;
  readonly providerStorageType?: string | undefined;
  readonly modelStorageType?: string | undefined;
  readonly reasons: ReadonlyArray<SimMemoryMalformedIdentityReason>;
}

export interface SimMemoryModelStatsWithDiagnostics {
  readonly stats: ReadonlyArray<SimModelStat>;
  readonly diagnostics: ReadonlyArray<SimMemoryRejectedRowDiagnostic>;
}

export interface SimMemoryOriginCollisionRepairEntry {
  readonly originProjectId: ProjectId;
  readonly lessonId: string;
  readonly winnerRecordId: string;
  readonly removedRecordIds: ReadonlyArray<string>;
  readonly reparentedInjections: number;
  readonly reparentedOutcomes: number;
  readonly reparentedLineageCount: number;
}

export class SimMemoryRepository extends Context.Service<
  SimMemoryRepository,
  {
    readonly getRecordById: (
      recordId: string,
    ) => Effect.Effect<Option.Option<SimMemoryRecordRow>, SimMemoryRepositoryError>;
    readonly listProjectOwnership: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<SimMemoryRecordRow>, SimMemoryRepositoryError>;
    readonly getRecordByRequestKey: (
      key: string,
    ) => Effect.Effect<Option.Option<SimMemoryRecordRow>, SimMemoryRepositoryError>;
    readonly getRecordByOriginProjectLesson: (input: {
      readonly originProjectId: ProjectId;
      readonly lessonId: string;
    }) => Effect.Effect<Option.Option<SimMemoryRecordRow>, SimMemoryRepositoryError>;
    readonly listRecords: (
      filter?: SimMemoryListRecordsFilter,
    ) => Effect.Effect<ReadonlyArray<SimMemoryRecordRow>, SimMemoryRepositoryError>;
    readonly insertRecord: (
      input: SimMemoryInsertRecordInput,
    ) => Effect.Effect<SimMemoryInsertResult, SimMemoryRepositoryError>;
    readonly updateRecordCas: (
      input: SimMemoryUpdateRecordCasInput,
    ) => Effect.Effect<SimMemoryCasResult, SimMemoryRepositoryError>;
    readonly supersedeRecordCas: (
      input: SimMemorySupersedeRecordCasInput,
    ) => Effect.Effect<SimMemorySupersedeResult, SimMemoryRepositoryError>;
    readonly recordInjections: (
      input: SimMemoryRecordInjectionsInput,
    ) => Effect.Effect<SimMemoryRecordInjectionsResult, SimMemoryRepositoryError>;
    readonly listInjectionsForRun: (
      input: SimMemoryListRunInjectionsInput,
    ) => Effect.Effect<ReadonlyArray<SimMemoryInjectionRow>, SimMemoryRepositoryError>;
    readonly recordOutcome: (
      input: SimMemoryRecordOutcomeInput,
    ) => Effect.Effect<SimMemoryOutcomeRow, SimMemoryRepositoryError>;
    readonly recordRunOutcomes: (
      input: SimMemoryRecordRunOutcomesInput,
    ) => Effect.Effect<ReadonlyArray<SimMemoryOutcomeRow>, SimMemoryRepositoryError>;
    readonly listOutcomes: (input: {
      readonly recordId: string;
      readonly revision?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<SimMemoryOutcomeRow>, SimMemoryRepositoryError>;
    readonly getModelStats: (input: {
      readonly recordId: string;
      readonly revision?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<SimModelStat>, SimMemoryRepositoryError>;
    readonly getModelStatsWithDiagnostics: (input: {
      readonly recordId: string;
      readonly revision?: number | undefined;
    }) => Effect.Effect<SimMemoryModelStatsWithDiagnostics, SimMemoryRepositoryError>;
    readonly getModelStatsForRecords: (
      targets: ReadonlyArray<SimMemoryRecordRevisionTarget>,
    ) => Effect.Effect<
      ReadonlyMap<string, ReadonlyMap<number, ReadonlyArray<SimModelStat>>>,
      SimMemoryRepositoryError
    >;
    readonly listRevisionModelStats: (
      recordId: string,
    ) => Effect.Effect<ReadonlyArray<SimMemoryRevisionModelStats>, SimMemoryRepositoryError>;
    readonly listMalformedIdentityRows: (input?: {
      readonly recordId?: string | undefined;
      readonly revision?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<SimMemoryRejectedRowDiagnostic>, SimMemoryRepositoryError>;
    readonly repairOriginProjectLessonCollisions: (input?: {
      readonly originProjectId?: ProjectId | undefined;
      readonly lessonId?: string | undefined;
    }) => Effect.Effect<
      ReadonlyArray<SimMemoryOriginCollisionRepairEntry>,
      SimMemoryRepositoryError
    >;
  }
>()("ec/persistence/SimMemoryRepository") {}

function sqlIdentitySelect(column: string, aliasPrefix: string): string {
  return [
    `typeof(${column}) AS "${aliasPrefix}Type"`,
    `CASE WHEN typeof(${column}) IN ('text', 'blob') THEN hex(CAST(${column} AS BLOB)) ELSE NULL END AS "${aliasPrefix}Hex"`,
  ].join(",\n  ");
}

function sqlRevisionSelect(column: string): string {
  return [
    `typeof(${column}) AS "revisionType"`,
    `CASE WHEN typeof(${column}) = 'integer' AND ${column} >= 1 AND ${column} <= 9007199254740991 THEN ${column} ELSE NULL END AS "revision"`,
    `CASE WHEN typeof(${column}) IN ('integer', 'real') THEN CAST(${column} AS TEXT) ELSE NULL END AS "revisionText"`,
  ].join(",\n  ");
}

function recordSelectColumns(prefix = ""): Statement.Fragment {
  const p = prefix.length > 0 ? `${prefix}.` : "";
  return Statement.fragment([
    Statement.literal(
      [
        `CAST(${p}rowid AS TEXT) AS "rowId"`,
        sqlIdentitySelect(`${p}record_id`, "recordId"),
        sqlIdentitySelect(`${p}lesson_id`, "lessonId"),
        sqlIdentitySelect(`${p}origin_project_id`, "originProjectId"),
        sqlIdentitySelect(`${p}project_id`, "projectId"),
        `${p}scope AS "scope"`,
        `${p}status AS "status"`,
        sqlIdentitySelect(`${p}supersedes_id`, "supersedesId"),
        sqlRevisionSelect(`${p}revision`),
        sqlIdentitySelect(`${p}content_hash`, "contentHash"),
        sqlIdentitySelect(`${p}payload_json`, "payloadJson"),
        sqlIdentitySelect(`${p}pending_json`, "pendingJson"),
        sqlIdentitySelect(`${p}last_request_id`, "lastRequestId"),
        `${p}updated_at AS "updatedAt"`,
      ].join(",\n  "),
    ),
  ]);
}

function injectionSelectColumns(prefix = ""): Statement.Fragment {
  const p = prefix.length > 0 ? `${prefix}.` : "";
  return Statement.fragment([
    Statement.literal(
      [
        `CAST(${p}rowid AS TEXT) AS "rowId"`,
        sqlIdentitySelect(`${p}thread_id`, "threadId"),
        sqlIdentitySelect(`${p}run_id`, "runId"),
        sqlIdentitySelect(`${p}provider_instance_id`, "provider"),
        sqlIdentitySelect(`${p}model`, "model"),
        sqlIdentitySelect(`${p}record_id`, "recordId"),
        sqlRevisionSelect(`${p}revision`),
        `${p}injected_at AS "injectedAt"`,
      ].join(",\n  "),
    ),
  ]);
}

function outcomeSelectColumns(prefix = ""): Statement.Fragment {
  const p = prefix.length > 0 ? `${prefix}.` : "";
  return Statement.fragment([
    Statement.literal(
      [
        `CAST(${p}rowid AS TEXT) AS "rowId"`,
        sqlIdentitySelect(`${p}record_id`, "recordId"),
        sqlRevisionSelect(`${p}revision`),
        sqlIdentitySelect(`${p}provider_instance_id`, "provider"),
        sqlIdentitySelect(`${p}model`, "model"),
        sqlIdentitySelect(`${p}evidence_key`, "evidenceKey"),
        sqlIdentitySelect(`${p}thread_id`, "threadId"),
        sqlIdentitySelect(`${p}run_id`, "runId"),
        `${p}source AS "source"`,
        `${p}result AS "result"`,
        sqlIdentitySelect(`${p}summary`, "summary"),
        `${p}observed_at AS "observedAt"`,
      ].join(",\n  "),
    ),
  ]);
}

const STORED_IDENTITY_JSON_EXPR = Statement.fragment([
  Statement.literal(
    `CASE WHEN json_extract(value, '$.t') = 'blob' THEN unhex(json_extract(value, '$.h')) WHEN json_extract(value, '$.h') = '' THEN '' ELSE CAST(unhex(json_extract(value, '$.h')) AS TEXT) END`,
  ),
]);

// Versioned BLOB envelope ("\0ECSIMU16" + v1 + uint32BE UTF-16 length + UTF-16BE) stores strings
// with unpaired surrogates; SQLite BLOB is disjoint from TEXT so legacy TEXT literals stay literal.
const UNICODE_ENVELOPE_MAGIC = new Uint8Array([
  0x00, 0x45, 0x43, 0x53, 0x49, 0x4d, 0x55, 0x31, 0x36,
]);
const UNICODE_ENVELOPE_VERSION = 0x01;
const UNICODE_ENVELOPE_HEADER_BYTES = UNICODE_ENVELOPE_MAGIC.length + 1 + 4;
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

interface StoredUnicodeValue {
  readonly value: string | Uint8Array;
  readonly storageType: "text" | "blob";
  readonly hex: string;
}

type DecodedStoredUnicode =
  | {
      readonly ok: true;
      readonly value: string;
      readonly storageType: "text" | "blob";
      readonly hex: string;
    }
  | {
      readonly ok: false;
      readonly kind: "non_text" | "invalid_utf8" | "invalid_encoded";
    };

function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function bytesToUpperHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out.toUpperCase();
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    bytes[i] = byte;
  }
  return bytes;
}

function startsWithUnicodeEnvelopeMagic(bytes: Uint8Array): boolean {
  if (bytes.length < UNICODE_ENVELOPE_MAGIC.length) return false;
  for (let i = 0; i < UNICODE_ENVELOPE_MAGIC.length; i += 1) {
    if (bytes[i] !== UNICODE_ENVELOPE_MAGIC[i]) return false;
  }
  return true;
}

function encodeUnicodeIdentityForStorage(canonicalValue: string): StoredUnicodeValue {
  if (!hasUnpairedSurrogate(canonicalValue)) {
    const bytes = utf8Encoder.encode(canonicalValue);
    return {
      value: canonicalValue,
      storageType: "text",
      hex: bytesToUpperHex(bytes),
    };
  }
  const byteLength = UNICODE_ENVELOPE_HEADER_BYTES + canonicalValue.length * 2;
  const bytes = new Uint8Array(byteLength);
  bytes.set(UNICODE_ENVELOPE_MAGIC, 0);
  bytes[UNICODE_ENVELOPE_MAGIC.length] = UNICODE_ENVELOPE_VERSION;
  const view = new DataView(bytes.buffer);
  view.setUint32(UNICODE_ENVELOPE_MAGIC.length + 1, canonicalValue.length, false);
  let offset = UNICODE_ENVELOPE_HEADER_BYTES;
  for (let i = 0; i < canonicalValue.length; i += 1) {
    const code = canonicalValue.charCodeAt(i);
    bytes[offset] = code >> 8;
    bytes[offset + 1] = code & 0xff;
    offset += 2;
  }
  return {
    value: bytes,
    storageType: "blob",
    hex: bytesToUpperHex(bytes),
  };
}

function encodeOptionalUnicodeIdentityForStorage(value: string | null): string | Uint8Array | null {
  return value === null ? null : encodeUnicodeIdentityForStorage(value).value;
}

const unicodeEnvelopeMagicHex = bytesToUpperHex(UNICODE_ENVELOPE_MAGIC);
const unicodeEnvelopePrefixHex = `${unicodeEnvelopeMagicHex}${UNICODE_ENVELOPE_VERSION.toString(16).padStart(2, "0").toUpperCase()}`;
const javascriptTrimWhitespaceUtf16BeSql = Statement.fragment([
  Statement.literal(
    Array.from(
      JAVASCRIPT_TRIM_WHITESPACE,
      (ch) => `X'${ch.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}'`,
    ).join(", "),
  ),
]);

function decodeStoredOptionalJsonField(
  storageType: string,
  hex: string | null,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (storageType === "null") {
    return { ok: true, value: null };
  }
  if (storageType !== "text" || hex === null) {
    return { ok: false };
  }
  const bytes = hexToBytes(hex);
  if (bytes === null) {
    return { ok: false };
  }
  let decoded: string;
  try {
    decoded = strictUtf8Decoder.decode(bytes);
  } catch {
    return { ok: false };
  }
  if (!isValidOptionalJson(decoded)) {
    return { ok: false };
  }
  return { ok: true, value: decoded };
}

function decodeStoredUnicodeField(
  storageType: string,
  hex: string | null,
  allowUtf8Blob = false,
): DecodedStoredUnicode {
  if (
    storageType === "text" ||
    (allowUtf8Blob && storageType === "blob" && !hex?.startsWith(unicodeEnvelopeMagicHex))
  ) {
    if (hex === null) return { ok: false, kind: "non_text" };
    const bytes = hexToBytes(hex);
    if (bytes === null) return { ok: false, kind: "invalid_utf8" };
    try {
      return {
        ok: true,
        value: strictUtf8Decoder.decode(bytes),
        storageType,
        hex,
      };
    } catch {
      return { ok: false, kind: storageType === "text" ? "invalid_utf8" : "non_text" };
    }
  }
  if (storageType === "blob") {
    if (hex === null) return { ok: false, kind: "non_text" };
    const bytes = hexToBytes(hex);
    if (bytes === null || !startsWithUnicodeEnvelopeMagic(bytes)) {
      return { ok: false, kind: "non_text" };
    }
    if (bytes.length < UNICODE_ENVELOPE_HEADER_BYTES) {
      return { ok: false, kind: "invalid_encoded" };
    }
    if (bytes[UNICODE_ENVELOPE_MAGIC.length] !== UNICODE_ENVELOPE_VERSION) {
      return { ok: false, kind: "invalid_encoded" };
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const codeUnits = view.getUint32(UNICODE_ENVELOPE_MAGIC.length + 1, false);
    if (codeUnits === 0 || bytes.length !== UNICODE_ENVELOPE_HEADER_BYTES + codeUnits * 2) {
      return { ok: false, kind: "invalid_encoded" };
    }
    let decoded = "";
    let offset = UNICODE_ENVELOPE_HEADER_BYTES;
    for (let i = 0; i < codeUnits; i += 1) {
      decoded += String.fromCharCode((bytes[offset]! << 8) | bytes[offset + 1]!);
      offset += 2;
    }
    if (!hasUnpairedSurrogate(decoded)) {
      return { ok: false, kind: "invalid_encoded" };
    }
    return {
      ok: true,
      value: decoded,
      storageType: "blob",
      hex,
    };
  }
  return { ok: false, kind: "non_text" };
}

const decodeRecordRowOption = Schema.decodeUnknownOption(SimMemoryRecordRow);
const isRecordScope = Schema.is(SimMemoryScope);
const isRecordStatus = Schema.is(SimMemoryStatus);
const decodeProjectId = Schema.decodeUnknownEffect(ProjectId);
const decodeProjectIdOption = Schema.decodeUnknownOption(ProjectId);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeThreadIdOption = Schema.decodeUnknownOption(ThreadId);
const decodeRunId = Schema.decodeUnknownEffect(RunId);
const decodeRunIdOption = Schema.decodeUnknownOption(RunId);
const decodeProviderInstanceId = Schema.decodeUnknownEffect(ProviderInstanceId);
const decodeProviderInstanceIdOption = Schema.decodeUnknownOption(ProviderInstanceId);
const decodeSimMemoryModel = Schema.decodeUnknownEffect(SimModelStat.fields.model);
const decodeSimMemoryModelOption = Schema.decodeUnknownOption(SimModelStat.fields.model);
const decodeEvidenceKey = Schema.decodeUnknownEffect(TrimmedNonEmptyString);
const decodeEvidenceKeyOption = Schema.decodeUnknownOption(TrimmedNonEmptyString);
const decodeOutcomeSourceOption = Schema.decodeUnknownOption(SimMemoryOutcomeSource);
const decodeObservationResultOption = Schema.decodeUnknownOption(SimMemoryObservationResult);
const decodeModelStat = Schema.decodeUnknownEffect(SimModelStat);
const encodeStringArrayJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodeStoredIdentityEntriesJson = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        t: Schema.Literals(["text", "blob"]),
        h: Schema.String,
      }),
    ),
  ),
);
const encodeStoredTargetPairsJson = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        t: Schema.Literals(["text", "blob"]),
        h: Schema.String,
        revision: PositiveInt,
      }),
    ),
  ),
);
const isPersistenceSqlError = Schema.is(PersistenceSqlError);
const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);

function encodeStoredIdentitiesJson(values: ReadonlyArray<string>) {
  return encodeStoredIdentityEntriesJson(
    values.map((value) => {
      const stored = encodeUnicodeIdentityForStorage(value);
      return { t: stored.storageType, h: stored.hex };
    }),
  );
}

function encodeTargetPairsJson(targets: ReadonlyArray<SimMemoryRecordRevisionTarget>) {
  return encodeStoredTargetPairsJson(
    targets.map((target) => {
      const stored = encodeUnicodeIdentityForStorage(target.recordId);
      return { t: stored.storageType, h: stored.hex, revision: target.revision };
    }),
  );
}

// Abort sentinel rolls back sql.withTransaction on expected lineage/CAS conflicts.
class TransactionAbortSentinel<
  Result extends Exclude<SimMemorySupersedeResult, { readonly status: "superseded" }>,
> {
  readonly _tag = "TransactionAbortSentinel";
  readonly result: Result;
  constructor(result: Result) {
    this.result = result;
  }
}

function toProviderInstanceKey(providerInstanceId: ProviderInstanceId | undefined): string {
  return providerInstanceId ?? "";
}

function frameKey(...parts: ReadonlyArray<string | number>): string {
  return parts
    .map((part) => {
      const text = String(part);
      return `${text.length}:${text}`;
    })
    .join("|");
}

function compareUtf8Binary(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
}

function matchesExactStoredValue(
  rawType: string,
  rawHex: string | null,
  target: StoredUnicodeValue,
): boolean {
  return rawType === target.storageType && rawHex === target.hex;
}

function matchesExactOptionalStoredValue(
  rawType: string,
  rawHex: string | null,
  target: StoredUnicodeValue | null,
): boolean {
  if (target === null) return rawType === "null";
  return rawType === target.storageType && rawHex === target.hex;
}

function malformedRecordIdFallback(rawType: string, rawHex: string | null): string {
  return `<malformed:${rawType}:${rawHex ?? "null"}>`;
}

function asRawRowObject(raw: unknown): Record<string, unknown> | null {
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
}

function readRawString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  return typeof value === "string" ? value : typeof value;
}

function readRawNullableString(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" ? value : null;
}

function readRawNullableNumber(obj: Record<string, unknown>, key: string): number | null {
  const value = obj[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint" && value >= -9007199254740991n && value <= 9007199254740991n) {
    return Number(value);
  }
  return null;
}

const MIN_SQLITE_INT64 = -9223372036854775808n;
const MAX_SQLITE_INT64 = 9223372036854775807n;
const SIGNED_INTEGER_TEXT_PATTERN = /^-?\d+$/;

function parseSignedInt64RowId(raw: string): bigint | null {
  if (!SIGNED_INTEGER_TEXT_PATTERN.test(raw)) return null;
  try {
    const parsed = BigInt(raw);
    if (parsed < MIN_SQLITE_INT64 || parsed > MAX_SQLITE_INT64) return null;
    return parsed;
  } catch {
    return null;
  }
}

function compareRowId(a: string, b: string): number {
  if (a === b) return 0;
  const aInt = parseSignedInt64RowId(a);
  const bInt = parseSignedInt64RowId(b);
  if (aInt !== null && bInt !== null) {
    return aInt < bInt ? -1 : aInt > bInt ? 1 : 0;
  }
  return compareUtf8Binary(a, b);
}

function readRawRowId(obj: Record<string, unknown>): string {
  const value = obj.rowId;
  if (typeof value === "string" && parseSignedInt64RowId(value) !== null) {
    return value;
  }
  if (typeof value === "bigint" && value >= MIN_SQLITE_INT64 && value <= MAX_SQLITE_INT64) {
    return value.toString();
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  return "-1";
}

interface CanonicalStoredIdentity {
  readonly providerInstanceId: ProviderInstanceId | undefined;
  readonly providerInstanceKey: string;
  readonly storedProvider: StoredUnicodeValue;
  readonly model: string;
  readonly storedModel: StoredUnicodeValue;
}

interface ReconciledInjectionRow {
  readonly rowId: string;
  readonly threadId: ThreadId;
  readonly storedThreadId: StoredUnicodeValue;
  readonly rawThreadIdType: "text" | "blob";
  readonly rawThreadIdHex: string;
  readonly runId: RunId;
  readonly storedRunId: StoredUnicodeValue;
  readonly rawRunIdType: "text" | "blob";
  readonly rawRunIdHex: string;
  readonly recordId: string;
  readonly storedRecordId: StoredUnicodeValue;
  readonly rawRecordIdType: "text" | "blob";
  readonly rawRecordIdHex: string;
  readonly revision: number;
  readonly identity: CanonicalStoredIdentity;
  readonly rawProviderType: "text" | "blob";
  readonly rawProviderHex: string;
  readonly rawModelType: "text" | "blob";
  readonly rawModelHex: string;
  readonly injectedAt: IsoDateTime;
  readonly orderKey: string;
}

interface ReconciledOutcomeRow {
  readonly rowId: string;
  readonly recordId: string;
  readonly storedRecordId: StoredUnicodeValue;
  readonly rawRecordIdType: "text" | "blob";
  readonly rawRecordIdHex: string;
  readonly revision: number;
  readonly identity: CanonicalStoredIdentity;
  readonly evidenceKey: string;
  readonly storedEvidenceKey: StoredUnicodeValue;
  readonly rawProviderType: "text" | "blob";
  readonly rawProviderHex: string;
  readonly rawModelType: "text" | "blob";
  readonly rawModelHex: string;
  readonly rawEvidenceKeyType: "text" | "blob";
  readonly rawEvidenceKeyHex: string;
  readonly threadId: ThreadId | null;
  readonly storedThreadId: StoredUnicodeValue | null;
  readonly rawThreadIdType: string;
  readonly rawThreadIdHex: string | null;
  readonly runId: RunId | null;
  readonly storedRunId: StoredUnicodeValue | null;
  readonly rawRunIdType: string;
  readonly rawRunIdHex: string | null;
  readonly source: SimMemoryOutcomeSource;
  readonly result: SimMemoryObservationResult;
  readonly summary: string;
  readonly storedSummary: StoredUnicodeValue;
  readonly rawSummaryType: "text" | "blob";
  readonly rawSummaryHex: string;
  readonly observedAt: IsoDateTime;
  readonly orderKey: string;
}

interface ReconciledRecordRow {
  readonly rowId: string;
  readonly record: SimMemoryRecordRow;
  readonly orderKey: string;
  readonly rawOriginProjectIdType: string;
  readonly rawOriginProjectIdHex: string | null;
  readonly rawProjectIdType: string;
  readonly rawProjectIdHex: string | null;
}

type RecordRowInspection =
  | ({ readonly ok: true } & ReconciledRecordRow)
  | {
      readonly ok: false;
      readonly rowId: string;
      readonly rawScope: string;
      readonly rawOriginProjectIdType: string;
      readonly rawOriginProjectIdHex: string | null;
      readonly decodedOriginProjectId: ProjectId | undefined;
      readonly rawProjectIdType: string;
      readonly rawProjectIdHex: string | null;
      readonly decodedProjectId: ProjectId | undefined;
      readonly diagnostic: SimMemoryRejectedRowDiagnostic;
    };

type InjectionRowInspection =
  | {
      readonly ok: true;
      readonly entry: ReconciledInjectionRow;
    }
  | {
      readonly ok: false;
      readonly rowId: string;
      readonly rawThreadIdType: string;
      readonly rawThreadIdHex: string | null;
      readonly rawRunIdType: string;
      readonly rawRunIdHex: string | null;
      readonly rawProviderType: string;
      readonly rawProviderHex: string | null;
      readonly rawModelType: string;
      readonly rawModelHex: string | null;
      readonly rawRecordIdType: string;
      readonly rawRecordIdHex: string | null;
      readonly decodedRecordId: string | undefined;
      readonly decodedThreadId: ThreadId | undefined;
      readonly decodedRunId: RunId | undefined;
      readonly diagnostic: SimMemoryRejectedRowDiagnostic;
    };

type OutcomeRowInspection =
  | {
      readonly ok: true;
      readonly entry: ReconciledOutcomeRow;
    }
  | {
      readonly ok: false;
      readonly rowId: string;
      readonly revision: number | null;
      readonly rawRecordIdType: string;
      readonly rawRecordIdHex: string | null;
      readonly rawProviderType: string;
      readonly rawProviderHex: string | null;
      readonly rawModelType: string;
      readonly rawModelHex: string | null;
      readonly rawEvidenceKeyType: string;
      readonly rawEvidenceKeyHex: string | null;
      readonly diagnostic: SimMemoryRejectedRowDiagnostic;
    };

function pushDecodeFailureReason(
  reasons: SimMemoryMalformedIdentityReason[],
  kind: "non_text" | "invalid_utf8" | "invalid_encoded",
  nonText: SimMemoryMalformedIdentityReason,
  invalidUtf8: SimMemoryMalformedIdentityReason,
  invalidEncoded: SimMemoryMalformedIdentityReason,
): void {
  if (kind === "non_text") reasons.push(nonText);
  else if (kind === "invalid_utf8") reasons.push(invalidUtf8);
  else reasons.push(invalidEncoded);
}

function inspectStoredRecordRow(raw: unknown): RecordRowInspection {
  const obj = asRawRowObject(raw);
  if (obj === null) {
    return {
      ok: false,
      rowId: "-1",
      rawScope: "unknown",
      rawOriginProjectIdType: "unknown",
      rawOriginProjectIdHex: null,
      decodedOriginProjectId: undefined,
      rawProjectIdType: "unknown",
      rawProjectIdHex: null,
      decodedProjectId: undefined,
      diagnostic: {
        table: "sim_memory_records",
        rowId: "-1",
        recordId: "<malformed:row>",
        revision: null,
        reasons: ["invalid_record_row"],
      },
    };
  }
  const rowId = readRawRowId(obj);
  const rawScope = readRawString(obj, "scope");
  const recordIdType = readRawString(obj, "recordIdType");
  const recordIdHex = readRawNullableString(obj, "recordIdHex");
  const lessonIdType = readRawString(obj, "lessonIdType");
  const lessonIdHex = readRawNullableString(obj, "lessonIdHex");
  const originProjectIdType = readRawString(obj, "originProjectIdType");
  const originProjectIdHex = readRawNullableString(obj, "originProjectIdHex");
  const projectIdType = readRawString(obj, "projectIdType");
  const projectIdHex = readRawNullableString(obj, "projectIdHex");
  const supersedesIdType = readRawString(obj, "supersedesIdType");
  const supersedesIdHex = readRawNullableString(obj, "supersedesIdHex");
  const contentHashType = readRawString(obj, "contentHashType");
  const contentHashHex = readRawNullableString(obj, "contentHashHex");
  const payloadJsonType = readRawString(obj, "payloadJsonType");
  const payloadJsonHex = readRawNullableString(obj, "payloadJsonHex");
  const pendingJsonType = readRawString(obj, "pendingJsonType");
  const pendingJsonHex = readRawNullableString(obj, "pendingJsonHex");
  const lastRequestIdType = readRawString(obj, "lastRequestIdType");
  const lastRequestIdHex = readRawNullableString(obj, "lastRequestIdHex");
  const revisionType = readRawString(obj, "revisionType");
  const revisionRaw = readRawNullableNumber(obj, "revision");
  const revisionText = readRawNullableString(obj, "revisionText");

  const reasons: SimMemoryMalformedIdentityReason[] = [];

  let recordId: string | null = null;
  let recordIdMalformed = false;
  const decodedRecordId = decodeStoredUnicodeField(recordIdType, recordIdHex);
  if (!decodedRecordId.ok) {
    recordIdMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedRecordId.kind,
      "non_text_record_id",
      "invalid_utf8_record_id",
      "invalid_encoded_record_id",
    );
  } else {
    recordId = decodedRecordId.value;
  }

  let lessonId: string | null = null;
  let lessonIdMalformed = false;
  const decodedLesson = decodeStoredUnicodeField(lessonIdType, lessonIdHex);
  if (!decodedLesson.ok) {
    lessonIdMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedLesson.kind,
      "non_text_lesson_id",
      "invalid_utf8_lesson_id",
      "invalid_encoded_lesson_id",
    );
  } else {
    lessonId = decodedLesson.value;
  }

  let originProjectId: ProjectId | null = null;
  let originProjectIdMalformed = false;
  if (originProjectIdType !== "null") {
    const decodedOrigin = decodeStoredUnicodeField(originProjectIdType, originProjectIdHex);
    if (!decodedOrigin.ok) {
      originProjectIdMalformed = true;
      pushDecodeFailureReason(
        reasons,
        decodedOrigin.kind,
        "non_text_origin_project_id",
        "invalid_utf8_origin_project_id",
        "invalid_encoded_origin_project_id",
      );
    } else {
      const originOpt = decodeProjectIdOption(decodedOrigin.value);
      if (Option.isNone(originOpt)) {
        originProjectIdMalformed = true;
        reasons.push("invalid_origin_project_id");
      } else {
        originProjectId = originOpt.value;
      }
    }
  }

  let projectId: ProjectId | null = null;
  let projectIdMalformed = false;
  if (projectIdType !== "null") {
    const decodedProj = decodeStoredUnicodeField(projectIdType, projectIdHex);
    if (!decodedProj.ok) {
      projectIdMalformed = true;
      pushDecodeFailureReason(
        reasons,
        decodedProj.kind,
        "non_text_project_id",
        "invalid_utf8_project_id",
        "invalid_encoded_project_id",
      );
    } else {
      const projOpt = decodeProjectIdOption(decodedProj.value);
      if (Option.isNone(projOpt)) {
        projectIdMalformed = true;
        reasons.push("invalid_project_id");
      } else {
        projectId = projOpt.value;
      }
    }
  }

  let supersedesId: string | null = null;
  let supersedesIdMalformed = false;
  if (supersedesIdType !== "null") {
    const decodedSup = decodeStoredUnicodeField(supersedesIdType, supersedesIdHex);
    if (!decodedSup.ok) {
      supersedesIdMalformed = true;
      pushDecodeFailureReason(
        reasons,
        decodedSup.kind,
        "non_text_supersedes_id",
        "invalid_utf8_supersedes_id",
        "invalid_encoded_supersedes_id",
      );
    } else {
      supersedesId = decodedSup.value;
    }
  }

  let contentHash: string | null = null;
  let contentHashMalformed = false;
  const decodedContentHash = decodeStoredUnicodeField(contentHashType, contentHashHex);
  if (!decodedContentHash.ok) {
    contentHashMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedContentHash.kind,
      "non_text_content_hash",
      "invalid_utf8_content_hash",
      "invalid_encoded_content_hash",
    );
  } else {
    contentHash = decodedContentHash.value;
  }

  let lastRequestId: string | null = null;
  let lastRequestIdMalformed = false;
  if (lastRequestIdType !== "null") {
    const decodedReq = decodeStoredUnicodeField(lastRequestIdType, lastRequestIdHex);
    if (!decodedReq.ok) {
      lastRequestIdMalformed = true;
      pushDecodeFailureReason(
        reasons,
        decodedReq.kind,
        "non_text_last_request_id",
        "invalid_utf8_last_request_id",
        "invalid_encoded_last_request_id",
      );
    } else {
      lastRequestId = decodedReq.value;
    }
  }

  let validRevision: number | null = null;
  if (revisionType === "integer" && revisionRaw !== null && isPositiveInteger(revisionRaw)) {
    validRevision = revisionRaw;
  } else {
    reasons.push("invalid_revision");
  }

  if (recordId === "") reasons.push("empty_record_id");
  if (lessonId === "") reasons.push("empty_lesson_id");
  if (contentHash === "") reasons.push("empty_content_hash");
  if (obj.scope === "project" && projectIdType === "null") reasons.push("missing_project_id");
  if (obj.scope === "global" && payloadJsonType === "null") reasons.push("missing_global_payload");
  if (recordId !== null && supersedesId === recordId) reasons.push("self_supersedes");
  const decodedPayloadJson = decodeStoredOptionalJsonField(payloadJsonType, payloadJsonHex);
  if (!decodedPayloadJson.ok) {
    reasons.push("invalid_payload_json");
  }
  const decodedPendingJson = decodeStoredOptionalJsonField(pendingJsonType, pendingJsonHex);
  if (!decodedPendingJson.ok) {
    reasons.push("invalid_pending_json");
  }

  const recordOpt =
    reasons.length === 0 &&
    recordId !== null &&
    lessonId !== null &&
    contentHash !== null &&
    validRevision !== null &&
    decodedPayloadJson.ok &&
    decodedPendingJson.ok
      ? decodeRecordRowOption({
          recordId,
          lessonId,
          originProjectId,
          projectId,
          scope: obj.scope,
          status: obj.status,
          supersedesId,
          revision: validRevision,
          contentHash,
          payloadJson: decodedPayloadJson.value,
          pendingJson: decodedPendingJson.value,
          lastRequestId,
          updatedAt: obj.updatedAt,
        })
      : Option.none<SimMemoryRecordRow>();

  if (Option.isSome(recordOpt)) {
    return {
      ok: true,
      rowId,
      record: recordOpt.value,
      orderKey: tryInstantOrderKey(recordOpt.value.updatedAt),
      rawOriginProjectIdType: originProjectIdType,
      rawOriginProjectIdHex: originProjectIdHex,
      rawProjectIdType: projectIdType,
      rawProjectIdHex: projectIdHex,
    };
  }

  if (reasons.length === 0) {
    reasons.push("invalid_record_row");
  }

  return {
    ok: false,
    rowId,
    rawScope,
    rawOriginProjectIdType: originProjectIdType,
    rawOriginProjectIdHex: originProjectIdHex,
    decodedOriginProjectId: originProjectId ?? undefined,
    rawProjectIdType: projectIdType,
    rawProjectIdHex: projectIdHex,
    decodedProjectId: projectId ?? undefined,
    diagnostic: {
      table: "sim_memory_records",
      rowId,
      recordId: recordId ?? malformedRecordIdFallback(recordIdType, recordIdHex),
      revision: validRevision,
      ...(validRevision === null && revisionText !== null ? { rawRevision: revisionText } : {}),
      ...(validRevision === null ? { revisionStorageType: revisionType } : {}),
      ...(recordIdMalformed ? { recordIdStorageType: recordIdType } : {}),
      ...(lessonIdMalformed ? { lessonIdStorageType: lessonIdType } : {}),
      ...(originProjectIdMalformed ? { originProjectIdStorageType: originProjectIdType } : {}),
      ...(projectIdMalformed ? { projectIdStorageType: projectIdType } : {}),
      ...(supersedesIdMalformed ? { supersedesIdStorageType: supersedesIdType } : {}),
      ...(contentHashMalformed ? { contentHashStorageType: contentHashType } : {}),
      ...(lastRequestIdMalformed ? { lastRequestIdStorageType: lastRequestIdType } : {}),
      reasons,
    },
  };
}

function inspectStoredInjectionRow(raw: unknown): InjectionRowInspection {
  const obj = asRawRowObject(raw);
  if (obj === null) {
    return {
      ok: false,
      rowId: "-1",
      rawThreadIdType: "unknown",
      rawThreadIdHex: null,
      rawRunIdType: "unknown",
      rawRunIdHex: null,
      rawProviderType: "unknown",
      rawProviderHex: null,
      rawModelType: "unknown",
      rawModelHex: null,
      rawRecordIdType: "unknown",
      rawRecordIdHex: null,
      decodedRecordId: undefined,
      decodedThreadId: undefined,
      decodedRunId: undefined,
      diagnostic: {
        table: "sim_memory_injections",
        rowId: "-1",
        recordId: "<malformed:row>",
        revision: null,
        providerStorageType: "unknown",
        modelStorageType: "unknown",
        reasons: ["invalid_injection_row"],
      },
    };
  }
  const rowId = readRawRowId(obj);
  const threadIdType = readRawString(obj, "threadIdType");
  const threadIdHex = readRawNullableString(obj, "threadIdHex");
  const runIdType = readRawString(obj, "runIdType");
  const runIdHex = readRawNullableString(obj, "runIdHex");
  const providerType = readRawString(obj, "providerType");
  const providerHex = readRawNullableString(obj, "providerHex");
  const modelType = readRawString(obj, "modelType");
  const modelHex = readRawNullableString(obj, "modelHex");
  const recordIdType = readRawString(obj, "recordIdType");
  const recordIdHex = readRawNullableString(obj, "recordIdHex");
  const revisionType = readRawString(obj, "revisionType");
  const revisionRaw = readRawNullableNumber(obj, "revision");
  const revisionText = readRawNullableString(obj, "revisionText");
  const injectedAt = obj.injectedAt;

  const reasons: SimMemoryMalformedIdentityReason[] = [];

  let validRevision: number | null = null;
  if (revisionType === "integer" && revisionRaw !== null && isPositiveInteger(revisionRaw)) {
    validRevision = revisionRaw;
  } else {
    reasons.push("invalid_revision");
  }

  let recordId: string | undefined = undefined;
  let rawRecordIdType: "text" | "blob" | null = null;
  let rawRecordIdHex: string | null = null;
  let recordIdMalformed = false;
  const decodedRecord = decodeStoredUnicodeField(recordIdType, recordIdHex);
  if (!decodedRecord.ok) {
    recordIdMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedRecord.kind,
      "non_text_record_id",
      "invalid_utf8_record_id",
      "invalid_encoded_record_id",
    );
  } else {
    recordId = decodedRecord.value;
    rawRecordIdType = decodedRecord.storageType;
    rawRecordIdHex = decodedRecord.hex;
  }

  let threadId: ThreadId | undefined = undefined;
  let rawThreadIdType: "text" | "blob" | null = null;
  let rawThreadIdHex: string | null = null;
  let threadIdMalformed = false;
  const decodedThread = decodeStoredUnicodeField(threadIdType, threadIdHex);
  if (!decodedThread.ok) {
    threadIdMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedThread.kind,
      "non_text_thread_id",
      "invalid_utf8_thread_id",
      "invalid_encoded_thread_id",
    );
  } else {
    rawThreadIdType = decodedThread.storageType;
    rawThreadIdHex = decodedThread.hex;
    const threadOpt = decodeThreadIdOption(decodedThread.value);
    if (Option.isNone(threadOpt)) {
      threadIdMalformed = true;
      reasons.push("invalid_thread_id");
    } else {
      threadId = threadOpt.value;
    }
  }

  let runId: RunId | undefined = undefined;
  let rawRunIdType: "text" | "blob" | null = null;
  let rawRunIdHex: string | null = null;
  let runIdMalformed = false;
  const decodedRun = decodeStoredUnicodeField(runIdType, runIdHex);
  if (!decodedRun.ok) {
    runIdMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedRun.kind,
      "non_text_run_id",
      "invalid_utf8_run_id",
      "invalid_encoded_run_id",
    );
  } else {
    rawRunIdType = decodedRun.storageType;
    rawRunIdHex = decodedRun.hex;
    const runOpt = decodeRunIdOption(decodedRun.value);
    if (Option.isNone(runOpt)) {
      runIdMalformed = true;
      reasons.push("invalid_run_id");
    } else {
      runId = runOpt.value;
    }
  }

  let providerInstanceId: ProviderInstanceId | undefined = undefined;
  let providerInstanceKey = "";
  let rawProviderType: "text" | "blob" | null = null;
  let rawProviderHex: string | null = null;
  const decodedProvider = decodeStoredUnicodeField(providerType, providerHex);
  if (!decodedProvider.ok) {
    pushDecodeFailureReason(
      reasons,
      decodedProvider.kind,
      "non_text_provider_instance_id",
      "invalid_utf8_provider_instance_id",
      "invalid_encoded_provider_instance_id",
    );
  } else {
    rawProviderType = decodedProvider.storageType;
    rawProviderHex = decodedProvider.hex;
    if (decodedProvider.value.length > 0) {
      const providerOpt = decodeProviderInstanceIdOption(decodedProvider.value);
      if (Option.isNone(providerOpt)) {
        reasons.push("invalid_provider_instance_id");
      } else {
        providerInstanceId = providerOpt.value;
        providerInstanceKey = providerOpt.value;
      }
    }
  }

  let canonicalModel: string | null = null;
  let rawModelType: "text" | "blob" | null = null;
  let rawModelHex: string | null = null;
  const decodedModel = decodeStoredUnicodeField(modelType, modelHex);
  if (!decodedModel.ok) {
    pushDecodeFailureReason(
      reasons,
      decodedModel.kind,
      "non_text_model",
      "invalid_utf8_model",
      "invalid_encoded_model",
    );
  } else {
    rawModelType = decodedModel.storageType;
    rawModelHex = decodedModel.hex;
    const modelOpt = decodeSimMemoryModelOption(decodedModel.value);
    if (Option.isNone(modelOpt)) {
      reasons.push("invalid_model");
    } else {
      canonicalModel = modelOpt.value;
    }
  }

  if (typeof injectedAt !== "string") {
    reasons.push("invalid_injection_row");
  }

  if (
    reasons.length === 0 &&
    validRevision !== null &&
    recordId !== undefined &&
    rawRecordIdType !== null &&
    rawRecordIdHex !== null &&
    threadId !== undefined &&
    rawThreadIdType !== null &&
    rawThreadIdHex !== null &&
    runId !== undefined &&
    rawRunIdType !== null &&
    rawRunIdHex !== null &&
    rawProviderType !== null &&
    rawProviderHex !== null &&
    rawModelType !== null &&
    rawModelHex !== null &&
    canonicalModel !== null &&
    typeof injectedAt === "string"
  ) {
    return {
      ok: true,
      entry: {
        rowId,
        threadId,
        storedThreadId: encodeUnicodeIdentityForStorage(threadId),
        rawThreadIdType,
        rawThreadIdHex,
        runId,
        storedRunId: encodeUnicodeIdentityForStorage(runId),
        rawRunIdType,
        rawRunIdHex,
        recordId,
        storedRecordId: encodeUnicodeIdentityForStorage(recordId),
        rawRecordIdType,
        rawRecordIdHex,
        revision: validRevision,
        identity: {
          providerInstanceId,
          providerInstanceKey,
          storedProvider: encodeUnicodeIdentityForStorage(providerInstanceKey),
          model: canonicalModel,
          storedModel: encodeUnicodeIdentityForStorage(canonicalModel),
        },
        rawProviderType,
        rawProviderHex,
        rawModelType,
        rawModelHex,
        injectedAt,
        orderKey: tryInstantOrderKey(injectedAt),
      },
    };
  }

  return {
    ok: false,
    rowId,
    rawThreadIdType: threadIdType,
    rawThreadIdHex: threadIdHex,
    rawRunIdType: runIdType,
    rawRunIdHex: runIdHex,
    rawProviderType: providerType,
    rawProviderHex: providerHex,
    rawModelType: modelType,
    rawModelHex: modelHex,
    rawRecordIdType: recordIdType,
    rawRecordIdHex: recordIdHex,
    decodedRecordId: recordId,
    decodedThreadId: threadId,
    decodedRunId: runId,
    diagnostic: {
      table: "sim_memory_injections",
      rowId,
      recordId: recordId ?? malformedRecordIdFallback(recordIdType, recordIdHex),
      revision: validRevision,
      ...(validRevision === null && revisionText !== null ? { rawRevision: revisionText } : {}),
      ...(validRevision === null ? { revisionStorageType: revisionType } : {}),
      ...(recordIdMalformed ? { recordIdStorageType: recordIdType } : {}),
      ...(threadId === undefined ? {} : { threadId }),
      ...(threadIdMalformed ? { threadIdStorageType: threadIdType } : {}),
      ...(runId === undefined ? {} : { runId }),
      ...(runIdMalformed ? { runIdStorageType: runIdType } : {}),
      providerStorageType: providerType,
      modelStorageType: modelType,
      reasons,
    },
  };
}

function inspectStoredOutcomeRow(raw: unknown): OutcomeRowInspection {
  const obj = asRawRowObject(raw);
  if (obj === null) {
    return {
      ok: false,
      rowId: "-1",
      revision: null,
      rawRecordIdType: "unknown",
      rawRecordIdHex: null,
      rawProviderType: "unknown",
      rawProviderHex: null,
      rawModelType: "unknown",
      rawModelHex: null,
      rawEvidenceKeyType: "unknown",
      rawEvidenceKeyHex: null,
      diagnostic: {
        table: "sim_memory_model_outcomes",
        rowId: "-1",
        recordId: "<malformed:row>",
        revision: null,
        providerStorageType: "unknown",
        modelStorageType: "unknown",
        reasons: ["invalid_outcome_row"],
      },
    };
  }
  const rowId = readRawRowId(obj);
  const recordIdType = readRawString(obj, "recordIdType");
  const recordIdHex = readRawNullableString(obj, "recordIdHex");
  const revisionType = readRawString(obj, "revisionType");
  const revisionRaw = readRawNullableNumber(obj, "revision");
  const revisionText = readRawNullableString(obj, "revisionText");
  const providerType = readRawString(obj, "providerType");
  const providerHex = readRawNullableString(obj, "providerHex");
  const modelType = readRawString(obj, "modelType");
  const modelHex = readRawNullableString(obj, "modelHex");
  const evidenceKeyType = readRawString(obj, "evidenceKeyType");
  const evidenceKeyHex = readRawNullableString(obj, "evidenceKeyHex");
  const threadIdType = readRawString(obj, "threadIdType");
  const threadIdHex = readRawNullableString(obj, "threadIdHex");
  const runIdType = readRawString(obj, "runIdType");
  const runIdHex = readRawNullableString(obj, "runIdHex");
  const summaryType = readRawString(obj, "summaryType");
  const summaryHex = readRawNullableString(obj, "summaryHex");
  const sourceOpt = decodeOutcomeSourceOption(obj.source);
  const resultOpt = decodeObservationResultOption(obj.result);
  const observedAt = obj.observedAt;

  const reasons: SimMemoryMalformedIdentityReason[] = [];

  let validRevision: number | null = null;
  if (revisionType === "integer" && revisionRaw !== null && isPositiveInteger(revisionRaw)) {
    validRevision = revisionRaw;
  } else {
    reasons.push("invalid_revision");
  }

  let recordId: string | undefined = undefined;
  let rawRecordIdType: "text" | "blob" | null = null;
  let rawRecordIdHex: string | null = null;
  let recordIdMalformed = false;
  const decodedRecord = decodeStoredUnicodeField(recordIdType, recordIdHex);
  if (!decodedRecord.ok) {
    recordIdMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedRecord.kind,
      "non_text_record_id",
      "invalid_utf8_record_id",
      "invalid_encoded_record_id",
    );
  } else {
    recordId = decodedRecord.value;
    rawRecordIdType = decodedRecord.storageType;
    rawRecordIdHex = decodedRecord.hex;
  }

  let providerInstanceId: ProviderInstanceId | undefined = undefined;
  let providerInstanceKey = "";
  let rawProviderType: "text" | "blob" | null = null;
  let rawProviderHex: string | null = null;
  const decodedProvider = decodeStoredUnicodeField(providerType, providerHex, true);
  if (!decodedProvider.ok) {
    pushDecodeFailureReason(
      reasons,
      decodedProvider.kind,
      "non_text_provider_instance_id",
      "invalid_utf8_provider_instance_id",
      "invalid_encoded_provider_instance_id",
    );
  } else {
    rawProviderType = decodedProvider.storageType;
    rawProviderHex = decodedProvider.hex;
    if (decodedProvider.value.trim().length > 0) {
      const providerOpt = decodeProviderInstanceIdOption(decodedProvider.value);
      if (Option.isNone(providerOpt)) {
        reasons.push("invalid_provider_instance_id");
      } else {
        providerInstanceId = providerOpt.value;
        providerInstanceKey = providerOpt.value;
      }
    }
  }

  let canonicalModel: string | null = null;
  let rawModelType: "text" | "blob" | null = null;
  let rawModelHex: string | null = null;
  const decodedModel = decodeStoredUnicodeField(modelType, modelHex, true);
  if (!decodedModel.ok) {
    pushDecodeFailureReason(
      reasons,
      decodedModel.kind,
      "non_text_model",
      "invalid_utf8_model",
      "invalid_encoded_model",
    );
  } else {
    rawModelType = decodedModel.storageType;
    rawModelHex = decodedModel.hex;
    const modelOpt = decodeSimMemoryModelOption(decodedModel.value);
    if (Option.isNone(modelOpt)) {
      reasons.push("invalid_model");
    } else {
      canonicalModel = modelOpt.value;
    }
  }

  let canonicalEvidenceKey: string | undefined = undefined;
  let rawEvidenceKeyType: "text" | "blob" | null = null;
  let rawEvidenceKeyHex: string | null = null;
  const decodedEvidence = decodeStoredUnicodeField(evidenceKeyType, evidenceKeyHex, true);
  if (!decodedEvidence.ok) {
    pushDecodeFailureReason(
      reasons,
      decodedEvidence.kind,
      "non_text_evidence_key",
      "invalid_utf8_evidence_key",
      "invalid_encoded_evidence_key",
    );
  } else {
    rawEvidenceKeyType = decodedEvidence.storageType;
    rawEvidenceKeyHex = decodedEvidence.hex;
    const evidenceOpt = decodeEvidenceKeyOption(decodedEvidence.value);
    if (Option.isNone(evidenceOpt)) {
      reasons.push("invalid_evidence_key");
    } else {
      canonicalEvidenceKey = evidenceOpt.value;
    }
  }

  let threadId: ThreadId | null = null;
  let threadIdMalformed = false;
  if (threadIdType !== "null") {
    const decodedThread = decodeStoredUnicodeField(threadIdType, threadIdHex);
    if (!decodedThread.ok) {
      threadIdMalformed = true;
      pushDecodeFailureReason(
        reasons,
        decodedThread.kind,
        "non_text_thread_id",
        "invalid_utf8_thread_id",
        "invalid_encoded_thread_id",
      );
    } else {
      const threadOpt = decodeThreadIdOption(decodedThread.value);
      if (Option.isNone(threadOpt)) {
        threadIdMalformed = true;
        reasons.push("invalid_thread_id");
      } else {
        threadId = threadOpt.value;
      }
    }
  }

  let runId: RunId | null = null;
  let runIdMalformed = false;
  if (runIdType !== "null") {
    const decodedRun = decodeStoredUnicodeField(runIdType, runIdHex);
    if (!decodedRun.ok) {
      runIdMalformed = true;
      pushDecodeFailureReason(
        reasons,
        decodedRun.kind,
        "non_text_run_id",
        "invalid_utf8_run_id",
        "invalid_encoded_run_id",
      );
    } else {
      const runOpt = decodeRunIdOption(decodedRun.value);
      if (Option.isNone(runOpt)) {
        runIdMalformed = true;
        reasons.push("invalid_run_id");
      } else {
        runId = runOpt.value;
      }
    }
  }

  let summary: string | undefined = undefined;
  let rawSummaryType: "text" | "blob" | null = null;
  let rawSummaryHex: string | null = null;
  let summaryMalformed = false;
  const decodedSummary = decodeStoredUnicodeField(summaryType, summaryHex);
  if (!decodedSummary.ok) {
    summaryMalformed = true;
    pushDecodeFailureReason(
      reasons,
      decodedSummary.kind,
      "non_text_summary",
      "invalid_utf8_summary",
      "invalid_encoded_summary",
    );
  } else {
    summary = decodedSummary.value;
    rawSummaryType = decodedSummary.storageType;
    rawSummaryHex = decodedSummary.hex;
  }

  if (
    Option.isNone(sourceOpt) ||
    Option.isNone(resultOpt) ||
    typeof observedAt !== "string" ||
    (threadIdType === "null") !== (runIdType === "null")
  ) {
    reasons.push("invalid_outcome_row");
  }

  if (
    reasons.length === 0 &&
    validRevision !== null &&
    recordId !== undefined &&
    rawRecordIdType !== null &&
    rawRecordIdHex !== null &&
    rawProviderType !== null &&
    rawProviderHex !== null &&
    rawModelType !== null &&
    rawModelHex !== null &&
    canonicalModel !== null &&
    canonicalEvidenceKey !== undefined &&
    rawEvidenceKeyType !== null &&
    rawEvidenceKeyHex !== null &&
    summary !== undefined &&
    rawSummaryType !== null &&
    rawSummaryHex !== null &&
    Option.isSome(sourceOpt) &&
    Option.isSome(resultOpt) &&
    typeof observedAt === "string"
  ) {
    return {
      ok: true,
      entry: {
        rowId,
        recordId,
        storedRecordId: encodeUnicodeIdentityForStorage(recordId),
        rawRecordIdType,
        rawRecordIdHex,
        revision: validRevision,
        identity: {
          providerInstanceId,
          providerInstanceKey,
          storedProvider: encodeUnicodeIdentityForStorage(providerInstanceKey),
          model: canonicalModel,
          storedModel: encodeUnicodeIdentityForStorage(canonicalModel),
        },
        evidenceKey: canonicalEvidenceKey,
        storedEvidenceKey: encodeUnicodeIdentityForStorage(canonicalEvidenceKey),
        rawProviderType,
        rawProviderHex,
        rawModelType,
        rawModelHex,
        rawEvidenceKeyType,
        rawEvidenceKeyHex,
        threadId,
        storedThreadId: threadId === null ? null : encodeUnicodeIdentityForStorage(threadId),
        rawThreadIdType: threadIdType,
        rawThreadIdHex: threadIdHex,
        runId,
        storedRunId: runId === null ? null : encodeUnicodeIdentityForStorage(runId),
        rawRunIdType: runIdType,
        rawRunIdHex: runIdHex,
        source: sourceOpt.value,
        result: resultOpt.value,
        summary,
        storedSummary: encodeUnicodeIdentityForStorage(summary),
        rawSummaryType,
        rawSummaryHex,
        observedAt,
        orderKey: tryInstantOrderKey(observedAt),
      },
    };
  }

  return {
    ok: false,
    rowId,
    revision: validRevision,
    rawRecordIdType: recordIdType,
    rawRecordIdHex: recordIdHex,
    rawProviderType: providerType,
    rawProviderHex: providerHex,
    rawModelType: modelType,
    rawModelHex: modelHex,
    rawEvidenceKeyType: evidenceKeyType,
    rawEvidenceKeyHex: evidenceKeyHex,
    diagnostic: {
      table: "sim_memory_model_outcomes",
      rowId,
      recordId: recordId ?? malformedRecordIdFallback(recordIdType, recordIdHex),
      revision: validRevision,
      ...(validRevision === null && revisionText !== null ? { rawRevision: revisionText } : {}),
      ...(validRevision === null ? { revisionStorageType: revisionType } : {}),
      ...(recordIdMalformed ? { recordIdStorageType: recordIdType } : {}),
      ...(canonicalEvidenceKey === undefined ? {} : { evidenceKey: canonicalEvidenceKey }),
      evidenceKeyStorageType: evidenceKeyType,
      ...(summaryMalformed ? { summaryStorageType: summaryType } : {}),
      ...(threadId === null ? {} : { threadId }),
      ...(threadIdMalformed ? { threadIdStorageType: threadIdType } : {}),
      ...(runId === null ? {} : { runId }),
      ...(runIdMalformed ? { runIdStorageType: runIdType } : {}),
      providerStorageType: providerType,
      modelStorageType: modelType,
      reasons,
    },
  };
}

function normalizeDiagnostics(
  diagnostics: ReadonlyArray<SimMemoryRejectedRowDiagnostic>,
): ReadonlyArray<SimMemoryRejectedRowDiagnostic> {
  if (diagnostics.length === 0) return [];
  const byRow = new Map<string, SimMemoryRejectedRowDiagnostic>();
  for (const diag of diagnostics) {
    byRow.set(frameKey(diag.table, diag.rowId), diag);
  }
  return [...byRow.values()].toSorted((a, b) => {
    const tableCmp = compareUtf8Binary(a.table, b.table);
    if (tableCmp !== 0) return tableCmp;
    const recCmp = compareUtf8Binary(a.recordId, b.recordId);
    if (recCmp !== 0) return recCmp;
    if (a.revision !== b.revision) {
      if (a.revision === null) return -1;
      if (b.revision === null) return 1;
      return a.revision - b.revision;
    }
    const rawRevCmp = compareUtf8Binary(a.rawRevision ?? "", b.rawRevision ?? "");
    if (rawRevCmp !== 0) return rawRevCmp;
    return compareRowId(a.rowId, b.rowId);
  });
}

const emitRejectedIdentityDiagnostics = Effect.fnUntraced(function* (
  operation: string,
  diagnostics: ReadonlyArray<SimMemoryRejectedRowDiagnostic>,
) {
  if (diagnostics.length === 0) return;
  yield* Effect.logWarning("Skipped SIM memory rows with malformed stored identity", {
    operation,
    rejectedCount: diagnostics.length,
    diagnostics,
  });
});

function outcomeVerdictTier(result: SimMemoryObservationResult): number {
  if (result === "pass" || result === "fail") return 3;
  if (result === "retry") return 2;
  return 1;
}

function outcomeSourceAuthority(source: SimMemoryOutcomeSource): number {
  if (source === "manual") return 4;
  if (source === "verify" || source === "review") return 3;
  if (source === "receipt") return 2;
  return 1;
}

function outcomeResultTiebreak(result: SimMemoryObservationResult): number {
  if (result === "fail") return 4;
  if (result === "pass") return 3;
  if (result === "retry") return 2;
  return 1;
}

function outcomeSourceTiebreak(source: SimMemoryOutcomeSource): number {
  if (source === "manual") return 5;
  if (source === "verify") return 4;
  if (source === "review") return 3;
  if (source === "receipt") return 2;
  return 1;
}

function isInjectionStorageCanonical(entry: ReconciledInjectionRow): boolean {
  return (
    matchesExactStoredValue(entry.rawThreadIdType, entry.rawThreadIdHex, entry.storedThreadId) &&
    matchesExactStoredValue(entry.rawRunIdType, entry.rawRunIdHex, entry.storedRunId) &&
    matchesExactStoredValue(
      entry.rawProviderType,
      entry.rawProviderHex,
      entry.identity.storedProvider,
    ) &&
    matchesExactStoredValue(entry.rawModelType, entry.rawModelHex, entry.identity.storedModel) &&
    matchesExactStoredValue(entry.rawRecordIdType, entry.rawRecordIdHex, entry.storedRecordId)
  );
}

function isOutcomeStorageCanonical(entry: ReconciledOutcomeRow): boolean {
  return (
    matchesExactStoredValue(entry.rawRecordIdType, entry.rawRecordIdHex, entry.storedRecordId) &&
    matchesExactStoredValue(
      entry.rawProviderType,
      entry.rawProviderHex,
      entry.identity.storedProvider,
    ) &&
    matchesExactStoredValue(entry.rawModelType, entry.rawModelHex, entry.identity.storedModel) &&
    matchesExactStoredValue(
      entry.rawEvidenceKeyType,
      entry.rawEvidenceKeyHex,
      entry.storedEvidenceKey,
    ) &&
    matchesExactOptionalStoredValue(
      entry.rawThreadIdType,
      entry.rawThreadIdHex,
      entry.storedThreadId,
    ) &&
    matchesExactOptionalStoredValue(entry.rawRunIdType, entry.rawRunIdHex, entry.storedRunId) &&
    matchesExactStoredValue(entry.rawSummaryType, entry.rawSummaryHex, entry.storedSummary)
  );
}

// Returns < 0 when `a` beats `b` for colliding canonical (originProjectId, lessonId) records.
function compareOriginProjectRecordWinner(
  a: ReconciledRecordRow,
  b: ReconciledRecordRow,
  storedOriginProjectId: StoredUnicodeValue,
): number {
  const aCanonical = matchesExactStoredValue(
    a.rawOriginProjectIdType,
    a.rawOriginProjectIdHex,
    storedOriginProjectId,
  )
    ? 1
    : 0;
  const bCanonical = matchesExactStoredValue(
    b.rawOriginProjectIdType,
    b.rawOriginProjectIdHex,
    storedOriginProjectId,
  )
    ? 1
    : 0;
  if (aCanonical !== bCanonical) return bCanonical - aCanonical;
  if (a.record.revision !== b.record.revision) return b.record.revision - a.record.revision;
  const instantCmp = compareUtf8Binary(b.orderKey, a.orderKey);
  if (instantCmp !== 0) return instantCmp;
  const recCmp = compareUtf8Binary(a.record.recordId, b.record.recordId);
  if (recCmp !== 0) return recCmp;
  return compareRowId(a.rowId, b.rowId);
}

function buildDuplicateOriginDiagnostic(
  entry: ReconciledRecordRow,
): SimMemoryRejectedRowDiagnostic {
  return {
    table: "sim_memory_records",
    rowId: entry.rowId,
    recordId: entry.record.recordId,
    revision: entry.record.revision,
    originProjectIdStorageType: entry.rawOriginProjectIdType,
    reasons: ["duplicate_origin_project_lesson"],
  };
}

function isValidOptionalJson(value: unknown): boolean {
  return value === null || (typeof value === "string" && isValidJsonText(value));
}

function isValidJsonText(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

// Escape literal lone UTF-16 surrogates in valid JSON strings to \uXXXX so SQLite TEXT binding
// never mangles them to U+FFFD while preserving json_valid(...) and exact JSON.parse round-trips.
function escapeLoneSurrogatesInValidJson(value: string): string {
  if (!hasUnpairedSurrogate(value) || !isValidJsonText(value)) {
    return value;
  }
  let out = "";
  let lastFlush = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(lastFlush, i);
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      lastFlush = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(lastFlush, i);
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      lastFlush = i + 1;
    }
  }
  return lastFlush === 0 ? value : out + value.slice(lastFlush);
}

function normalizeOptionalJsonForStorage(value: string | null): string | null {
  return value === null ? null : escapeLoneSurrogatesInValidJson(value);
}

function normalizeExpectedPendingJson(value: string | null | undefined): string | null | undefined {
  return typeof value === "string" ? escapeLoneSurrogatesInValidJson(value) : value;
}

// Returns < 0 when `a` beats `b`; highest stored revision always wins colliding exposures.
function compareInjectionWinner(a: ReconciledInjectionRow, b: ReconciledInjectionRow): number {
  if (a.revision !== b.revision) return b.revision - a.revision;
  const aValid = a.orderKey.length > 0;
  const bValid = b.orderKey.length > 0;
  if (aValid !== bValid) return aValid ? -1 : 1;
  const keyCmp = compareUtf8Binary(a.orderKey, b.orderKey);
  if (keyCmp !== 0) return keyCmp;
  const aCanonical = isInjectionStorageCanonical(a) ? 1 : 0;
  const bCanonical = isInjectionStorageCanonical(b) ? 1 : 0;
  if (aCanonical !== bCanonical) return bCanonical - aCanonical;
  const rowCmp = compareRowId(a.rowId, b.rowId);
  if (rowCmp !== 0) return rowCmp;
  const threadCmp = compareUtf8Binary(a.rawThreadIdHex, b.rawThreadIdHex);
  if (threadCmp !== 0) return threadCmp;
  const runCmp = compareUtf8Binary(a.rawRunIdHex, b.rawRunIdHex);
  if (runCmp !== 0) return runCmp;
  const provCmp = compareUtf8Binary(a.rawProviderHex, b.rawProviderHex);
  if (provCmp !== 0) return provCmp;
  const modelCmp = compareUtf8Binary(a.rawModelHex, b.rawModelHex);
  if (modelCmp !== 0) return modelCmp;
  return compareUtf8Binary(a.rawRecordIdHex, b.rawRecordIdHex);
}

// Core 9-tuple arrival-order-independent precedence:
// 0) valid instant > malformed stored timestamp, 1) verdict tier, 2) source authority,
// 3) normalized UTC instant, 4) fail > pass, 5) verify > review, 6) summary / thread / run tie-break.
function compareOutcomePrecedence9Tuple(a: ReconciledOutcomeRow, b: ReconciledOutcomeRow): number {
  const aValid = a.orderKey.length > 0 ? 1 : 0;
  const bValid = b.orderKey.length > 0 ? 1 : 0;
  if (aValid !== bValid) return aValid - bValid;
  const verdictCmp = outcomeVerdictTier(a.result) - outcomeVerdictTier(b.result);
  if (verdictCmp !== 0) return verdictCmp;
  const sourceAuthCmp = outcomeSourceAuthority(a.source) - outcomeSourceAuthority(b.source);
  if (sourceAuthCmp !== 0) return sourceAuthCmp;
  const instantCmp = compareUtf8Binary(a.orderKey, b.orderKey);
  if (instantCmp !== 0) return instantCmp;
  const resultCmp = outcomeResultTiebreak(a.result) - outcomeResultTiebreak(b.result);
  if (resultCmp !== 0) return resultCmp;
  const sourceTieCmp = outcomeSourceTiebreak(a.source) - outcomeSourceTiebreak(b.source);
  if (sourceTieCmp !== 0) return sourceTieCmp;
  const summaryCmp = compareUtf8Binary(a.summary, b.summary);
  if (summaryCmp !== 0) return summaryCmp;
  const threadCmp = compareUtf8Binary(a.threadId ?? "", b.threadId ?? "");
  if (threadCmp !== 0) return threadCmp;
  return compareUtf8Binary(a.runId ?? "", b.runId ?? "");
}

// Total-order tie-breaker for colliding stored outcome rows; returns > 0 when `a` beats `b`.
function compareOutcomePrecedence(a: ReconciledOutcomeRow, b: ReconciledOutcomeRow): number {
  const tupleCmp = compareOutcomePrecedence9Tuple(a, b);
  if (tupleCmp !== 0) return tupleCmp;
  const aCanonical = isOutcomeStorageCanonical(a) ? 1 : 0;
  const bCanonical = isOutcomeStorageCanonical(b) ? 1 : 0;
  if (aCanonical !== bCanonical) return aCanonical - bCanonical;
  const obsCmp = compareUtf8Binary(a.observedAt, b.observedAt);
  if (obsCmp !== 0) return obsCmp;
  const provCmp = compareUtf8Binary(a.rawProviderHex, b.rawProviderHex);
  if (provCmp !== 0) return provCmp;
  const modelCmp = compareUtf8Binary(a.rawModelHex, b.rawModelHex);
  if (modelCmp !== 0) return modelCmp;
  const evCmp = compareUtf8Binary(a.rawEvidenceKeyHex, b.rawEvidenceKeyHex);
  if (evCmp !== 0) return evCmp;
  return compareRowId(a.rowId, b.rowId);
}

// Returns > 0 when `a` is newer/higher than `b` for latest-observation / latest-verdict selection.
function compareOutcomeRecency(a: ReconciledOutcomeRow, b: ReconciledOutcomeRow): number {
  const keyCmp = compareUtf8Binary(a.orderKey, b.orderKey);
  if (keyCmp !== 0) return keyCmp;
  return compareUtf8Binary(a.evidenceKey, b.evidenceKey);
}

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): SimMemoryRepositoryError => {
    if (isPersistenceSqlError(cause) || isPersistenceDecodeError(cause)) {
      return cause;
    }
    return Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : toPersistenceSqlError(sqlOperation)(cause);
  };
}

function deriveTransferStatus(
  latestVerdict: "pass" | "fail" | null,
  hasEarlierFail: boolean,
): SimTransferStatus {
  if (latestVerdict === "fail") return "regressed";
  if (latestVerdict === "pass") return hasEarlierFail ? "adapted" : "confirmed";
  return "untested";
}

const normalizeProjectId = Effect.fnUntraced(function* (projectId: ProjectId, operation: string) {
  return yield* decodeProjectId(projectId).pipe(
    Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
  );
});

const normalizeOptionalProjectId = Effect.fnUntraced(function* (
  projectId: ProjectId | null,
  operation: string,
) {
  if (projectId === null) return null;
  return yield* normalizeProjectId(projectId, operation);
});

const normalizeThreadId = Effect.fnUntraced(function* (threadId: ThreadId, operation: string) {
  return yield* decodeThreadId(threadId).pipe(
    Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
  );
});

const normalizeOptionalThreadId = Effect.fnUntraced(function* (
  threadId: ThreadId | null,
  operation: string,
) {
  if (threadId === null) return null;
  return yield* normalizeThreadId(threadId, operation);
});

const normalizeRunId = Effect.fnUntraced(function* (runId: RunId, operation: string) {
  return yield* decodeRunId(runId).pipe(
    Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
  );
});

const normalizeOptionalRunId = Effect.fnUntraced(function* (
  runId: RunId | null,
  operation: string,
) {
  if (runId === null) return null;
  return yield* normalizeRunId(runId, operation);
});

const normalizeModel = Effect.fnUntraced(function* (model: string, operation: string) {
  return yield* decodeSimMemoryModel(model).pipe(
    Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
  );
});

const normalizeEvidenceKey = Effect.fnUntraced(function* (evidenceKey: string, operation: string) {
  return yield* decodeEvidenceKey(evidenceKey).pipe(
    Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
  );
});

const normalizeOptionalProviderInstanceId = Effect.fnUntraced(function* (
  providerInstanceId: ProviderInstanceId | undefined,
  operation: string,
) {
  if (providerInstanceId === undefined) return undefined;
  return yield* decodeProviderInstanceId(providerInstanceId).pipe(
    Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
  );
});

function toCanonicalInjectionRow(entry: ReconciledInjectionRow): SimMemoryInjectionRow {
  return {
    threadId: entry.threadId,
    runId: entry.runId,
    ...(entry.identity.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: entry.identity.providerInstanceId }),
    model: entry.identity.model,
    recordId: entry.recordId,
    revision: entry.revision,
    injectedAt: entry.injectedAt,
  };
}

function toCanonicalOutcomeRow(entry: ReconciledOutcomeRow): SimMemoryOutcomeRow {
  return {
    recordId: entry.recordId,
    revision: entry.revision,
    ...(entry.identity.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: entry.identity.providerInstanceId }),
    model: entry.identity.model,
    evidenceKey: entry.evidenceKey,
    threadId: entry.threadId,
    runId: entry.runId,
    source: entry.source,
    result: entry.result,
    summary: entry.summary,
    observedAt: entry.observedAt,
  };
}

const decodeSingleStoredRecordRow = Effect.fnUntraced(function* (raw: unknown) {
  const inspection = inspectStoredRecordRow(raw);
  if (!inspection.ok) {
    return yield* new PersistenceDecodeError({
      operation: "SimMemoryRecordRow",
      issue: `Malformed stored record ${inspection.diagnostic.recordId} (${inspection.diagnostic.reasons.join(",")})`,
    });
  }
  return inspection.record;
});

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/;
const LEGACY_ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))? ?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/;

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function parseNormalizedIsoDateTimeUtc(
  value: string,
  pattern: RegExp,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  const match = pattern.exec(value);
  if (match === null) {
    return { ok: false, reason: `Invalid ISO-8601 timestamp with timezone: ${value}` };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const offsetSign = match[9];
  const offsetHours = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinutes = match[11] === undefined ? 0 : Number(match[11]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInUtcMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    return { ok: false, reason: `Out-of-range ISO-8601 timestamp: ${value}` };
  }

  const offsetText = offsetSign === undefined ? "Z" : `${offsetSign}${match[10]}:${match[11]}`;
  const wholeSecondInput = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000${offsetText}`;
  const parsed = DateTime.make(wholeSecondInput);
  if (Option.isNone(parsed)) {
    return { ok: false, reason: `Unparseable ISO-8601 timestamp: ${value}` };
  }
  const normalizedYear = DateTime.getPartUtc(parsed.value, "year");
  if (normalizedYear < 0 || normalizedYear > 9999) {
    return { ok: false, reason: `Timestamp outside 4-digit UTC year range: ${value}` };
  }
  const utcWholeSecond = DateTime.formatIso(parsed.value).slice(0, 19);
  const significantFrac = fracRaw.replace(/0+$/, "");
  const canonicalFrac =
    significantFrac.length <= 3 ? significantFrac.padEnd(3, "0") : significantFrac;
  return { ok: true, value: `${utcWholeSecond}.${canonicalFrac}Z` };
}

function tryNormalizeIsoDateTimeUtc(value: string): string | null {
  const result = parseNormalizedIsoDateTimeUtc(value, LEGACY_ISO_DATETIME_PATTERN);
  return result.ok ? result.value : null;
}

function tryInstantOrderKey(value: string): string {
  const normalized = tryNormalizeIsoDateTimeUtc(value);
  if (normalized === null) return "";
  const withoutZ = normalized.slice(0, -1);
  const dotIndex = withoutZ.indexOf(".");
  if (dotIndex === -1) return withoutZ;
  const trimmedFrac = withoutZ.slice(dotIndex + 1).replace(/0+$/, "");
  return trimmedFrac.length > 0
    ? `${withoutZ.slice(0, dotIndex)}.${trimmedFrac}`
    : withoutZ.slice(0, dotIndex);
}

const normalizeIsoDateTimeUtc = Effect.fnUntraced(function* (
  value: IsoDateTime,
  operation: string,
) {
  const result = parseNormalizedIsoDateTimeUtc(value, ISO_DATETIME_PATTERN);
  if (!result.ok) {
    return yield* new PersistenceSqlError({
      operation,
      detail: result.reason,
    });
  }
  return result.value;
});

type InstantSqlColumn =
  | "excluded.observed_at"
  | "sim_memory_model_outcomes.observed_at"
  | "updated_at";

// Produces a Z-free UTC instant key ("YYYY-MM-DDTHH:MM:SS[.trimmedFrac]") for calendar-valid
// instants with explicit timezone (Z/z, ±HH:MM, ±HHMM, optional space before tz), or "" for
// malformed/calendar-invalid/embedded-NUL rows so they never outrank valid observations.
function sqlInstantOrderKey(column: InstantSqlColumn): Statement.Fragment {
  const base = `substr(${column}, 1, 10) || 'T' || substr(${column}, 12, 8)`;
  const validCalendarBase = [
    `typeof(${column}) = 'text'`,
    `instr(CAST(${column} AS BLOB), X'00') = 0`,
    `length(CAST(${column} AS BLOB)) = length(${column})`,
    `substr(${column}, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`,
    `substr(${column}, 11, 1) IN ('T', 't', ' ')`,
    `substr(${column}, 12, 8) GLOB '[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'`,
    `strftime('%Y-%m-%dT%H:%M:%S', ${base}) = ${base}`,
  ].join(" AND ");
  const validUtc4Digit = (expr: string) =>
    `${expr} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'`;
  const fracValid = (tailLenExpr: string) => {
    const midLen = `(length(${column}) - 19 - (${tailLenExpr}))`;
    return `(${midLen} = 0 OR (${midLen} >= 2 AND substr(${column}, 20, 1) = '.' AND substr(${column}, 21, ${midLen} - 1) NOT GLOB '*[^0-9]*'))`;
  };
  const fracSuffix = (tailLenExpr: string) => {
    const midLen = `(length(${column}) - 19 - (${tailLenExpr}))`;
    const trimmedFrac = `rtrim(substr(${column}, 21, ${midLen} - 1), '0')`;
    return `CASE WHEN ${midLen} >= 2 AND ${trimmedFrac} != '' THEN '.' || ${trimmedFrac} ELSE '' END`;
  };
  const zTailLen = `CASE WHEN substr(${column}, -2, 1) = ' ' THEN 2 ELSE 1 END`;
  const colonTailLen = `CASE WHEN substr(${column}, -7, 1) = ' ' THEN 7 ELSE 6 END`;
  const compactTailLen = `CASE WHEN substr(${column}, -6, 1) = ' ' THEN 6 ELSE 5 END`;
  const colonUtc = `strftime('%Y-%m-%dT%H:%M:%S', ${base}, (CASE WHEN substr(${column}, -6, 1) = '+' THEN '-' ELSE '+' END) || substr(${column}, -5, 2) || ' hours', (CASE WHEN substr(${column}, -6, 1) = '+' THEN '-' ELSE '+' END) || substr(${column}, -2, 2) || ' minutes')`;
  const compactUtc = `strftime('%Y-%m-%dT%H:%M:%S', ${base}, (CASE WHEN substr(${column}, -5, 1) = '+' THEN '-' ELSE '+' END) || substr(${column}, -4, 2) || ' hours', (CASE WHEN substr(${column}, -5, 1) = '+' THEN '-' ELSE '+' END) || substr(${column}, -2, 2) || ' minutes')`;
  return Statement.fragment([
    Statement.literal(`(CASE
      WHEN ${validCalendarBase}
        AND upper(substr(${column}, -1)) = 'Z'
        AND ${fracValid(zTailLen)}
      THEN ${base} || ${fracSuffix(zTailLen)}
      WHEN ${validCalendarBase}
        AND substr(${column}, -6, 1) IN ('+', '-')
        AND substr(${column}, -5) GLOB '[0-9][0-9]:[0-9][0-9]'
        AND CAST(substr(${column}, -5, 2) AS INTEGER) <= 23
        AND CAST(substr(${column}, -2, 2) AS INTEGER) <= 59
        AND ${fracValid(colonTailLen)}
        AND ${validUtc4Digit(colonUtc)}
      THEN ${colonUtc} || ${fracSuffix(colonTailLen)}
      WHEN ${validCalendarBase}
        AND substr(${column}, -5, 1) IN ('+', '-')
        AND substr(${column}, -4) GLOB '[0-9][0-9][0-9][0-9]'
        AND CAST(substr(${column}, -4, 2) AS INTEGER) <= 23
        AND CAST(substr(${column}, -2, 2) AS INTEGER) <= 59
        AND ${fracValid(compactTailLen)}
        AND ${validUtc4Digit(compactUtc)}
      THEN ${compactUtc} || ${fracSuffix(compactTailLen)}
      ELSE ''
    END)`),
  ]);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Enable node:sqlite BigInt mode across repository operations so oversized 64-bit rowids
  // never trigger ERR_OUT_OF_RANGE on lastInsertRowid or statement execution.
  const withSafeIntegers = Effect.provideService(SqlClient.SafeIntegers, true);
  const wrapSafe =
    <Args extends ReadonlyArray<unknown>, A, E, R>(fn: (...args: Args) => Effect.Effect<A, E, R>) =>
    (...args: Args): Effect.Effect<A, E, R> =>
      fn(...args).pipe(withSafeIntegers);

  // Internal helpers share their enclosing service method's span.
  const selectRecordByIdRaw = Effect.fnUntraced(function* (recordId: string) {
    const storedRecordId = encodeUnicodeIdentityForStorage(recordId);
    const rows = yield* sql`
      SELECT ${recordSelectColumns()}
      FROM sim_memory_records
      WHERE record_id = ${storedRecordId.value}
      LIMIT 1
    `;
    const first = rows[0];
    if (first === undefined) return Option.none<SimMemoryRecordRow>();
    return Option.some(yield* decodeSingleStoredRecordRow(first));
  });

  const selectReconciledRecordsByOriginProjectLessonRaw = Effect.fnUntraced(function* (
    originProjectId: ProjectId,
    lessonId: string,
  ) {
    const normalizedOriginProjectId = yield* normalizeProjectId(
      originProjectId,
      "SimMemoryRepository.getRecordByOriginProjectLesson.originProjectId",
    );
    const storedOriginProjectId = encodeUnicodeIdentityForStorage(normalizedOriginProjectId);
    const storedLessonId = encodeUnicodeIdentityForStorage(lessonId);
    const originIsText = storedOriginProjectId.storageType === "text" ? 1 : 0;
    const originIsBlob = storedOriginProjectId.storageType === "blob" ? 1 : 0;
    const rawRows = yield* sql`
      SELECT ${recordSelectColumns()}
      FROM sim_memory_records
      WHERE lesson_id = ${storedLessonId.value}
        AND origin_project_id IS NOT NULL
        AND (
          origin_project_id = ${storedOriginProjectId.value}
          OR (
            ${originIsText} = 1
            AND typeof(origin_project_id) = 'text'
            AND instr(CAST(origin_project_id AS BLOB), unhex(${storedOriginProjectId.hex})) > 0
          )
          OR (
            ${originIsBlob} = 1
            AND typeof(origin_project_id) = 'blob'
          )
        )
    `;
    const matches: ReconciledRecordRow[] = [];
    const diagnostics: SimMemoryRejectedRowDiagnostic[] = [];
    let rejectedExactOriginRowId: string | undefined;
    for (const rawRow of rawRows) {
      const inspection = inspectStoredRecordRow(rawRow);
      if (!inspection.ok) {
        const exactOrigin = matchesExactStoredValue(
          inspection.rawOriginProjectIdType,
          inspection.rawOriginProjectIdHex,
          storedOriginProjectId,
        );
        if (exactOrigin) rejectedExactOriginRowId = inspection.rowId;
        const matchesOrigin =
          inspection.decodedOriginProjectId === undefined ||
          inspection.decodedOriginProjectId === normalizedOriginProjectId ||
          exactOrigin;
        if (matchesOrigin) {
          diagnostics.push(inspection.diagnostic);
        }
        continue;
      }
      if (
        inspection.record.originProjectId === normalizedOriginProjectId &&
        inspection.record.lessonId === lessonId
      ) {
        matches.push(inspection);
      }
    }
    matches.sort((a, b) => compareOriginProjectRecordWinner(a, b, storedOriginProjectId));
    for (let i = 1; i < matches.length; i += 1) {
      diagnostics.push(buildDuplicateOriginDiagnostic(matches[i]!));
    }
    return {
      matches,
      rejectedExactOriginRowId,
      diagnostics: normalizeDiagnostics(diagnostics),
    };
  });

  const readSupersedesIdRaw = Effect.fnUntraced(function* (
    recordId: string,
    cache?: Map<string, string | null>,
  ) {
    if (cache?.has(recordId)) {
      return cache.get(recordId) ?? null;
    }
    const storedId = encodeUnicodeIdentityForStorage(recordId);
    const rows = yield* sql`
      SELECT
        typeof(supersedes_id) AS "supersedesIdType",
        CASE WHEN typeof(supersedes_id) IN ('text', 'blob') THEN hex(CAST(supersedes_id AS BLOB)) ELSE NULL END AS "supersedesIdHex"
      FROM sim_memory_records
      WHERE record_id = ${storedId.value}
      LIMIT 1
    `;
    const rowObj = rows[0] === undefined ? null : asRawRowObject(rows[0]);
    let sup: string | null = null;
    if (rowObj !== null) {
      const supType = readRawString(rowObj, "supersedesIdType");
      const supHex = readRawNullableString(rowObj, "supersedesIdHex");
      if (supType !== "null") {
        const decoded = decodeStoredUnicodeField(supType, supHex);
        if (decoded.ok) {
          sup = decoded.value;
        }
      }
    }
    cache?.set(recordId, sup);
    return sup;
  });

  const chainReachesAnyRaw = Effect.fnUntraced(function* (
    startId: string | null,
    targets: ReadonlySet<string>,
    cache?: Map<string, string | null>,
  ) {
    const visited = new Set<string>();
    let cursor = startId;
    while (cursor !== null) {
      if (targets.has(cursor)) return true;
      if (visited.has(cursor)) return false;
      visited.add(cursor);
      cursor = yield* readSupersedesIdRaw(cursor, cache);
    }
    return false;
  });

  const writeOneRow = Effect.fnUntraced(function* (write: Statement.Fragment, operation: string) {
    const rows = yield* sql`${write} RETURNING 1`;
    if (rows.length !== 1) {
      return yield* new PersistenceSqlError({
        operation,
        detail: "Expected the write to affect exactly one row",
      });
    }
  });

  const writeOneOriginRepairRow = (write: Statement.Fragment) =>
    writeOneRow(write, "SimMemoryRepository.repairOriginProjectLesson");

  // Only the exact physical occupant rejected by the row decoder can be detached.
  // Its identity, evidence and lineage stay intact if this transaction claims its slot.
  const releaseRejectedOriginSlotRaw = Effect.fnUntraced(function* (rowId: string | undefined) {
    if (rowId !== undefined) {
      yield* writeOneOriginRepairRow(
        sql`UPDATE sim_memory_records SET origin_project_id = NULL WHERE rowid = CAST(${rowId} AS INTEGER)`,
      );
    }
  });

  const repairOriginProjectLessonGroupRaw = Effect.fnUntraced(function* (
    originProjectId: ProjectId,
    lessonId: string,
    group: {
      readonly matches: ReadonlyArray<ReconciledRecordRow>;
      readonly rejectedExactOriginRowId: string | undefined;
    },
  ) {
    const { matches } = group;
    const winner = matches[0];
    if (winner === undefined) {
      return {
        repaired: false,
        winnerSupersedesId: null as string | null,
        entry: undefined as SimMemoryOriginCollisionRepairEntry | undefined,
      };
    }
    const losers = matches.slice(1);
    const storedOriginProjectId = encodeUnicodeIdentityForStorage(originProjectId);
    const winnerStoredRecordId = encodeUnicodeIdentityForStorage(winner.record.recordId);
    const winnerStoredProjectId = encodeOptionalUnicodeIdentityForStorage(winner.record.projectId);
    const needsOriginCanon = !matchesExactStoredValue(
      winner.rawOriginProjectIdType,
      winner.rawOriginProjectIdHex,
      storedOriginProjectId,
    );
    const needsProjectCanon =
      winner.record.projectId !== null &&
      !matchesExactStoredValue(
        winner.rawProjectIdType,
        winner.rawProjectIdHex,
        encodeUnicodeIdentityForStorage(winner.record.projectId),
      );
    if (losers.length === 0 && !needsOriginCanon && !needsProjectCanon) {
      return {
        repaired: false,
        winnerSupersedesId: winner.record.supersedesId,
        entry: undefined as SimMemoryOriginCollisionRepairEntry | undefined,
      };
    }

    const loserIds = new Set(losers.map((entry) => entry.record.recordId));
    const loserRowIds = new Set(losers.map((entry) => entry.rowId));
    const loserByRecordId = new Map(losers.map((entry) => [entry.record.recordId, entry]));
    const loserStoredRecordIds = losers.map((entry) =>
      encodeUnicodeIdentityForStorage(entry.record.recordId),
    );
    const supersedesCache = new Map<string, string | null>();
    for (const entry of matches) {
      supersedesCache.set(entry.record.recordId, entry.record.supersedesId);
    }
    const resolveSurvivingAncestor = (
      startId: string | null,
      excludeId?: string,
    ): string | null => {
      const visited = new Set<string>();
      let cursor = startId;
      while (cursor !== null) {
        if (cursor === winner.record.recordId || cursor === excludeId) return null;
        if (!loserIds.has(cursor)) return cursor;
        if (visited.has(cursor)) return null;
        visited.add(cursor);
        cursor = loserByRecordId.get(cursor)?.record.supersedesId ?? null;
      }
      return null;
    };

    const winnerTargetSet = new Set([winner.record.recordId]);
    let resolvedWinnerSupersedesId = resolveSurvivingAncestor(winner.record.supersedesId);
    if (
      resolvedWinnerSupersedesId !== null &&
      (yield* chainReachesAnyRaw(resolvedWinnerSupersedesId, winnerTargetSet, supersedesCache))
    ) {
      resolvedWinnerSupersedesId = null;
    }
    if (resolvedWinnerSupersedesId === null && winner.record.supersedesId === null) {
      for (const loser of losers) {
        const candidate = resolveSurvivingAncestor(loser.record.supersedesId);
        if (
          candidate !== null &&
          !(yield* chainReachesAnyRaw(candidate, winnerTargetSet, supersedesCache))
        ) {
          resolvedWinnerSupersedesId = candidate;
          break;
        }
      }
    }

    // Walk through losers too so external ancestors of winner are never redirected back to winner.
    const winnerAncestors = new Set<string>();
    {
      const visited = new Set<string>([winner.record.recordId]);
      let cursor = resolvedWinnerSupersedesId;
      while (cursor !== null && !visited.has(cursor)) {
        visited.add(cursor);
        if (!loserIds.has(cursor)) {
          winnerAncestors.add(cursor);
        }
        cursor = yield* readSupersedesIdRaw(cursor, supersedesCache);
      }
    }

    const childUpdates: Array<{
      readonly rowId: string;
      readonly targetSupersedesId: string | null;
    }> = [];
    for (let i = 0; i < losers.length; i += 1) {
      const loser = losers[i]!;
      const storedLoserId = loserStoredRecordIds[i]!;
      const childRows = yield* sql`
        SELECT
          CAST(rowid AS TEXT) AS "rowId",
          typeof(record_id) AS "recordIdType",
          CASE WHEN typeof(record_id) IN ('text', 'blob') THEN hex(CAST(record_id AS BLOB)) ELSE NULL END AS "recordIdHex"
        FROM sim_memory_records
        WHERE supersedes_id = ${storedLoserId.value}
          AND record_id != ${winnerStoredRecordId.value}
      `;
      for (const rawChild of childRows) {
        const rowObj = asRawRowObject(rawChild);
        if (rowObj === null) continue;
        const childRowId = readRawRowId(rowObj);
        if (loserRowIds.has(childRowId) || parseSignedInt64RowId(childRowId) === null) continue;
        const childIdType = readRawString(rowObj, "recordIdType");
        const childIdHex = readRawNullableString(rowObj, "recordIdHex");
        const decodedChildId = decodeStoredUnicodeField(childIdType, childIdHex);
        if (decodedChildId.ok && loserIds.has(decodedChildId.value)) continue;
        if (decodedChildId.ok && winnerAncestors.has(decodedChildId.value)) {
          let fallbackParent = resolveSurvivingAncestor(
            loser.record.supersedesId,
            decodedChildId.value,
          );
          if (
            fallbackParent !== null &&
            (yield* chainReachesAnyRaw(
              fallbackParent,
              new Set([winner.record.recordId, decodedChildId.value]),
              supersedesCache,
            ))
          ) {
            fallbackParent = null;
          }
          childUpdates.push({ rowId: childRowId, targetSupersedesId: fallbackParent });
        } else {
          childUpdates.push({ rowId: childRowId, targetSupersedesId: winner.record.recordId });
        }
      }
    }

    let reparentedLineageCount = 0;
    for (const loser of losers) {
      if (loser.record.supersedesId !== null && parseSignedInt64RowId(loser.rowId) !== null) {
        yield* writeOneOriginRepairRow(sql`
          UPDATE sim_memory_records
          SET supersedes_id = NULL
          WHERE rowid = CAST(${loser.rowId} AS INTEGER)
        `);
      }
    }
    if (
      winner.record.supersedesId !== resolvedWinnerSupersedesId &&
      parseSignedInt64RowId(winner.rowId) !== null
    ) {
      const storedResolvedSup = encodeOptionalUnicodeIdentityForStorage(resolvedWinnerSupersedesId);
      yield* writeOneOriginRepairRow(sql`
        UPDATE sim_memory_records
        SET supersedes_id = ${storedResolvedSup}
        WHERE rowid = CAST(${winner.rowId} AS INTEGER)
      `);
      reparentedLineageCount += 1;
    }
    for (const childUpdate of childUpdates) {
      const storedTargetSup = encodeOptionalUnicodeIdentityForStorage(
        childUpdate.targetSupersedesId,
      );
      yield* writeOneOriginRepairRow(sql`
        UPDATE sim_memory_records
        SET supersedes_id = ${storedTargetSup}
        WHERE rowid = CAST(${childUpdate.rowId} AS INTEGER)
      `);
      reparentedLineageCount += 1;
    }

    let reparentedInjections = 0;
    let reparentedOutcomes = 0;
    if (losers.length > 0) {
      const allRecordIdsJson = yield* encodeStoredIdentitiesJson(
        matches.map((entry) => entry.record.recordId),
      );
      const rawInjRows = yield* sql`
        SELECT ${injectionSelectColumns()}
        FROM sim_memory_injections
        WHERE record_id IN (
          SELECT ${STORED_IDENTITY_JSON_EXPR}
          FROM json_each(${allRecordIdsJson})
        )
      `;
      const byExposure = new Map<string, ReconciledInjectionRow[]>();
      const malformedWinnerInjByPk = new Map<string, string>();
      const malformedLoserInjRowIds: string[] = [];
      for (const rawRow of rawInjRows) {
        const inspection = inspectStoredInjectionRow(rawRow);
        if (!inspection.ok) {
          const onLoser = loserStoredRecordIds.some((storedLoser) =>
            matchesExactStoredValue(
              inspection.rawRecordIdType,
              inspection.rawRecordIdHex,
              storedLoser,
            ),
          );
          if (onLoser) {
            malformedLoserInjRowIds.push(inspection.rowId);
          } else if (
            matchesExactStoredValue(
              inspection.rawRecordIdType,
              inspection.rawRecordIdHex,
              winnerStoredRecordId,
            ) &&
            inspection.rawThreadIdHex !== null &&
            inspection.rawRunIdHex !== null &&
            inspection.rawProviderHex !== null &&
            inspection.rawModelHex !== null
          ) {
            malformedWinnerInjByPk.set(
              frameKey(
                inspection.rawThreadIdType,
                inspection.rawThreadIdHex,
                inspection.rawRunIdType,
                inspection.rawRunIdHex,
                inspection.rawProviderType,
                inspection.rawProviderHex,
                inspection.rawModelType,
                inspection.rawModelHex,
              ),
              inspection.rowId,
            );
          }
          continue;
        }
        const entry = inspection.entry;
        const exposureKey = frameKey(
          entry.threadId,
          entry.runId,
          entry.identity.providerInstanceKey,
          entry.identity.model,
        );
        let group = byExposure.get(exposureKey);
        if (group === undefined) {
          group = [];
          byExposure.set(exposureKey, group);
        }
        group.push(entry);
      }
      for (const rowId of malformedLoserInjRowIds) {
        if (parseSignedInt64RowId(rowId) !== null) {
          yield* writeOneOriginRepairRow(sql`
            DELETE FROM sim_memory_injections
            WHERE rowid = CAST(${rowId} AS INTEGER)
          `);
        }
      }
      for (const group of byExposure.values()) {
        const best = group.toSorted(compareInjectionWinner)[0]!;
        const hasLoserRow = group.some((entry) => entry.recordId !== winner.record.recordId);
        const malformedWinnerRowId = malformedWinnerInjByPk.get(
          frameKey(
            best.storedThreadId.storageType,
            best.storedThreadId.hex,
            best.storedRunId.storageType,
            best.storedRunId.hex,
            best.identity.storedProvider.storageType,
            best.identity.storedProvider.hex,
            best.identity.storedModel.storageType,
            best.identity.storedModel.hex,
          ),
        );
        const needsRewrite =
          hasLoserRow ||
          group.length > 1 ||
          malformedWinnerRowId !== undefined ||
          !isInjectionStorageCanonical(best);
        if (!needsRewrite) continue;
        if (hasLoserRow) reparentedInjections += 1;
        for (const entry of group) {
          if (parseSignedInt64RowId(entry.rowId) !== null) {
            yield* writeOneOriginRepairRow(sql`
              DELETE FROM sim_memory_injections
              WHERE rowid = CAST(${entry.rowId} AS INTEGER)
            `);
          }
        }
        if (
          malformedWinnerRowId !== undefined &&
          parseSignedInt64RowId(malformedWinnerRowId) !== null
        ) {
          yield* writeOneOriginRepairRow(sql`
            DELETE FROM sim_memory_injections
            WHERE rowid = CAST(${malformedWinnerRowId} AS INTEGER)
          `);
        }
        yield* writeOneOriginRepairRow(sql`
          INSERT INTO sim_memory_injections (
            thread_id,
            run_id,
            provider_instance_id,
            model,
            record_id,
            revision,
            injected_at
          )
          VALUES (
            ${best.storedThreadId.value},
            ${best.storedRunId.value},
            ${best.identity.storedProvider.value},
            ${best.identity.storedModel.value},
            ${winnerStoredRecordId.value},
            ${best.revision},
            ${best.injectedAt}
          )
        `);
      }

      const rawOutcomeRows = yield* sql`
        SELECT ${outcomeSelectColumns()}
        FROM sim_memory_model_outcomes
        WHERE record_id IN (
          SELECT ${STORED_IDENTITY_JSON_EXPR}
          FROM json_each(${allRecordIdsJson})
        )
      `;
      const byOutcomeKey = new Map<string, ReconciledOutcomeRow[]>();
      const malformedWinnerOutByPk = new Map<string, string>();
      const malformedLoserOutRowIds: string[] = [];
      for (const rawRow of rawOutcomeRows) {
        const inspection = inspectStoredOutcomeRow(rawRow);
        if (!inspection.ok) {
          const onLoser = loserStoredRecordIds.some((storedLoser) =>
            matchesExactStoredValue(
              inspection.rawRecordIdType,
              inspection.rawRecordIdHex,
              storedLoser,
            ),
          );
          if (onLoser) {
            malformedLoserOutRowIds.push(inspection.rowId);
          } else if (
            inspection.revision !== null &&
            matchesExactStoredValue(
              inspection.rawRecordIdType,
              inspection.rawRecordIdHex,
              winnerStoredRecordId,
            ) &&
            inspection.rawProviderHex !== null &&
            inspection.rawModelHex !== null &&
            inspection.rawEvidenceKeyHex !== null
          ) {
            malformedWinnerOutByPk.set(
              frameKey(
                inspection.revision,
                inspection.rawProviderType,
                inspection.rawProviderHex,
                inspection.rawModelType,
                inspection.rawModelHex,
                inspection.rawEvidenceKeyType,
                inspection.rawEvidenceKeyHex,
              ),
              inspection.rowId,
            );
          }
          continue;
        }
        const entry = inspection.entry;
        const outcomeKey = frameKey(
          entry.revision,
          entry.identity.providerInstanceKey,
          entry.identity.model,
          entry.evidenceKey,
        );
        let group = byOutcomeKey.get(outcomeKey);
        if (group === undefined) {
          group = [];
          byOutcomeKey.set(outcomeKey, group);
        }
        group.push(entry);
      }
      for (const rowId of malformedLoserOutRowIds) {
        if (parseSignedInt64RowId(rowId) !== null) {
          yield* writeOneOriginRepairRow(sql`
            DELETE FROM sim_memory_model_outcomes
            WHERE rowid = CAST(${rowId} AS INTEGER)
          `);
        }
      }
      for (const group of byOutcomeKey.values()) {
        let best = group[0]!;
        for (let i = 1; i < group.length; i += 1) {
          if (compareOutcomePrecedence(group[i]!, best) > 0) {
            best = group[i]!;
          }
        }
        const hasLoserRow = group.some((entry) => entry.recordId !== winner.record.recordId);
        const malformedWinnerRowId = malformedWinnerOutByPk.get(
          frameKey(
            best.revision,
            best.identity.storedProvider.storageType,
            best.identity.storedProvider.hex,
            best.identity.storedModel.storageType,
            best.identity.storedModel.hex,
            best.storedEvidenceKey.storageType,
            best.storedEvidenceKey.hex,
          ),
        );
        const needsRewrite =
          hasLoserRow ||
          group.length > 1 ||
          malformedWinnerRowId !== undefined ||
          !isOutcomeStorageCanonical(best);
        if (!needsRewrite) continue;
        if (hasLoserRow) reparentedOutcomes += 1;
        for (const entry of group) {
          if (parseSignedInt64RowId(entry.rowId) !== null) {
            yield* writeOneOriginRepairRow(sql`
              DELETE FROM sim_memory_model_outcomes
              WHERE rowid = CAST(${entry.rowId} AS INTEGER)
            `);
          }
        }
        if (
          malformedWinnerRowId !== undefined &&
          parseSignedInt64RowId(malformedWinnerRowId) !== null
        ) {
          yield* writeOneOriginRepairRow(sql`
            DELETE FROM sim_memory_model_outcomes
            WHERE rowid = CAST(${malformedWinnerRowId} AS INTEGER)
          `);
        }
        yield* writeOneOriginRepairRow(sql`
          INSERT INTO sim_memory_model_outcomes (
            record_id,
            revision,
            provider_instance_id,
            model,
            evidence_key,
            thread_id,
            run_id,
            source,
            result,
            summary,
            observed_at
          )
          VALUES (
            ${winnerStoredRecordId.value},
            ${best.revision},
            ${best.identity.storedProvider.value},
            ${best.identity.storedModel.value},
            ${best.storedEvidenceKey.value},
            ${best.storedThreadId === null ? null : best.storedThreadId.value},
            ${best.storedRunId === null ? null : best.storedRunId.value},
            ${best.source},
            ${best.result},
            ${best.storedSummary.value},
            ${best.observedAt}
          )
        `);
      }

      for (const loser of losers) {
        if (parseSignedInt64RowId(loser.rowId) !== null) {
          yield* writeOneOriginRepairRow(sql`
            DELETE FROM sim_memory_records
            WHERE rowid = CAST(${loser.rowId} AS INTEGER)
          `);
        }
      }
    }

    if (needsOriginCanon) {
      yield* releaseRejectedOriginSlotRaw(group.rejectedExactOriginRowId);
    }
    if ((needsOriginCanon || needsProjectCanon) && parseSignedInt64RowId(winner.rowId) !== null) {
      yield* writeOneOriginRepairRow(sql`
        UPDATE sim_memory_records
        SET
          origin_project_id = ${storedOriginProjectId.value},
          project_id = ${winnerStoredProjectId}
        WHERE rowid = CAST(${winner.rowId} AS INTEGER)
      `);
    }

    return {
      repaired: true,
      winnerSupersedesId: resolvedWinnerSupersedesId,
      entry: {
        originProjectId,
        lessonId,
        winnerRecordId: winner.record.recordId,
        removedRecordIds: losers.map((entry) => entry.record.recordId),
        reparentedInjections,
        reparentedOutcomes,
        reparentedLineageCount,
      } satisfies SimMemoryOriginCollisionRepairEntry,
    };
  });

  const validateRecordFields = Effect.fnUntraced(function* (
    operation: string,
    input: Pick<
      SimMemoryRecordRow,
      | "recordId"
      | "lessonId"
      | "contentHash"
      | "scope"
      | "status"
      | "projectId"
      | "payloadJson"
      | "pendingJson"
    >,
  ) {
    if (!input.recordId.length || !input.lessonId.length || !input.contentHash.length) {
      return yield* new PersistenceSqlError({
        operation,
        detail: "recordId, lessonId and contentHash must be non-empty",
      });
    }
    if (!isRecordScope(input.scope) || !isRecordStatus(input.status)) {
      return yield* new PersistenceSqlError({
        operation,
        detail: "Invalid record scope or status",
      });
    }
    if (input.scope === "project" && input.projectId === null) {
      return yield* new PersistenceSqlError({
        operation,
        detail: "CHECK constraint failed: project scope requires projectId",
      });
    }
    if (input.scope === "global" && input.payloadJson === null) {
      return yield* new PersistenceSqlError({
        operation,
        detail: "CHECK constraint failed: global scope requires payloadJson",
      });
    }
    if (!isValidOptionalJson(input.payloadJson)) {
      return yield* new PersistenceSqlError({
        operation,
        detail: "CHECK constraint failed: invalid payloadJson",
      });
    }
    if (!isValidOptionalJson(input.pendingJson)) {
      return yield* new PersistenceSqlError({
        operation,
        detail: "CHECK constraint failed: invalid pendingJson",
      });
    }
  });

  const validateInsertRecordRaw = Effect.fnUntraced(function* (
    input: SimMemoryInsertRecordInput,
    supersedesId: string | null,
  ) {
    const revision = input.revision ?? 1;
    if (!isPositiveInteger(revision)) {
      return yield* new PersistenceSqlError({
        operation: "SimMemoryRepository.insertRecord",
        detail: `Invalid record revision: ${String(revision)}`,
      });
    }
    const originProjectId = yield* normalizeOptionalProjectId(
      input.originProjectId,
      "SimMemoryRepository.insertRecord.originProjectId",
    );
    const projectId = yield* normalizeOptionalProjectId(
      input.projectId,
      "SimMemoryRepository.insertRecord.projectId",
    );
    const updatedAt = yield* normalizeIsoDateTimeUtc(
      input.updatedAt,
      "SimMemoryRepository.insertRecord",
    );
    const pendingJson = input.pendingJson ?? null;
    yield* validateRecordFields("SimMemoryRepository.insertRecord", {
      ...input,
      projectId,
      pendingJson,
    });
    if (supersedesId !== null && supersedesId === input.recordId) {
      return yield* new PersistenceSqlError({
        operation: "SimMemoryRepository.insertRecord",
        detail: "CHECK constraint failed: supersedesId cannot equal recordId",
      });
    }
    if (supersedesId !== null) {
      const supRows = yield* sql<{ readonly found: number | bigint }>`
        SELECT 1 AS found
        FROM sim_memory_records
        WHERE record_id = ${encodeUnicodeIdentityForStorage(supersedesId).value}
        LIMIT 1
      `;
      if (supRows.length === 0) {
        return yield* new PersistenceSqlError({
          operation: "SimMemoryRepository.insertRecord",
          detail: "FOREIGN KEY constraint failed: supersedesId not found",
        });
      }
    }
    return {
      ...input,
      originProjectId,
      projectId,
      supersedesId,
      revision,
      updatedAt,
      pendingJson,
      lastRequestId: input.lastRequestId ?? null,
    } satisfies SimMemoryRecordRow;
  });

  const insertRecordRowRaw = Effect.fnUntraced(function* (
    input: SimMemoryRecordRow,
    rejectedExactOriginRowId: string | undefined,
  ) {
    yield* releaseRejectedOriginSlotRaw(rejectedExactOriginRowId);
    const { originProjectId, projectId, supersedesId, revision, updatedAt, pendingJson } = input;
    const storedPayloadJson = normalizeOptionalJsonForStorage(input.payloadJson);
    const storedPendingJson = normalizeOptionalJsonForStorage(pendingJson);
    const storedRecordId = encodeUnicodeIdentityForStorage(input.recordId);
    const storedLessonId = encodeUnicodeIdentityForStorage(input.lessonId);
    const storedOriginProjectId = encodeOptionalUnicodeIdentityForStorage(originProjectId);
    const storedProjectId = encodeOptionalUnicodeIdentityForStorage(projectId);
    const storedSupersedesId = encodeOptionalUnicodeIdentityForStorage(supersedesId);
    const storedContentHash = encodeUnicodeIdentityForStorage(input.contentHash);
    const storedLastRequestId = encodeOptionalUnicodeIdentityForStorage(
      input.lastRequestId ?? null,
    );

    const rows = yield* sql`
      INSERT INTO sim_memory_records (
        record_id,
        lesson_id,
        origin_project_id,
        project_id,
        scope,
        status,
        supersedes_id,
        revision,
        content_hash,
        payload_json,
        pending_json,
        last_request_id,
        updated_at
      )
      VALUES (
        ${storedRecordId.value},
        ${storedLessonId.value},
        ${storedOriginProjectId},
        ${storedProjectId},
        ${input.scope},
        ${input.status},
        ${storedSupersedesId},
        ${revision},
        ${storedContentHash.value},
        ${storedPayloadJson},
        ${storedPendingJson},
        ${storedLastRequestId},
        ${updatedAt}
      )
      ON CONFLICT DO NOTHING
      RETURNING ${recordSelectColumns()}
    `;
    const first = rows[0];
    if (first === undefined) {
      if (rejectedExactOriginRowId !== undefined) {
        return yield* new PersistenceSqlError({
          operation: "SimMemoryRepository.insertRecordRow",
          detail: "Insert did not claim the released origin slot",
        });
      }
      return Option.none<SimMemoryRecordRow>();
    }
    return Option.some(yield* decodeSingleStoredRecordRow(first));
  });

  const inspectInsertDestinationRaw = Effect.fnUntraced(function* (record: SimMemoryRecordRow) {
    const byId = yield* selectRecordByIdRaw(record.recordId);
    if (Option.isSome(byId) || record.originProjectId === null) {
      return { existing: Option.getOrUndefined(byId), group: undefined };
    }
    const group = yield* selectReconciledRecordsByOriginProjectLessonRaw(
      record.originProjectId,
      record.lessonId,
    );
    return { existing: group.matches[0]?.record, group };
  });

  const selectReconciledRunInjectionsRaw = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly storedThreadId: StoredUnicodeValue;
    readonly runId: RunId;
    readonly storedRunId: StoredUnicodeValue;
    readonly providerInstanceKey: string;
    readonly storedProvider: StoredUnicodeValue;
    readonly model: string;
    readonly storedModel: StoredUnicodeValue;
  }) {
    const threadIsText = input.storedThreadId.storageType === "text" ? 1 : 0;
    const threadIsBlob = input.storedThreadId.storageType === "blob" ? 1 : 0;
    const runIsText = input.storedRunId.storageType === "text" ? 1 : 0;
    const runIsBlob = input.storedRunId.storageType === "blob" ? 1 : 0;
    const rawRows = yield* sql`
      SELECT ${injectionSelectColumns()}
      FROM sim_memory_injections
      WHERE (
        thread_id = ${input.storedThreadId.value}
        OR (
          ${threadIsText} = 1
          AND typeof(thread_id) = 'text'
          AND instr(CAST(thread_id AS BLOB), unhex(${input.storedThreadId.hex})) > 0
        )
        OR (${threadIsBlob} = 1 AND typeof(thread_id) = 'blob')
      )
      AND (
        run_id = ${input.storedRunId.value}
        OR (
          ${runIsText} = 1
          AND typeof(run_id) = 'text'
          AND instr(CAST(run_id AS BLOB), unhex(${input.storedRunId.hex})) > 0
        )
        OR (${runIsBlob} = 1 AND typeof(run_id) = 'blob')
      )
    `;
    const byRecordId = new Map<string, ReconciledInjectionRow[]>();
    const malformedCanonicalByRecordId = new Map<string, string>();
    const diagnostics: SimMemoryRejectedRowDiagnostic[] = [];
    for (const rawRow of rawRows) {
      const inspection = inspectStoredInjectionRow(rawRow);
      if (!inspection.ok) {
        const matchesThread =
          inspection.decodedThreadId === input.threadId ||
          matchesExactStoredValue(
            inspection.rawThreadIdType,
            inspection.rawThreadIdHex,
            input.storedThreadId,
          );
        const matchesRun =
          inspection.decodedRunId === input.runId ||
          matchesExactStoredValue(
            inspection.rawRunIdType,
            inspection.rawRunIdHex,
            input.storedRunId,
          );
        if (matchesThread && matchesRun) {
          diagnostics.push(inspection.diagnostic);
        }
        if (
          inspection.decodedRecordId !== undefined &&
          matchesExactStoredValue(
            inspection.rawThreadIdType,
            inspection.rawThreadIdHex,
            input.storedThreadId,
          ) &&
          matchesExactStoredValue(
            inspection.rawRunIdType,
            inspection.rawRunIdHex,
            input.storedRunId,
          ) &&
          matchesExactStoredValue(
            inspection.rawProviderType,
            inspection.rawProviderHex,
            input.storedProvider,
          ) &&
          matchesExactStoredValue(
            inspection.rawModelType,
            inspection.rawModelHex,
            input.storedModel,
          )
        ) {
          malformedCanonicalByRecordId.set(inspection.decodedRecordId, inspection.rowId);
        }
        continue;
      }
      const entry = inspection.entry;
      if (
        entry.threadId !== input.threadId ||
        entry.runId !== input.runId ||
        entry.identity.providerInstanceKey !== input.providerInstanceKey ||
        entry.identity.model !== input.model
      ) {
        continue;
      }
      const existing = byRecordId.get(entry.recordId);
      if (existing !== undefined) {
        existing.push(entry);
      } else {
        byRecordId.set(entry.recordId, [entry]);
      }
    }
    return {
      byRecordId,
      malformedCanonicalByRecordId,
      diagnostics: normalizeDiagnostics(diagnostics),
    };
  });

  // Repairs dirty, colliding, or malformed-occupied canonical exposure keys inside an active
  // write transaction using rowid, preserving the highest valid stored revision when present.
  const reconcileRunInjectionsRaw = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly storedThreadId: StoredUnicodeValue;
    readonly runId: RunId;
    readonly storedRunId: StoredUnicodeValue;
    readonly providerInstanceKey: string;
    readonly storedProvider: StoredUnicodeValue;
    readonly model: string;
    readonly storedModel: StoredUnicodeValue;
    readonly incomingRecordIds?: ReadonlySet<string> | undefined;
  }) {
    const operation = "SimMemoryRepository.reconcileRunInjections";
    const deleteInjection = (rowId: string) =>
      writeOneRow(
        sql`DELETE FROM sim_memory_injections WHERE rowid = CAST(${rowId} AS INTEGER)`,
        operation,
      );
    const { byRecordId, malformedCanonicalByRecordId } =
      yield* selectReconciledRunInjectionsRaw(input);
    const winners: ReconciledInjectionRow[] = [];
    for (const [recordId, group] of byRecordId) {
      const malformedRowId = malformedCanonicalByRecordId.get(recordId);
      const needsRepair =
        group.length > 1 ||
        malformedRowId !== undefined ||
        group.some((entry) => !isInjectionStorageCanonical(entry));
      let winner = group[0]!;
      for (let i = 1; i < group.length; i += 1) {
        if (compareInjectionWinner(group[i]!, winner) < 0) {
          winner = group[i]!;
        }
      }
      if (needsRepair) {
        for (const entry of group) {
          if (parseSignedInt64RowId(entry.rowId) !== null) {
            yield* deleteInjection(entry.rowId);
          }
        }
        if (malformedRowId !== undefined && parseSignedInt64RowId(malformedRowId) !== null) {
          yield* deleteInjection(malformedRowId);
        }
        yield* writeOneRow(
          sql`
          INSERT INTO sim_memory_injections (
            thread_id,
            run_id,
            provider_instance_id,
            model,
            record_id,
            revision,
            injected_at
          )
          VALUES (
            ${input.storedThreadId.value},
            ${input.storedRunId.value},
            ${input.storedProvider.value},
            ${input.storedModel.value},
            ${winner.storedRecordId.value},
            ${winner.revision},
            ${winner.injectedAt}
          )
        `,
          operation,
        );
      }
      winners.push(winner);
    }
    if (input.incomingRecordIds !== undefined) {
      for (const recordId of input.incomingRecordIds) {
        if (byRecordId.has(recordId)) continue;
        const malformedRowId = malformedCanonicalByRecordId.get(recordId);
        if (malformedRowId !== undefined && parseSignedInt64RowId(malformedRowId) !== null) {
          yield* deleteInjection(malformedRowId);
        }
      }
    }
    return winners.toSorted((a, b) => compareUtf8Binary(a.recordId, b.recordId));
  });

  const outcomeIdentityCandidate = (
    name: "provider_instance_id" | "model" | "evidence_key",
    stored: StoredUnicodeValue,
  ) => {
    const column = sql(name);
    if (stored.storageType === "blob") {
      const payloadHex = stored.hex.slice(UNICODE_ENVELOPE_HEADER_BYTES * 2);
      const payloadByteLength = payloadHex.length / 2;
      const canonicalLength = stored.hex.length / 2;
      const headerBytes = UNICODE_ENVELOPE_HEADER_BYTES;
      const payloadStart = headerBytes + 1;
      const prefixBytes = UNICODE_ENVELOPE_MAGIC.length + 1;
      return sql`(${column} = ${stored.value} OR (
        typeof(${column}) = 'blob'
        AND length(${column}) > ${canonicalLength}
        AND (length(${column}) - ${headerBytes}) % 2 = 0
        AND substr(${column}, 1, ${prefixBytes}) = unhex(${unicodeEnvelopePrefixHex})
        AND hex(substr(${column}, ${prefixBytes + 1}, 4)) = printf('%08X', (length(${column}) - ${headerBytes}) / 2)
        AND instr(substr(${column}, ${payloadStart}), unhex(${payloadHex})) > 0
        AND (instr(substr(${column}, ${payloadStart}), unhex(${payloadHex})) - 1) % 2 = 0
        AND NOT EXISTS (
          WITH RECURSIVE units(pos, end_pos, match_start, match_end) AS (
            SELECT
              ${payloadStart},
              length(${column}),
              ${headerBytes} + instr(substr(${column}, ${payloadStart}), unhex(${payloadHex})),
              ${headerBytes} + instr(substr(${column}, ${payloadStart}), unhex(${payloadHex})) + ${payloadByteLength}
            UNION ALL
            SELECT pos + 2, end_pos, match_start, match_end
            FROM units
            WHERE pos + 2 < end_pos
          )
          SELECT 1
          FROM units
          WHERE (pos < match_start OR pos >= match_end)
            AND substr(${column}, pos, 2) NOT IN (${javascriptTrimWhitespaceUtf16BeSql})
        )
      ))`;
    }
    return sql`(${column} = ${stored.value} OR (
      instr(CAST(${column} AS BLOB), unhex(${stored.hex})) > 0
      AND trim(CAST(${column} AS TEXT), ${JAVASCRIPT_TRIM_WHITESPACE}) = ${stored.value}
    ))`;
  };

  // Total-order merge & canonical repair inside an active write transaction:
  // repairs dirty/colliding valid rows and clears malformed rows occupying the destination PK.
  const upsertOutcomeRowRaw = Effect.fnUntraced(function* (input: SimMemoryRecordOutcomeInput) {
    if (!isPositiveInteger(input.revision)) {
      return yield* new PersistenceSqlError({
        operation: "SimMemoryRepository.recordOutcome",
        detail: `Invalid outcome revision: ${String(input.revision)}`,
      });
    }
    const storedRecordId = encodeUnicodeIdentityForStorage(input.recordId);
    const model = yield* normalizeModel(input.model, "SimMemoryRepository.recordOutcome.model");
    const storedModel = encodeUnicodeIdentityForStorage(model);
    const evidenceKey = yield* normalizeEvidenceKey(
      input.evidenceKey,
      "SimMemoryRepository.recordOutcome.evidenceKey",
    );
    const storedEvidenceKey = encodeUnicodeIdentityForStorage(evidenceKey);
    const providerInstanceId = yield* normalizeOptionalProviderInstanceId(
      input.providerInstanceId,
      "SimMemoryRepository.recordOutcome.providerInstanceId",
    );
    const threadId = yield* normalizeOptionalThreadId(
      input.threadId ?? null,
      "SimMemoryRepository.recordOutcome.threadId",
    );
    const runId = yield* normalizeOptionalRunId(
      input.runId ?? null,
      "SimMemoryRepository.recordOutcome.runId",
    );
    if ((threadId === null) !== (runId === null)) {
      return yield* new PersistenceSqlError({
        operation: "SimMemoryRepository.recordOutcome",
        detail: "Outcome threadId and runId must both be null or both be non-null",
      });
    }
    const observedAt = yield* normalizeIsoDateTimeUtc(
      input.observedAt,
      "SimMemoryRepository.recordOutcome",
    );
    const providerInstanceKey = toProviderInstanceKey(providerInstanceId);
    const storedProvider = encodeUnicodeIdentityForStorage(providerInstanceKey);
    const storedThreadId = threadId === null ? null : encodeUnicodeIdentityForStorage(threadId);
    const storedRunId = runId === null ? null : encodeUnicodeIdentityForStorage(runId);
    const storedSummary = encodeUnicodeIdentityForStorage(input.summary);

    const rawRows = yield* sql`
      SELECT ${outcomeSelectColumns()}
      FROM sim_memory_model_outcomes
      WHERE record_id = ${storedRecordId.value}
        AND typeof(revision) = 'integer'
        AND revision = ${input.revision}
        AND ${outcomeIdentityCandidate("evidence_key", storedEvidenceKey)}
        AND ${outcomeIdentityCandidate("model", storedModel)}
        AND ${outcomeIdentityCandidate("provider_instance_id", storedProvider)}
    `;
    const matching: ReconciledOutcomeRow[] = [];
    let malformedCanonicalRowId: string | undefined = undefined;
    for (const rawRow of rawRows) {
      const inspection = inspectStoredOutcomeRow(rawRow);
      if (!inspection.ok) {
        if (
          inspection.revision === input.revision &&
          matchesExactStoredValue(
            inspection.rawRecordIdType,
            inspection.rawRecordIdHex,
            storedRecordId,
          ) &&
          matchesExactStoredValue(
            inspection.rawProviderType,
            inspection.rawProviderHex,
            storedProvider,
          ) &&
          matchesExactStoredValue(inspection.rawModelType, inspection.rawModelHex, storedModel) &&
          matchesExactStoredValue(
            inspection.rawEvidenceKeyType,
            inspection.rawEvidenceKeyHex,
            storedEvidenceKey,
          )
        ) {
          malformedCanonicalRowId = inspection.rowId;
        }
        continue;
      }
      const entry = inspection.entry;
      if (
        entry.identity.providerInstanceKey !== providerInstanceKey ||
        entry.identity.model !== model ||
        entry.evidenceKey !== evidenceKey
      ) {
        continue;
      }
      matching.push(entry);
    }

    const incomingEntry: ReconciledOutcomeRow = {
      rowId: "9223372036854775807",
      recordId: input.recordId,
      storedRecordId,
      rawRecordIdType: storedRecordId.storageType,
      rawRecordIdHex: storedRecordId.hex,
      revision: input.revision,
      identity: {
        providerInstanceId,
        providerInstanceKey,
        storedProvider,
        model,
        storedModel,
      },
      evidenceKey,
      storedEvidenceKey,
      rawProviderType: storedProvider.storageType,
      rawProviderHex: storedProvider.hex,
      rawModelType: storedModel.storageType,
      rawModelHex: storedModel.hex,
      rawEvidenceKeyType: storedEvidenceKey.storageType,
      rawEvidenceKeyHex: storedEvidenceKey.hex,
      threadId,
      storedThreadId,
      rawThreadIdType: storedThreadId === null ? "null" : storedThreadId.storageType,
      rawThreadIdHex: storedThreadId === null ? null : storedThreadId.hex,
      runId,
      storedRunId,
      rawRunIdType: storedRunId === null ? "null" : storedRunId.storageType,
      rawRunIdHex: storedRunId === null ? null : storedRunId.hex,
      source: input.source,
      result: input.result,
      summary: input.summary,
      storedSummary,
      rawSummaryType: storedSummary.storageType,
      rawSummaryHex: storedSummary.hex,
      observedAt,
      orderKey: tryInstantOrderKey(observedAt),
    };

    let winner: ReconciledOutcomeRow | undefined;
    for (const entry of matching) {
      if (winner === undefined || compareOutcomePrecedence(entry, winner) > 0) {
        winner = entry;
      }
    }
    const finalEntry =
      winner === undefined || compareOutcomePrecedence9Tuple(incomingEntry, winner) > 0
        ? incomingEntry
        : winner;
    const needsWrite =
      finalEntry === incomingEntry ||
      matching.length > 1 ||
      malformedCanonicalRowId !== undefined ||
      !isOutcomeStorageCanonical(finalEntry);
    if (needsWrite) {
      const operation = "SimMemoryRepository.recordOutcome";
      const deleteOutcome = (rowId: string) =>
        writeOneRow(
          sql`DELETE FROM sim_memory_model_outcomes WHERE rowid = CAST(${rowId} AS INTEGER)`,
          operation,
        );
      for (const entry of matching) {
        if (parseSignedInt64RowId(entry.rowId) !== null) {
          yield* deleteOutcome(entry.rowId);
        }
      }
      if (
        malformedCanonicalRowId !== undefined &&
        parseSignedInt64RowId(malformedCanonicalRowId) !== null
      ) {
        yield* deleteOutcome(malformedCanonicalRowId);
      }
      yield* writeOneRow(
        sql`
        INSERT INTO sim_memory_model_outcomes (
          record_id,
          revision,
          provider_instance_id,
          model,
          evidence_key,
          thread_id,
          run_id,
          source,
          result,
          summary,
          observed_at
        )
        VALUES (
          ${finalEntry.storedRecordId.value},
          ${finalEntry.revision},
          ${finalEntry.identity.storedProvider.value},
          ${finalEntry.identity.storedModel.value},
          ${finalEntry.storedEvidenceKey.value},
          ${finalEntry.storedThreadId === null ? null : finalEntry.storedThreadId.value},
          ${finalEntry.storedRunId === null ? null : finalEntry.storedRunId.value},
          ${finalEntry.source},
          ${finalEntry.result},
          ${finalEntry.storedSummary.value},
          ${finalEntry.observedAt}
        )
      `,
        operation,
      );
    }
    return toCanonicalOutcomeRow(finalEntry);
  });

  const selectAcceptedInjectionsForRecordsRaw = Effect.fnUntraced(function* (
    recordIdsJson: string,
  ) {
    const rawRows = yield* sql`
      SELECT ${injectionSelectColumns("i")}
      FROM sim_memory_injections i
      WHERE i.record_id IN (
        SELECT ${STORED_IDENTITY_JSON_EXPR}
        FROM json_each(${recordIdsJson})
      )
    `;
    const acceptedByExposure = new Map<string, ReconciledInjectionRow>();
    const diagnostics: SimMemoryRejectedRowDiagnostic[] = [];
    for (const rawRow of rawRows) {
      const inspection = inspectStoredInjectionRow(rawRow);
      if (!inspection.ok) {
        diagnostics.push(inspection.diagnostic);
        continue;
      }
      const candidate = inspection.entry;
      const exposureKey = frameKey(
        candidate.threadId,
        candidate.runId,
        candidate.identity.providerInstanceKey,
        candidate.identity.model,
        candidate.recordId,
      );
      const existing = acceptedByExposure.get(exposureKey);
      if (existing === undefined || compareInjectionWinner(candidate, existing) < 0) {
        acceptedByExposure.set(exposureKey, candidate);
      }
    }
    return {
      accepted: [...acceptedByExposure.values()],
      diagnostics: normalizeDiagnostics(diagnostics),
    };
  });

  const queryModelStatsByTargetsRaw = Effect.fnUntraced(function* (
    targets: ReadonlyArray<SimMemoryRecordRevisionTarget>,
  ) {
    if (targets.length === 0) {
      return {
        entries: [] as ReadonlyArray<{
          readonly recordId: string;
          readonly revision: number;
          readonly stat: SimModelStat;
        }>,
        diagnostics: [] as ReadonlyArray<SimMemoryRejectedRowDiagnostic>,
      };
    }

    const dedupedTargets = new Map<string, SimMemoryRecordRevisionTarget>();
    const uniqueRecordIds = new Set<string>();
    for (const target of targets) {
      dedupedTargets.set(frameKey(target.recordId, target.revision), target);
      uniqueRecordIds.add(target.recordId);
    }
    const targetsJson = yield* encodeTargetPairsJson([...dedupedTargets.values()]);
    const recordIdsJson = yield* encodeStoredIdentitiesJson([...uniqueRecordIds]);

    interface StatAccumulator {
      readonly recordId: string;
      readonly revision: number;
      readonly identity: CanonicalStoredIdentity;
      injections: number;
      passes: number;
      fails: number;
      retries: number;
      latestObs: ReconciledOutcomeRow | undefined;
      latestVerdict: ReconciledOutcomeRow | undefined;
    }

    const statsByKey = new Map<string, StatAccumulator>();
    const diagnostics: SimMemoryRejectedRowDiagnostic[] = [];
    const getOrCreateAccumulator = (
      recordId: string,
      revision: number,
      identity: CanonicalStoredIdentity,
    ): StatAccumulator => {
      const statKey = frameKey(recordId, revision, identity.providerInstanceKey, identity.model);
      let acc = statsByKey.get(statKey);
      if (acc === undefined) {
        acc = {
          recordId,
          revision,
          identity,
          injections: 0,
          passes: 0,
          fails: 0,
          retries: 0,
          latestObs: undefined,
          latestVerdict: undefined,
        };
        statsByKey.set(statKey, acc);
      }
      return acc;
    };

    const injectionScan = yield* selectAcceptedInjectionsForRecordsRaw(recordIdsJson);
    for (const diag of injectionScan.diagnostics) {
      if (diag.revision === null || dedupedTargets.has(frameKey(diag.recordId, diag.revision))) {
        diagnostics.push(diag);
      }
    }
    for (const entry of injectionScan.accepted) {
      if (!dedupedTargets.has(frameKey(entry.recordId, entry.revision))) continue;
      const acc = getOrCreateAccumulator(entry.recordId, entry.revision, entry.identity);
      acc.injections += 1;
    }

    const rawOutcomeRows = yield* sql`
      WITH target_pairs(record_id, revision) AS (
        SELECT DISTINCT
          ${STORED_IDENTITY_JSON_EXPR},
          CAST(json_extract(value, '$.revision') AS INTEGER)
        FROM json_each(${targetsJson})
      )
      SELECT ${outcomeSelectColumns("o")}
      FROM target_pairs t
      JOIN sim_memory_model_outcomes o
        ON o.record_id = t.record_id
       AND (
         (typeof(o.revision) = 'integer' AND o.revision = t.revision)
         OR typeof(o.revision) != 'integer'
         OR o.revision < 1
         OR o.revision > 9007199254740991
       )
    `;
    const winningOutcomes = new Map<string, ReconciledOutcomeRow>();
    for (const rawRow of rawOutcomeRows) {
      const inspection = inspectStoredOutcomeRow(rawRow);
      if (!inspection.ok) {
        diagnostics.push(inspection.diagnostic);
        continue;
      }
      const candidate = inspection.entry;
      if (!dedupedTargets.has(frameKey(candidate.recordId, candidate.revision))) continue;
      const outcomeKey = frameKey(
        candidate.recordId,
        candidate.revision,
        candidate.identity.providerInstanceKey,
        candidate.identity.model,
        candidate.evidenceKey,
      );
      const existing = winningOutcomes.get(outcomeKey);
      if (existing === undefined || compareOutcomePrecedence(candidate, existing) > 0) {
        winningOutcomes.set(outcomeKey, candidate);
      }
    }

    for (const entry of winningOutcomes.values()) {
      const acc = getOrCreateAccumulator(entry.recordId, entry.revision, entry.identity);
      if (entry.result === "pass") acc.passes += 1;
      else if (entry.result === "fail") acc.fails += 1;
      else if (entry.result === "retry") acc.retries += 1;

      if (acc.latestObs === undefined || compareOutcomeRecency(entry, acc.latestObs) > 0) {
        acc.latestObs = entry;
      }
      if (
        (entry.result === "pass" || entry.result === "fail") &&
        (acc.latestVerdict === undefined || compareOutcomeRecency(entry, acc.latestVerdict) > 0)
      ) {
        acc.latestVerdict = entry;
      }
    }

    const earlierFailStatKeys = new Set<string>();
    if (statsByKey.size > 0) {
      const rawEarlierRows = yield* sql`
        WITH RECURSIVE
          target_pairs(record_id, revision) AS (
            SELECT DISTINCT
              ${STORED_IDENTITY_JSON_EXPR},
              CAST(json_extract(value, '$.revision') AS INTEGER)
            FROM json_each(${targetsJson})
          ),
          lineage(root_record_id, target_revision, ancestor_record_id) AS (
            SELECT
              t.record_id,
              t.revision,
              r.supersedes_id
            FROM target_pairs t
            JOIN sim_memory_records r ON r.record_id = t.record_id
            WHERE r.supersedes_id IS NOT NULL
              AND r.supersedes_id != t.record_id
            UNION
            SELECT
              l.root_record_id,
              l.target_revision,
              r.supersedes_id
            FROM lineage l
            JOIN sim_memory_records r ON r.record_id = l.ancestor_record_id
            WHERE r.supersedes_id IS NOT NULL
              AND r.supersedes_id != l.root_record_id
          ),
          earlier_fail_scopes AS (
            SELECT DISTINCT
              t.record_id AS root_record_id,
              t.revision AS target_revision,
              o.record_id AS source_record_id,
              o.revision AS source_revision
            FROM target_pairs t
            JOIN sim_memory_model_outcomes o
              ON o.result = 'fail'
             AND o.record_id = t.record_id
             AND o.revision < t.revision
            UNION
            SELECT DISTINCT
              l.root_record_id AS root_record_id,
              l.target_revision AS target_revision,
              o.record_id AS source_record_id,
              o.revision AS source_revision
            FROM lineage l
            JOIN sim_memory_model_outcomes o
              ON o.result = 'fail'
             AND o.record_id = l.ancestor_record_id
          )
        SELECT
          typeof(efs.root_record_id) AS "rootRecordIdType",
          CASE WHEN typeof(efs.root_record_id) IN ('text', 'blob') THEN hex(CAST(efs.root_record_id AS BLOB)) ELSE NULL END AS "rootRecordIdHex",
          efs.target_revision AS "targetRevision",
          ${outcomeSelectColumns("o")}
        FROM earlier_fail_scopes efs
        JOIN sim_memory_model_outcomes o
          ON o.record_id = efs.source_record_id
         AND o.revision = efs.source_revision
      `;
      const winningEarlier = new Map<
        string,
        {
          readonly rootRecordId: string;
          readonly targetRevision: number;
          readonly entry: ReconciledOutcomeRow;
        }
      >();
      for (const rawRow of rawEarlierRows) {
        const inspection = inspectStoredOutcomeRow(rawRow);
        if (!inspection.ok) {
          diagnostics.push(inspection.diagnostic);
          continue;
        }
        const obj = asRawRowObject(rawRow);
        if (obj === null) continue;
        const decodedRoot = decodeStoredUnicodeField(
          readRawString(obj, "rootRecordIdType"),
          readRawNullableString(obj, "rootRecordIdHex"),
        );
        const targetRevision = readRawNullableNumber(obj, "targetRevision");
        if (!decodedRoot.ok || targetRevision === null || !isPositiveInteger(targetRevision)) {
          continue;
        }
        const candidate = inspection.entry;
        const earlierKey = frameKey(
          decodedRoot.value,
          targetRevision,
          candidate.recordId,
          candidate.revision,
          candidate.identity.providerInstanceKey,
          candidate.identity.model,
          candidate.evidenceKey,
        );
        const existing = winningEarlier.get(earlierKey);
        if (existing === undefined || compareOutcomePrecedence(candidate, existing.entry) > 0) {
          winningEarlier.set(earlierKey, {
            rootRecordId: decodedRoot.value,
            targetRevision,
            entry: candidate,
          });
        }
      }
      for (const item of winningEarlier.values()) {
        if (item.entry.result === "fail") {
          earlierFailStatKeys.add(
            frameKey(
              item.rootRecordId,
              item.targetRevision,
              item.entry.identity.providerInstanceKey,
              item.entry.identity.model,
            ),
          );
        }
      }
    }

    const sortedAccumulators = [...statsByKey.values()].toSorted((a, b) => {
      const recCmp = compareUtf8Binary(a.recordId, b.recordId);
      if (recCmp !== 0) return recCmp;
      if (a.revision !== b.revision) return a.revision - b.revision;
      const modelCmp = compareUtf8Binary(a.identity.model, b.identity.model);
      if (modelCmp !== 0) return modelCmp;
      return compareUtf8Binary(a.identity.providerInstanceKey, b.identity.providerInstanceKey);
    });

    const entries = yield* Effect.forEach(sortedAccumulators, (acc) => {
      const statKey = frameKey(
        acc.recordId,
        acc.revision,
        acc.identity.providerInstanceKey,
        acc.identity.model,
      );
      const latestVerdictResult = acc.latestVerdict?.result;
      const latestVerdict =
        latestVerdictResult === "pass" || latestVerdictResult === "fail"
          ? latestVerdictResult
          : null;
      const normalizedSummary =
        acc.latestObs === undefined
          ? undefined
          : normalizeSimMemoryText(acc.latestObs.summary).slice(0, SIM_MEMORY_MAX_DETAIL_LENGTH);
      const normalizedObservedAt =
        acc.latestObs === undefined
          ? undefined
          : (tryNormalizeIsoDateTimeUtc(acc.latestObs.observedAt) ?? undefined);
      const statInput = {
        model: acc.identity.model,
        ...(acc.identity.providerInstanceId === undefined
          ? {}
          : { providerInstanceId: acc.identity.providerInstanceId }),
        injections: acc.injections,
        passes: acc.passes,
        fails: acc.fails,
        retries: acc.retries,
        transferStatus: deriveTransferStatus(latestVerdict, earlierFailStatKeys.has(statKey)),
        ...(normalizedSummary !== undefined && normalizedSummary.length > 0
          ? { lastObservedSummary: normalizedSummary }
          : {}),
        ...(normalizedObservedAt === undefined ? {} : { lastObservedAt: normalizedObservedAt }),
      };
      return decodeModelStat(statInput).pipe(
        Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError("SimModelStat", cause)),
        Effect.map((stat) => ({
          recordId: acc.recordId,
          revision: acc.revision,
          stat,
        })),
      );
    });

    return {
      entries,
      diagnostics: normalizeDiagnostics(diagnostics),
    };
  });

  const service = SimMemoryRepository.of({
    getRecordById: Effect.fn("SimMemoryRepository.getRecordById")(function (recordId) {
      return selectRecordByIdRaw(recordId).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          toSqlOrDecodeError("SimMemoryRepository.getRecordById", "SimMemoryRecordRow"),
        ),
      );
    }),

    listProjectOwnership: Effect.fn("SimMemoryRepository.listProjectOwnership")(
      function* (projectId) {
        const rows = yield* sql`
        SELECT ${recordSelectColumns()} FROM sim_memory_records
        WHERE project_id = ${encodeUnicodeIdentityForStorage(projectId).value}
          OR origin_project_id = ${encodeUnicodeIdentityForStorage(projectId).value}
          OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.hiddenLessons') AS alias
                     WHERE alias.value ->> 'projectId' = ${projectId})
          OR EXISTS (SELECT 1 FROM json_each(pending_json, '$.patches') AS patch
                     WHERE patch.value ->> 'projectId' = ${projectId})
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.listProjectOwnership", "SimMemoryRecordRow"),
          ),
        );
        return yield* Effect.forEach(rows, decodeSingleStoredRecordRow);
      },
    ),

    getRecordByRequestKey: Effect.fn("SimMemoryRepository.getRecordByRequestKey")(function* (key) {
      const rows = yield* sql`
        SELECT ${recordSelectColumns()}
        FROM sim_memory_records
        WHERE (
          json_type(payload_json, '$.receipts') = 'object'
          AND EXISTS (
            SELECT 1 FROM json_each(payload_json, '$.receipts') AS receipt
            WHERE receipt.key = ${key} AND receipt.type = 'object'
          )
        )
          OR json_extract(pending_json, '$.request.key') = ${key}
        LIMIT 2
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          toSqlOrDecodeError("SimMemoryRepository.getRecordByRequestKey", "SimMemoryRecordRow"),
        ),
      );
      if (rows.length > 1) {
        return yield* new PersistenceSqlError({
          operation: "SimMemoryRepository.getRecordByRequestKey",
          detail: "Multiple rows claim the same service request",
        });
      }
      return rows[0] === undefined
        ? Option.none<SimMemoryRecordRow>()
        : Option.some(yield* decodeSingleStoredRecordRow(rows[0]));
    }),

    getRecordByOriginProjectLesson: Effect.fn("SimMemoryRepository.getRecordByOriginProjectLesson")(
      function ({ originProjectId, lessonId }) {
        return Effect.gen(function* () {
          const { matches, diagnostics } = yield* selectReconciledRecordsByOriginProjectLessonRaw(
            originProjectId,
            lessonId,
          );
          yield* emitRejectedIdentityDiagnostics(
            "SimMemoryRepository.getRecordByOriginProjectLesson",
            diagnostics,
          );
          const winner = matches[0];
          return winner === undefined
            ? Option.none<SimMemoryRecordRow>()
            : Option.some(winner.record);
        }).pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(
            toSqlOrDecodeError(
              "SimMemoryRepository.getRecordByOriginProjectLesson",
              "SimMemoryRecordRow",
            ),
          ),
        );
      },
    ),

    listRecords: Effect.fn("SimMemoryRepository.listRecords")(function* (filter) {
      const scope = filter?.scope ?? null;
      const projectIds = filter?.projectIds;
      const includeGlobal = filter?.includeGlobal === true ? 1 : 0;
      const statuses = filter?.statuses;
      const onlyPending = filter?.onlyPending === true ? 1 : 0;

      if (statuses !== undefined && statuses.length === 0) {
        return [];
      }
      if (
        projectIds !== undefined &&
        projectIds.length === 0 &&
        scope !== "global" &&
        includeGlobal === 0
      ) {
        return [];
      }

      const normalizedProjectIds =
        projectIds === undefined
          ? []
          : yield* Effect.forEach(projectIds, (pid) =>
              normalizeProjectId(pid, "SimMemoryRepository.listRecords.projectIds"),
            );
      const normalizedProjectIdSet = new Set<ProjectId>(normalizedProjectIds);
      const hasProjectFilter = projectIds !== undefined ? 1 : 0;
      const hasBlobProjectFilter = normalizedProjectIds.some((pid) => hasUnpairedSurrogate(pid))
        ? 1
        : 0;
      const projectIdsJson = yield* encodeStoredIdentitiesJson(normalizedProjectIds).pipe(
        Effect.mapError(
          toSqlOrDecodeError("SimMemoryRepository.listRecords", "SimMemoryListRecordsFilter"),
        ),
      );
      const hasStatusFilter = statuses !== undefined ? 1 : 0;
      const statusesJson = yield* encodeStringArrayJson(statuses ?? []).pipe(
        Effect.mapError(
          toSqlOrDecodeError("SimMemoryRepository.listRecords", "SimMemoryListRecordsFilter"),
        ),
      );

      const isFiltered =
        scope !== null || hasProjectFilter === 1 || hasStatusFilter === 1 || onlyPending === 1;

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rawRows = yield* sql`
              SELECT ${recordSelectColumns()}
              FROM sim_memory_records
              WHERE (${scope} IS NULL OR scope = ${scope})
                AND (
                  ${hasProjectFilter} = 0
                  OR (
                    ${includeGlobal} = 1 AND scope = 'global'
                  )
                  OR (
                    scope = 'project'
                    AND project_id IS NOT NULL
                    AND (
                      project_id IN (
                        SELECT ${STORED_IDENTITY_JSON_EXPR}
                        FROM json_each(${projectIdsJson})
                      )
                      OR (
                        typeof(project_id) = 'text'
                        AND EXISTS (
                          SELECT 1
                          FROM json_each(${projectIdsJson}) je
                          WHERE json_extract(je.value, '$.t') = 'text'
                            AND instr(CAST(project_id AS BLOB), unhex(json_extract(je.value, '$.h'))) > 0
                        )
                      )
                      OR (
                        ${hasBlobProjectFilter} = 1
                        AND typeof(project_id) = 'blob'
                      )
                    )
                  )
                )
                AND (
                  ${hasStatusFilter} = 0
                  OR status IN (SELECT value FROM json_each(${statusesJson}))
                )
                AND (${onlyPending} = 0 OR pending_json IS NOT NULL)
              ORDER BY ${sqlInstantOrderKey("updated_at")} DESC, record_id ASC
            `;

            const filteredValid: ReconciledRecordRow[] = [];
            const filteredValidRecordIds = new Set<string>();
            const diagnostics: SimMemoryRejectedRowDiagnostic[] = [];
            for (const rawRow of rawRows) {
              const inspection = inspectStoredRecordRow(rawRow);
              if (!inspection.ok) {
                if (hasProjectFilter === 0) {
                  diagnostics.push(inspection.diagnostic);
                } else {
                  const matchesGlobal = includeGlobal === 1 && inspection.rawScope === "global";
                  const matchesProject =
                    inspection.rawScope === "project" &&
                    (inspection.decodedProjectId === undefined ||
                      normalizedProjectIdSet.has(inspection.decodedProjectId));
                  if (matchesGlobal || matchesProject) {
                    diagnostics.push(inspection.diagnostic);
                  }
                }
                continue;
              }
              if (hasProjectFilter === 1) {
                const matchesGlobal = includeGlobal === 1 && inspection.record.scope === "global";
                const matchesProject =
                  inspection.record.scope === "project" &&
                  inspection.record.projectId !== null &&
                  normalizedProjectIdSet.has(inspection.record.projectId);
                if (!matchesGlobal && !matchesProject) {
                  continue;
                }
              }
              filteredValid.push(inspection);
              filteredValidRecordIds.add(inspection.record.recordId);
            }

            const candidateLessonIds = new Set<string>();
            for (const entry of filteredValid) {
              if (entry.record.originProjectId !== null) {
                candidateLessonIds.add(entry.record.lessonId);
              }
            }

            const shadowedRecordIds = new Set<string>();
            if (candidateLessonIds.size > 0) {
              const originGroups = new Map<string, ReconciledRecordRow[]>();
              const addOriginCandidate = (entry: ReconciledRecordRow) => {
                if (entry.record.originProjectId === null) return;
                const key = frameKey(entry.record.originProjectId, entry.record.lessonId);
                let group = originGroups.get(key);
                if (group === undefined) {
                  group = [];
                  originGroups.set(key, group);
                }
                group.push(entry);
              };
              if (!isFiltered) {
                for (const entry of filteredValid) {
                  addOriginCandidate(entry);
                }
              } else {
                const candidateLessonIdsJson = yield* encodeStoredIdentitiesJson([
                  ...candidateLessonIds,
                ]);
                const siblingRows = yield* sql`
                  SELECT ${recordSelectColumns()}
                  FROM sim_memory_records
                  WHERE origin_project_id IS NOT NULL
                    AND lesson_id IN (
                      SELECT ${STORED_IDENTITY_JSON_EXPR}
                      FROM json_each(${candidateLessonIdsJson})
                    )
                `;
                for (const rawSibling of siblingRows) {
                  const siblingInspection = inspectStoredRecordRow(rawSibling);
                  if (siblingInspection.ok) {
                    addOriginCandidate(siblingInspection);
                  }
                }
              }

              for (const group of originGroups.values()) {
                if (group.length <= 1) continue;
                const storedOrigin = encodeUnicodeIdentityForStorage(
                  group[0]!.record.originProjectId!,
                );
                const sorted = group.toSorted((a, b) =>
                  compareOriginProjectRecordWinner(a, b, storedOrigin),
                );
                for (let i = 1; i < sorted.length; i += 1) {
                  const loser = sorted[i]!;
                  shadowedRecordIds.add(loser.record.recordId);
                  if (!isFiltered || filteredValidRecordIds.has(loser.record.recordId)) {
                    diagnostics.push(buildDuplicateOriginDiagnostic(loser));
                  }
                }
              }
            }

            const surviving = filteredValid
              .filter((entry) => !shadowedRecordIds.has(entry.record.recordId))
              .toSorted((a, b) => {
                const instantCmp = compareUtf8Binary(b.orderKey, a.orderKey);
                if (instantCmp !== 0) return instantCmp;
                return compareUtf8Binary(a.record.recordId, b.record.recordId);
              })
              .map((entry) => entry.record) as ReadonlyArray<SimMemoryRecordRow>;

            return {
              records: surviving,
              diagnostics: normalizeDiagnostics(diagnostics),
            };
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.tap(({ diagnostics }) =>
            emitRejectedIdentityDiagnostics("SimMemoryRepository.listRecords", diagnostics),
          ),
          Effect.map(({ records }) => records),
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.listRecords", "SimMemoryRecordRow"),
          ),
        );
    }),

    insertRecord: Effect.fn("SimMemoryRepository.insertRecord")(function (input) {
      return sql
        .withTransaction(
          Effect.gen(function* () {
            const record = yield* validateInsertRecordRaw(input, input.supersedesId ?? null);
            const { existing, group } = yield* inspectInsertDestinationRaw(record);
            if (group && group.matches.length > 1 && record.originProjectId !== null) {
              yield* repairOriginProjectLessonGroupRaw(
                record.originProjectId,
                record.lessonId,
                group,
              );
            } else if (existing !== undefined) {
              return { status: "already_exists", existing } satisfies SimMemoryInsertResult;
            } else {
              const inserted = yield* insertRecordRowRaw(record, group?.rejectedExactOriginRowId);
              if (Option.isSome(inserted)) {
                return {
                  status: "inserted",
                  record: inserted.value,
                } satisfies SimMemoryInsertResult;
              }
            }
            const { existing: conflict } = yield* inspectInsertDestinationRaw(record);
            if (conflict !== undefined) {
              return {
                status: "already_exists",
                existing: conflict,
              } satisfies SimMemoryInsertResult;
            }
            return yield* new PersistenceSqlError({
              operation: "SimMemoryRepository.insertRecord",
              detail: "Record conflict without existing row",
            });
          }),
        )
        .pipe(
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.insertRecord", "SimMemoryRecordRow"),
          ),
        );
    }),

    updateRecordCas: Effect.fn("SimMemoryRepository.updateRecordCas")(function* (input) {
      const nextRevision = input.nextRevision ?? input.expectedRevision + 1;
      if (
        !isPositiveInteger(input.expectedRevision) ||
        !isPositiveInteger(nextRevision) ||
        nextRevision < input.expectedRevision
      ) {
        return yield* new PersistenceSqlError({
          operation: "SimMemoryRepository.updateRecordCas",
          detail: "Invalid CAS revision bounds",
        });
      }
      const updatedAt = yield* normalizeIsoDateTimeUtc(
        input.updatedAt,
        "SimMemoryRepository.updateRecordCas",
      );
      const inputOriginProjectId =
        input.originProjectId === undefined
          ? undefined
          : yield* normalizeOptionalProjectId(
              input.originProjectId,
              "SimMemoryRepository.updateRecordCas.originProjectId",
            );
      const inputProjectId =
        input.projectId === undefined
          ? undefined
          : yield* normalizeOptionalProjectId(
              input.projectId,
              "SimMemoryRepository.updateRecordCas.projectId",
            );
      const storedRecordId = encodeUnicodeIdentityForStorage(input.recordId);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const currentOption = yield* selectRecordByIdRaw(input.recordId);
            if (Option.isNone(currentOption)) {
              return { status: "not_found" } satisfies SimMemoryCasResult;
            }
            const current = currentOption.value;
            if (current.revision !== input.expectedRevision) {
              return {
                status: "revision_conflict",
                current,
              } satisfies SimMemoryCasResult;
            }
            const normalizedExpectedPendingJson = normalizeExpectedPendingJson(
              input.expectedPendingJson,
            );
            if (
              normalizedExpectedPendingJson !== undefined &&
              current.pendingJson !== normalizedExpectedPendingJson
            ) {
              return {
                status: "pending_conflict",
                current,
              } satisfies SimMemoryCasResult;
            }

            const lessonId = input.lessonId ?? current.lessonId;
            const storedLessonId = encodeUnicodeIdentityForStorage(lessonId);
            const originProjectId =
              inputOriginProjectId !== undefined ? inputOriginProjectId : current.originProjectId;
            const storedOriginProjectId = encodeOptionalUnicodeIdentityForStorage(originProjectId);
            const projectId = inputProjectId !== undefined ? inputProjectId : current.projectId;
            const storedProjectId = encodeOptionalUnicodeIdentityForStorage(projectId);
            const scope = input.scope ?? current.scope;
            const status = input.status ?? current.status;
            let supersedesId =
              input.supersedesId !== undefined ? input.supersedesId : current.supersedesId;
            const contentHash = input.contentHash ?? current.contentHash;
            const storedContentHash = encodeUnicodeIdentityForStorage(contentHash);
            const payloadJson = normalizeOptionalJsonForStorage(
              input.payloadJson !== undefined ? input.payloadJson : current.payloadJson,
            );
            const pendingJson = normalizeOptionalJsonForStorage(
              input.pendingJson !== undefined ? input.pendingJson : current.pendingJson,
            );
            yield* validateRecordFields("SimMemoryRepository.updateRecordCas", {
              recordId: input.recordId,
              lessonId,
              contentHash,
              scope,
              status,
              projectId,
              payloadJson,
              pendingJson,
            });
            if (nextRevision === input.expectedRevision) {
              const hasContentOrMetadataChange =
                lessonId !== current.lessonId ||
                originProjectId !== current.originProjectId ||
                projectId !== current.projectId ||
                scope !== current.scope ||
                status !== current.status ||
                supersedesId !== current.supersedesId ||
                contentHash !== current.contentHash ||
                (payloadJson !== current.payloadJson &&
                  !(
                    input.finalizeReceiptOnly === true &&
                    typeof normalizedExpectedPendingJson === "string" &&
                    pendingJson === null
                  ));
              if (
                normalizedExpectedPendingJson === undefined ||
                pendingJson === current.pendingJson ||
                hasContentOrMetadataChange
              ) {
                return yield* new PersistenceSqlError({
                  operation: "SimMemoryRepository.updateRecordCas",
                  detail:
                    "Same-revision CAS update requires a guarded pending intent change without content or metadata changes",
                });
              }
            }
            const lastRequestId =
              input.lastRequestId !== undefined ? input.lastRequestId : current.lastRequestId;
            const storedLastRequestId = encodeOptionalUnicodeIdentityForStorage(lastRequestId);

            const sameOriginLesson =
              current.originProjectId === originProjectId && current.lessonId === lessonId;
            if (current.originProjectId !== null) {
              const currentGroup = yield* selectReconciledRecordsByOriginProjectLessonRaw(
                current.originProjectId,
                current.lessonId,
              );
              if (currentGroup.matches.length > 0) {
                if (currentGroup.matches[0]?.record.recordId !== input.recordId) {
                  return yield* new PersistenceSqlError({
                    operation: "SimMemoryRepository.updateRecordCas",
                    detail:
                      "UNIQUE constraint failed: sim_memory_records.origin_project_id, sim_memory_records.lesson_id",
                  });
                }
                const repaired = yield* repairOriginProjectLessonGroupRaw(
                  current.originProjectId,
                  current.lessonId,
                  currentGroup,
                );
                if (input.supersedesId === undefined) {
                  supersedesId = repaired.winnerSupersedesId;
                }
              }
            }
            if (originProjectId !== null && !sameOriginLesson) {
              const destination = yield* selectReconciledRecordsByOriginProjectLessonRaw(
                originProjectId,
                lessonId,
              );
              if (destination.matches.length > 0) {
                return yield* new PersistenceSqlError({
                  operation: "SimMemoryRepository.updateRecordCas",
                  detail:
                    "UNIQUE constraint failed: sim_memory_records.origin_project_id, sim_memory_records.lesson_id",
                });
              }
              yield* releaseRejectedOriginSlotRaw(destination.rejectedExactOriginRowId);
            }
            if (
              supersedesId !== null &&
              (supersedesId === input.recordId ||
                (yield* chainReachesAnyRaw(supersedesId, new Set([input.recordId]))))
            ) {
              return yield* new PersistenceSqlError({
                operation: "SimMemoryRepository.updateRecordCas",
                detail: "Lineage cycle detected in supersedes_id",
              });
            }
            const storedSupersedesId = encodeOptionalUnicodeIdentityForStorage(supersedesId);

            const checkPendingMode =
              normalizedExpectedPendingJson === undefined
                ? 0
                : normalizedExpectedPendingJson === null
                  ? 1
                  : 2;
            const expectedPendingValue =
              typeof normalizedExpectedPendingJson === "string"
                ? normalizedExpectedPendingJson
                : null;

            const rows = yield* sql`
              UPDATE sim_memory_records
              SET
                lesson_id = ${storedLessonId.value},
                origin_project_id = ${storedOriginProjectId},
                project_id = ${storedProjectId},
                scope = ${scope},
                status = ${status},
                supersedes_id = ${storedSupersedesId},
                revision = ${nextRevision},
                content_hash = ${storedContentHash.value},
                payload_json = ${payloadJson},
                pending_json = ${pendingJson},
                last_request_id = ${storedLastRequestId},
                updated_at = ${updatedAt}
              WHERE record_id = ${storedRecordId.value}
                AND typeof(revision) = 'integer'
                AND revision = ${input.expectedRevision}
                AND (
                  ${checkPendingMode} = 0
                  OR (${checkPendingMode} = 1 AND pending_json IS NULL)
                  OR (${checkPendingMode} = 2 AND pending_json = ${expectedPendingValue})
                )
              RETURNING ${recordSelectColumns()}
            `;

            const updated = rows[0];
            if (updated !== undefined) {
              const decoded = yield* decodeSingleStoredRecordRow(updated);
              return { status: "updated", record: decoded } satisfies SimMemoryCasResult;
            }

            return yield* Effect.fail(
              new TransactionAbortSentinel({ status: "pending_conflict", current }),
            );
          }),
        )
        .pipe(
          Effect.catchIf(
            (cause) => cause instanceof TransactionAbortSentinel,
            (sentinel) => Effect.succeed<SimMemoryCasResult>(sentinel.result),
          ),
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.updateRecordCas", "SimMemoryRecordRow"),
          ),
        );
    }),

    supersedeRecordCas: Effect.fn("SimMemoryRepository.supersedeRecordCas")(function* (input) {
      const nextSupersededRevision = input.nextSupersededRevision ?? input.expectedRevision + 1;
      if (
        !isPositiveInteger(input.expectedRevision) ||
        !isPositiveInteger(nextSupersededRevision) ||
        nextSupersededRevision <= input.expectedRevision
      ) {
        return yield* new PersistenceSqlError({
          operation: "SimMemoryRepository.supersedeRecordCas",
          detail: "Invalid CAS revision bounds",
        });
      }
      const updatedAt = yield* normalizeIsoDateTimeUtc(
        input.updatedAt,
        "SimMemoryRepository.supersedeRecordCas",
      );
      const storedSupersededId = encodeUnicodeIdentityForStorage(input.supersededId);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const currentOption = yield* selectRecordByIdRaw(input.supersededId);
            if (Option.isNone(currentOption)) {
              return yield* Effect.fail(new TransactionAbortSentinel({ status: "not_found" }));
            }
            const current = currentOption.value;
            if (current.revision !== input.expectedRevision) {
              return yield* Effect.fail(
                new TransactionAbortSentinel({ status: "revision_conflict", current }),
              );
            }
            const normalizedExpectedPendingJson = normalizeExpectedPendingJson(
              input.expectedPendingJson,
            );
            if (
              normalizedExpectedPendingJson !== undefined &&
              current.pendingJson !== normalizedExpectedPendingJson
            ) {
              return yield* Effect.fail(
                new TransactionAbortSentinel({ status: "pending_conflict", current }),
              );
            }
            if (current.status === "superseded") {
              return yield* Effect.fail(
                new TransactionAbortSentinel({ status: "already_superseded", current }),
              );
            }
            const currentGroup =
              current.originProjectId === null
                ? undefined
                : yield* selectReconciledRecordsByOriginProjectLessonRaw(
                    current.originProjectId,
                    current.lessonId,
                  );
            if (
              currentGroup &&
              currentGroup.matches.length > 1 &&
              currentGroup.matches[0]?.record.recordId !== current.recordId
            ) {
              return yield* new PersistenceSqlError({
                operation: "SimMemoryRepository.supersedeRecordCas",
                detail:
                  "UNIQUE constraint failed: sim_memory_records.origin_project_id, sim_memory_records.lesson_id",
              });
            }

            if (input.replacement.recordId === input.supersededId) {
              return yield* new PersistenceSqlError({
                operation: "SimMemoryRepository.supersedeRecordCas",
                detail: "Record cannot supersede itself",
              });
            }
            const replacement = yield* validateInsertRecordRaw(
              input.replacement,
              input.supersededId,
            );
            const destination = yield* inspectInsertDestinationRaw(replacement);
            if (destination.existing !== undefined) {
              return yield* Effect.fail(
                new TransactionAbortSentinel({
                  status: "already_exists",
                  existing: destination.existing,
                }),
              );
            }

            if (
              current.originProjectId !== null &&
              currentGroup &&
              currentGroup.matches.length > 1
            ) {
              yield* repairOriginProjectLessonGroupRaw(
                current.originProjectId,
                current.lessonId,
                currentGroup,
              );
            }

            const checkPendingMode =
              normalizedExpectedPendingJson === undefined
                ? 0
                : normalizedExpectedPendingJson === null
                  ? 1
                  : 2;
            const expectedPendingValue =
              typeof normalizedExpectedPendingJson === "string"
                ? normalizedExpectedPendingJson
                : null;
            const supersededPendingJson = normalizeOptionalJsonForStorage(
              input.supersededPendingJson !== undefined
                ? input.supersededPendingJson
                : current.pendingJson,
            );
            const supersededPayloadJson = normalizeOptionalJsonForStorage(
              input.supersededPayloadJson ?? null,
            );
            const supersededLastRequestId =
              input.supersededLastRequestId !== undefined
                ? input.supersededLastRequestId
                : current.lastRequestId;
            const storedSupersededLastRequestId =
              encodeOptionalUnicodeIdentityForStorage(supersededLastRequestId);

            const updatedRows = yield* sql`
              UPDATE sim_memory_records
              SET
                status = 'superseded',
                revision = ${nextSupersededRevision},
                payload_json = COALESCE(${supersededPayloadJson}, payload_json),
                pending_json = ${supersededPendingJson},
                last_request_id = ${storedSupersededLastRequestId},
                updated_at = ${updatedAt}
              WHERE record_id = ${storedSupersededId.value}
                AND typeof(revision) = 'integer'
                AND revision = ${input.expectedRevision}
                AND status != 'superseded'
                AND (
                  ${checkPendingMode} = 0
                  OR (${checkPendingMode} = 1 AND pending_json IS NULL)
                  OR (${checkPendingMode} = 2 AND pending_json = ${expectedPendingValue})
                )
              RETURNING ${recordSelectColumns()}
            `;

            const updatedFirst = updatedRows[0];
            if (updatedFirst === undefined) {
              return yield* Effect.fail(
                new TransactionAbortSentinel({ status: "pending_conflict", current }),
              );
            }

            const superseded = yield* decodeSingleStoredRecordRow(updatedFirst);
            const insertedReplacement = yield* insertRecordRowRaw(
              replacement,
              destination.group?.rejectedExactOriginRowId,
            );
            if (Option.isNone(insertedReplacement)) {
              // The destination was clear before any writes. A conflict seen now would roll back.
              return yield* new PersistenceSqlError({
                operation: "SimMemoryRepository.supersedeRecordCas",
                detail: "Replacement insert did not write a row",
              });
            }

            return {
              status: "superseded",
              superseded,
              replacement: insertedReplacement.value,
            } satisfies SimMemorySupersedeResult;
          }),
        )
        .pipe(
          Effect.catchIf(
            (cause) => cause instanceof TransactionAbortSentinel,
            (sentinel) => Effect.succeed<SimMemorySupersedeResult>(sentinel.result),
          ),
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.supersedeRecordCas", "SimMemoryRecordRow"),
          ),
        );
    }),

    recordInjections: Effect.fn("SimMemoryRepository.recordInjections")(function* (input) {
      const threadId = yield* normalizeThreadId(
        input.threadId,
        "SimMemoryRepository.recordInjections.threadId",
      );
      const storedThreadId = encodeUnicodeIdentityForStorage(threadId);
      const runId = yield* normalizeRunId(
        input.runId,
        "SimMemoryRepository.recordInjections.runId",
      );
      const storedRunId = encodeUnicodeIdentityForStorage(runId);
      const model = yield* normalizeModel(
        input.model,
        "SimMemoryRepository.recordInjections.model",
      );
      const storedModel = encodeUnicodeIdentityForStorage(model);
      const providerInstanceId = yield* normalizeOptionalProviderInstanceId(
        input.providerInstanceId,
        "SimMemoryRepository.recordInjections.providerInstanceId",
      );
      const injectedAt = yield* normalizeIsoDateTimeUtc(
        input.injectedAt,
        "SimMemoryRepository.recordInjections",
      );
      if (input.records.length === 0) {
        return { insertedRecordIds: [] };
      }
      for (const entry of input.records) {
        if (!isPositiveInteger(entry.revision)) {
          return yield* new PersistenceSqlError({
            operation: "SimMemoryRepository.recordInjections",
            detail: `Invalid injection revision for record ${entry.recordId}: ${String(entry.revision)}`,
          });
        }
      }

      const providerInstanceKey = toProviderInstanceKey(providerInstanceId);
      const storedProvider = encodeUnicodeIdentityForStorage(providerInstanceKey);
      const incomingRecordIds = new Set(input.records.map((entry) => entry.recordId));

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* reconcileRunInjectionsRaw({
              threadId,
              storedThreadId,
              runId,
              storedRunId,
              providerInstanceKey,
              storedProvider,
              model,
              storedModel,
              incomingRecordIds,
            });
            const recordedIds = new Set(existing.map((row) => row.recordId));
            const insertedRecordIds: string[] = [];
            for (const entry of input.records) {
              if (recordedIds.has(entry.recordId)) continue;
              const storedRecordId = encodeUnicodeIdentityForStorage(entry.recordId);
              yield* writeOneRow(
                sql`
                INSERT INTO sim_memory_injections (
                  thread_id,
                  run_id,
                  provider_instance_id,
                  model,
                  record_id,
                  revision,
                  injected_at
                )
                VALUES (
                  ${storedThreadId.value},
                  ${storedRunId.value},
                  ${storedProvider.value},
                  ${storedModel.value},
                  ${storedRecordId.value},
                  ${entry.revision},
                  ${injectedAt}
                )
              `,
                "SimMemoryRepository.recordInjections",
              );
              recordedIds.add(entry.recordId);
              insertedRecordIds.push(entry.recordId);
            }
            return { insertedRecordIds } satisfies SimMemoryRecordInjectionsResult;
          }),
        )
        .pipe(
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.recordInjections", "SimMemoryInjectionRow"),
          ),
        );
    }),

    listInjectionsForRun: Effect.fn("SimMemoryRepository.listInjectionsForRun")(function* (input) {
      const threadId = yield* normalizeThreadId(
        input.threadId,
        "SimMemoryRepository.listInjectionsForRun.threadId",
      );
      const storedThreadId = encodeUnicodeIdentityForStorage(threadId);
      const runId = yield* normalizeRunId(
        input.runId,
        "SimMemoryRepository.listInjectionsForRun.runId",
      );
      const storedRunId = encodeUnicodeIdentityForStorage(runId);
      const model = yield* normalizeModel(
        input.model,
        "SimMemoryRepository.listInjectionsForRun.model",
      );
      const storedModel = encodeUnicodeIdentityForStorage(model);
      const providerInstanceId = yield* normalizeOptionalProviderInstanceId(
        input.providerInstanceId,
        "SimMemoryRepository.listInjectionsForRun.providerInstanceId",
      );
      const providerInstanceKey = toProviderInstanceKey(providerInstanceId);
      const storedProvider = encodeUnicodeIdentityForStorage(providerInstanceKey);
      return yield* selectReconciledRunInjectionsRaw({
        threadId,
        storedThreadId,
        runId,
        storedRunId,
        providerInstanceKey,
        storedProvider,
        model,
        storedModel,
      }).pipe(
        Effect.tap(({ diagnostics }) =>
          emitRejectedIdentityDiagnostics("SimMemoryRepository.listInjectionsForRun", diagnostics),
        ),
        Effect.map(({ byRecordId }) => {
          const winners: ReconciledInjectionRow[] = [];
          for (const group of byRecordId.values()) {
            let winner = group[0]!;
            for (let i = 1; i < group.length; i += 1) {
              if (compareInjectionWinner(group[i]!, winner) < 0) {
                winner = group[i]!;
              }
            }
            winners.push(winner);
          }
          return winners
            .toSorted((a, b) => compareUtf8Binary(a.recordId, b.recordId))
            .map(toCanonicalInjectionRow) as ReadonlyArray<SimMemoryInjectionRow>;
        }),
        NodeSqliteClient.readOnly,
        Effect.mapError(
          toSqlOrDecodeError("SimMemoryRepository.listInjectionsForRun", "SimMemoryInjectionRow"),
        ),
      );
    }),

    recordOutcome: Effect.fn("SimMemoryRepository.recordOutcome")(function (input) {
      return sql
        .withTransaction(upsertOutcomeRowRaw(input))
        .pipe(
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.recordOutcome", "SimMemoryOutcomeRow"),
          ),
        );
    }),

    recordRunOutcomes: Effect.fn("SimMemoryRepository.recordRunOutcomes")(function* (input) {
      const threadId = yield* normalizeThreadId(
        input.threadId,
        "SimMemoryRepository.recordRunOutcomes.threadId",
      );
      const storedThreadId = encodeUnicodeIdentityForStorage(threadId);
      const runId = yield* normalizeRunId(
        input.runId,
        "SimMemoryRepository.recordRunOutcomes.runId",
      );
      const storedRunId = encodeUnicodeIdentityForStorage(runId);
      const model = yield* normalizeModel(
        input.model,
        "SimMemoryRepository.recordRunOutcomes.model",
      );
      const storedModel = encodeUnicodeIdentityForStorage(model);
      const evidenceKey = yield* normalizeEvidenceKey(
        input.evidenceKey,
        "SimMemoryRepository.recordRunOutcomes.evidenceKey",
      );
      const providerInstanceId = yield* normalizeOptionalProviderInstanceId(
        input.providerInstanceId,
        "SimMemoryRepository.recordRunOutcomes.providerInstanceId",
      );
      const observedAt = yield* normalizeIsoDateTimeUtc(
        input.observedAt,
        "SimMemoryRepository.recordRunOutcomes",
      );
      const providerInstanceKey = toProviderInstanceKey(providerInstanceId);
      const storedProvider = encodeUnicodeIdentityForStorage(providerInstanceKey);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const winners = yield* reconcileRunInjectionsRaw({
              threadId,
              storedThreadId,
              runId,
              storedRunId,
              providerInstanceKey,
              storedProvider,
              model,
              storedModel,
            });

            const results: SimMemoryOutcomeRow[] = [];
            for (const injected of winners) {
              const row = yield* upsertOutcomeRowRaw({
                recordId: injected.recordId,
                revision: injected.revision,
                ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
                model,
                evidenceKey,
                threadId,
                runId,
                source: input.source,
                result: input.result,
                summary: input.summary,
                observedAt,
              });
              results.push(row);
            }
            return results as ReadonlyArray<SimMemoryOutcomeRow>;
          }),
        )
        .pipe(
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.recordRunOutcomes", "SimMemoryOutcomeRow"),
          ),
        );
    }),

    listOutcomes: Effect.fn("SimMemoryRepository.listOutcomes")(function* (input) {
      if (input.revision !== undefined && !isPositiveInteger(input.revision)) {
        return yield* new PersistenceSqlError({
          operation: "SimMemoryRepository.listOutcomes",
          detail: `Invalid outcome revision filter: ${String(input.revision)}`,
        });
      }
      const storedRecordId = encodeUnicodeIdentityForStorage(input.recordId);
      const revision = input.revision ?? null;
      return yield* sql`
        SELECT ${outcomeSelectColumns()}
        FROM sim_memory_model_outcomes
        WHERE record_id = ${storedRecordId.value}
          AND (${revision} IS NULL OR (typeof(revision) = 'integer' AND revision = ${revision}))
      `.pipe(
        Effect.flatMap((rawRows) =>
          Effect.gen(function* () {
            const winning = new Map<string, ReconciledOutcomeRow>();
            const diagnostics: SimMemoryRejectedRowDiagnostic[] = [];
            for (const rawRow of rawRows) {
              const inspection = inspectStoredOutcomeRow(rawRow);
              if (!inspection.ok) {
                diagnostics.push(inspection.diagnostic);
                continue;
              }
              const candidate = inspection.entry;
              const key = frameKey(
                candidate.recordId,
                candidate.revision,
                candidate.identity.providerInstanceKey,
                candidate.identity.model,
                candidate.evidenceKey,
              );
              const existing = winning.get(key);
              if (existing === undefined || compareOutcomePrecedence(candidate, existing) > 0) {
                winning.set(key, candidate);
              }
            }
            yield* emitRejectedIdentityDiagnostics(
              "SimMemoryRepository.listOutcomes",
              normalizeDiagnostics(diagnostics),
            );
            return [...winning.values()]
              .toSorted((a, b) => {
                const recencyCmp = compareOutcomeRecency(b, a);
                if (recencyCmp !== 0) return recencyCmp;
                if (b.revision !== a.revision) return b.revision - a.revision;
                const modelCmp = compareUtf8Binary(a.identity.model, b.identity.model);
                if (modelCmp !== 0) return modelCmp;
                return compareUtf8Binary(
                  a.identity.providerInstanceKey,
                  b.identity.providerInstanceKey,
                );
              })
              .map(toCanonicalOutcomeRow) as ReadonlyArray<SimMemoryOutcomeRow>;
          }),
        ),
        NodeSqliteClient.readOnly,
        Effect.mapError(
          toSqlOrDecodeError("SimMemoryRepository.listOutcomes", "SimMemoryOutcomeRow"),
        ),
      );
    }),

    getModelStats: Effect.fn("SimMemoryRepository.getModelStats")(function (input) {
      return sql
        .withTransaction(
          Effect.gen(function* () {
            let revision = input.revision;
            if (revision === undefined) {
              const record = yield* selectRecordByIdRaw(input.recordId);
              if (Option.isNone(record)) {
                return {
                  stats: [] as ReadonlyArray<SimModelStat>,
                  diagnostics: [] as ReadonlyArray<SimMemoryRejectedRowDiagnostic>,
                };
              }
              revision = record.value.revision;
            }
            const { entries, diagnostics } = yield* queryModelStatsByTargetsRaw([
              { recordId: input.recordId, revision },
            ]);
            return {
              stats: entries.map((entry) => entry.stat) as ReadonlyArray<SimModelStat>,
              diagnostics,
            };
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.tap(({ diagnostics }) =>
            emitRejectedIdentityDiagnostics("SimMemoryRepository.getModelStats", diagnostics),
          ),
          Effect.map(({ stats }) => stats),
          Effect.mapError(toSqlOrDecodeError("SimMemoryRepository.getModelStats", "SimModelStat")),
        );
    }),

    getModelStatsWithDiagnostics: Effect.fn("SimMemoryRepository.getModelStatsWithDiagnostics")(
      function (input) {
        return sql
          .withTransaction(
            Effect.gen(function* () {
              let revision = input.revision;
              if (revision === undefined) {
                const record = yield* selectRecordByIdRaw(input.recordId);
                if (Option.isNone(record)) {
                  return {
                    stats: [] as ReadonlyArray<SimModelStat>,
                    diagnostics: [] as ReadonlyArray<SimMemoryRejectedRowDiagnostic>,
                  } satisfies SimMemoryModelStatsWithDiagnostics;
                }
                revision = record.value.revision;
              }
              const { entries, diagnostics } = yield* queryModelStatsByTargetsRaw([
                { recordId: input.recordId, revision },
              ]);
              return {
                stats: entries.map((entry) => entry.stat) as ReadonlyArray<SimModelStat>,
                diagnostics,
              } satisfies SimMemoryModelStatsWithDiagnostics;
            }),
          )
          .pipe(
            NodeSqliteClient.readOnly,
            Effect.tap(({ diagnostics }) =>
              emitRejectedIdentityDiagnostics(
                "SimMemoryRepository.getModelStatsWithDiagnostics",
                diagnostics,
              ),
            ),
            Effect.mapError(
              toSqlOrDecodeError(
                "SimMemoryRepository.getModelStatsWithDiagnostics",
                "SimModelStat",
              ),
            ),
          );
      },
    ),

    getModelStatsForRecords: Effect.fn("SimMemoryRepository.getModelStatsForRecords")(
      function (targets) {
        if (targets.length === 0) {
          return Effect.succeed(
            new Map() as ReadonlyMap<string, ReadonlyMap<number, ReadonlyArray<SimModelStat>>>,
          );
        }
        return sql.withTransaction(queryModelStatsByTargetsRaw(targets)).pipe(
          NodeSqliteClient.readOnly,
          Effect.tap(({ diagnostics }) =>
            emitRejectedIdentityDiagnostics(
              "SimMemoryRepository.getModelStatsForRecords",
              diagnostics,
            ),
          ),
          Effect.map(({ entries }) => {
            const grouped = new Map<string, Map<number, SimModelStat[]>>();
            for (const target of targets) {
              let byRevision = grouped.get(target.recordId);
              if (byRevision === undefined) {
                byRevision = new Map<number, SimModelStat[]>();
                grouped.set(target.recordId, byRevision);
              }
              if (!byRevision.has(target.revision)) {
                byRevision.set(target.revision, []);
              }
            }
            for (const entry of entries) {
              let byRevision = grouped.get(entry.recordId);
              if (byRevision === undefined) {
                byRevision = new Map<number, SimModelStat[]>();
                grouped.set(entry.recordId, byRevision);
              }
              const list = byRevision.get(entry.revision);
              if (list !== undefined) {
                list.push(entry.stat);
              } else {
                byRevision.set(entry.revision, [entry.stat]);
              }
            }
            return grouped as ReadonlyMap<string, ReadonlyMap<number, ReadonlyArray<SimModelStat>>>;
          }),
          Effect.mapError(
            toSqlOrDecodeError("SimMemoryRepository.getModelStatsForRecords", "SimModelStat"),
          ),
        );
      },
    ),

    listRevisionModelStats: Effect.fn("SimMemoryRepository.listRevisionModelStats")(
      function (recordId) {
        return sql
          .withTransaction(
            Effect.gen(function* () {
              const storedRecordId = encodeUnicodeIdentityForStorage(recordId);
              const revisions = new Set<number>();
              const allDiagnostics: SimMemoryRejectedRowDiagnostic[] = [];

              const recordRows = yield* sql<{ readonly revision: number | bigint }>`
                SELECT revision AS "revision"
                FROM sim_memory_records
                WHERE record_id = ${storedRecordId.value}
                  AND typeof(revision) = 'integer'
                  AND revision >= 1
                  AND revision <= 9007199254740991
              `;
              for (const row of recordRows) {
                const rev = typeof row.revision === "bigint" ? Number(row.revision) : row.revision;
                if (isPositiveInteger(rev)) {
                  revisions.add(rev);
                }
              }

              const recordIdsJson = yield* encodeStoredIdentitiesJson([recordId]);
              const injectionScan = yield* selectAcceptedInjectionsForRecordsRaw(recordIdsJson);
              allDiagnostics.push(...injectionScan.diagnostics);
              for (const entry of injectionScan.accepted) {
                revisions.add(entry.revision);
              }

              const rawOutcomeRevisions = yield* sql`
                SELECT ${outcomeSelectColumns()}
                FROM sim_memory_model_outcomes
                WHERE record_id = ${storedRecordId.value}
              `;
              for (const rawRow of rawOutcomeRevisions) {
                const inspection = inspectStoredOutcomeRow(rawRow);
                if (!inspection.ok) {
                  allDiagnostics.push(inspection.diagnostic);
                  continue;
                }
                revisions.add(inspection.entry.revision);
              }

              if (revisions.size === 0) {
                return {
                  revisions: [] as ReadonlyArray<SimMemoryRevisionModelStats>,
                  diagnostics: normalizeDiagnostics(allDiagnostics),
                };
              }

              const sortedRevisions = [...revisions].toSorted((a, b) => a - b);
              const targets = sortedRevisions.map((revision) => ({ recordId, revision }));
              const { entries, diagnostics } = yield* queryModelStatsByTargetsRaw(targets);
              allDiagnostics.push(...diagnostics);

              const byRevision = new Map<number, SimModelStat[]>();
              for (const revision of sortedRevisions) {
                byRevision.set(revision, []);
              }
              for (const entry of entries) {
                const list = byRevision.get(entry.revision);
                if (list !== undefined) {
                  list.push(entry.stat);
                }
              }
              return {
                revisions: sortedRevisions.map((revision) => ({
                  revision,
                  stats: byRevision.get(revision) ?? [],
                })) as ReadonlyArray<SimMemoryRevisionModelStats>,
                diagnostics: normalizeDiagnostics(allDiagnostics),
              };
            }),
          )
          .pipe(
            NodeSqliteClient.readOnly,
            Effect.tap(({ diagnostics }) =>
              emitRejectedIdentityDiagnostics(
                "SimMemoryRepository.listRevisionModelStats",
                diagnostics,
              ),
            ),
            Effect.map(({ revisions }) => revisions),
            Effect.mapError(
              toSqlOrDecodeError("SimMemoryRepository.listRevisionModelStats", "SimModelStat"),
            ),
          );
      },
    ),

    listMalformedIdentityRows: Effect.fn("SimMemoryRepository.listMalformedIdentityRows")(
      function* (input) {
        if (input?.revision !== undefined && !isPositiveInteger(input.revision)) {
          return yield* new PersistenceSqlError({
            operation: "SimMemoryRepository.listMalformedIdentityRows",
            detail: `Invalid revision filter: ${String(input.revision)}`,
          });
        }
        const storedRecordId =
          input?.recordId === undefined ? null : encodeUnicodeIdentityForStorage(input.recordId);
        const hasRecordFilter = storedRecordId === null ? 0 : 1;
        const storedRecordValue = storedRecordId === null ? null : storedRecordId.value;
        const revision = input?.revision ?? null;

        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const diagnostics: SimMemoryRejectedRowDiagnostic[] = [];

              const rawRecords = yield* sql`
                SELECT ${recordSelectColumns()}
                FROM sim_memory_records
                WHERE (${hasRecordFilter} = 0 OR record_id = ${storedRecordValue})
                  AND (
                    ${revision} IS NULL
                    OR (typeof(revision) = 'integer' AND revision = ${revision})
                    OR typeof(revision) != 'integer'
                    OR revision < 1
                    OR revision > 9007199254740991
                  )
              `;
              const validRecords: ReconciledRecordRow[] = [];
              const validRecordIds = new Set<string>();
              const candidateLessonIds = new Set<string>();
              for (const rawRow of rawRecords) {
                const inspection = inspectStoredRecordRow(rawRow);
                if (!inspection.ok) {
                  diagnostics.push(inspection.diagnostic);
                } else {
                  validRecords.push(inspection);
                  validRecordIds.add(inspection.record.recordId);
                  if (inspection.record.originProjectId !== null) {
                    candidateLessonIds.add(inspection.record.lessonId);
                  }
                }
              }

              if (candidateLessonIds.size > 0) {
                const originGroups = new Map<string, ReconciledRecordRow[]>();
                const addOriginCandidate = (entry: ReconciledRecordRow) => {
                  if (entry.record.originProjectId === null) return;
                  const key = frameKey(entry.record.originProjectId, entry.record.lessonId);
                  let group = originGroups.get(key);
                  if (group === undefined) {
                    group = [];
                    originGroups.set(key, group);
                  }
                  group.push(entry);
                };
                if (hasRecordFilter === 0 && revision === null) {
                  for (const entry of validRecords) {
                    addOriginCandidate(entry);
                  }
                } else {
                  const candidateLessonIdsJson = yield* encodeStoredIdentitiesJson([
                    ...candidateLessonIds,
                  ]);
                  const siblingRows = yield* sql`
                    SELECT ${recordSelectColumns()}
                    FROM sim_memory_records
                    WHERE origin_project_id IS NOT NULL
                      AND lesson_id IN (
                        SELECT ${STORED_IDENTITY_JSON_EXPR}
                        FROM json_each(${candidateLessonIdsJson})
                      )
                  `;
                  for (const rawSibling of siblingRows) {
                    const siblingInspection = inspectStoredRecordRow(rawSibling);
                    if (siblingInspection.ok) {
                      addOriginCandidate(siblingInspection);
                    }
                  }
                }
                for (const group of originGroups.values()) {
                  if (group.length <= 1) continue;
                  const storedOrigin = encodeUnicodeIdentityForStorage(
                    group[0]!.record.originProjectId!,
                  );
                  const sorted = group.toSorted((a, b) =>
                    compareOriginProjectRecordWinner(a, b, storedOrigin),
                  );
                  for (let i = 1; i < sorted.length; i += 1) {
                    const loser = sorted[i]!;
                    if (validRecordIds.has(loser.record.recordId)) {
                      diagnostics.push(buildDuplicateOriginDiagnostic(loser));
                    }
                  }
                }
              }

              const rawInjections = yield* sql`
                SELECT ${injectionSelectColumns()}
                FROM sim_memory_injections
                WHERE (${hasRecordFilter} = 0 OR record_id = ${storedRecordValue})
                  AND (
                    ${revision} IS NULL
                    OR (typeof(revision) = 'integer' AND revision = ${revision})
                    OR typeof(revision) != 'integer'
                    OR revision < 1
                    OR revision > 9007199254740991
                  )
              `;
              for (const rawRow of rawInjections) {
                const inspection = inspectStoredInjectionRow(rawRow);
                if (!inspection.ok) {
                  diagnostics.push(inspection.diagnostic);
                }
              }

              const rawOutcomes = yield* sql`
                SELECT ${outcomeSelectColumns()}
                FROM sim_memory_model_outcomes
                WHERE (${hasRecordFilter} = 0 OR record_id = ${storedRecordValue})
                  AND (
                    ${revision} IS NULL
                    OR (typeof(revision) = 'integer' AND revision = ${revision})
                    OR typeof(revision) != 'integer'
                    OR revision < 1
                    OR revision > 9007199254740991
                  )
              `;
              for (const rawRow of rawOutcomes) {
                const inspection = inspectStoredOutcomeRow(rawRow);
                if (!inspection.ok) {
                  diagnostics.push(inspection.diagnostic);
                }
              }

              return normalizeDiagnostics(diagnostics);
            }),
          )
          .pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              toSqlOrDecodeError(
                "SimMemoryRepository.listMalformedIdentityRows",
                "SimMemoryRejectedRowDiagnostic",
              ),
            ),
          );
      },
    ),

    repairOriginProjectLessonCollisions: Effect.fn(
      "SimMemoryRepository.repairOriginProjectLessonCollisions",
    )(function* (input) {
      const normalizedOriginProjectId =
        input?.originProjectId === undefined
          ? null
          : yield* normalizeProjectId(
              input.originProjectId,
              "SimMemoryRepository.repairOriginProjectLessonCollisions.originProjectId",
            );
      const lessonIdFilter = input?.lessonId ?? null;

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (normalizedOriginProjectId !== null && lessonIdFilter !== null) {
              const group = yield* selectReconciledRecordsByOriginProjectLessonRaw(
                normalizedOriginProjectId,
                lessonIdFilter,
              );
              if (group.matches.length === 0) {
                return [] as ReadonlyArray<SimMemoryOriginCollisionRepairEntry>;
              }
              const result = yield* repairOriginProjectLessonGroupRaw(
                normalizedOriginProjectId,
                lessonIdFilter,
                group,
              );
              return result.entry === undefined
                ? ([] as ReadonlyArray<SimMemoryOriginCollisionRepairEntry>)
                : ([result.entry] as ReadonlyArray<SimMemoryOriginCollisionRepairEntry>);
            }

            const storedLessonId =
              lessonIdFilter === null ? null : encodeUnicodeIdentityForStorage(lessonIdFilter);
            const hasLessonFilter = storedLessonId === null ? 0 : 1;
            const storedLessonValue = storedLessonId === null ? null : storedLessonId.value;
            const rawRows = yield* sql`
              SELECT ${recordSelectColumns()}
              FROM sim_memory_records
              WHERE origin_project_id IS NOT NULL
                AND (${hasLessonFilter} = 0 OR lesson_id = ${storedLessonValue})
            `;
            const groups = new Map<
              string,
              {
                readonly originProjectId: ProjectId;
                readonly lessonId: string;
              }
            >();
            for (const rawRow of rawRows) {
              const inspection = inspectStoredRecordRow(rawRow);
              if (!inspection.ok || inspection.record.originProjectId === null) continue;
              if (
                normalizedOriginProjectId !== null &&
                inspection.record.originProjectId !== normalizedOriginProjectId
              ) {
                continue;
              }
              const key = frameKey(inspection.record.originProjectId, inspection.record.lessonId);
              if (!groups.has(key)) {
                groups.set(key, {
                  originProjectId: inspection.record.originProjectId,
                  lessonId: inspection.record.lessonId,
                });
              }
            }

            const repaired: SimMemoryOriginCollisionRepairEntry[] = [];
            const sortedGroups = [...groups.values()].toSorted((a, b) => {
              const originCmp = compareUtf8Binary(a.originProjectId, b.originProjectId);
              if (originCmp !== 0) return originCmp;
              return compareUtf8Binary(a.lessonId, b.lessonId);
            });
            for (const group of sortedGroups) {
              const fresh = yield* selectReconciledRecordsByOriginProjectLessonRaw(
                group.originProjectId,
                group.lessonId,
              );
              if (fresh.matches.length === 0) continue;
              const result = yield* repairOriginProjectLessonGroupRaw(
                group.originProjectId,
                group.lessonId,
                fresh,
              );
              if (result.entry !== undefined) {
                repaired.push(result.entry);
              }
            }
            return repaired as ReadonlyArray<SimMemoryOriginCollisionRepairEntry>;
          }),
        )
        .pipe(
          Effect.mapError(
            toSqlOrDecodeError(
              "SimMemoryRepository.repairOriginProjectLessonCollisions",
              "SimMemoryRecordRow",
            ),
          ),
        );
    }),
  });

  return SimMemoryRepository.of({
    getRecordById: wrapSafe(service.getRecordById),
    listProjectOwnership: wrapSafe(service.listProjectOwnership),
    getRecordByRequestKey: wrapSafe(service.getRecordByRequestKey),
    getRecordByOriginProjectLesson: wrapSafe(service.getRecordByOriginProjectLesson),
    listRecords: wrapSafe(service.listRecords),
    insertRecord: wrapSafe(service.insertRecord),
    updateRecordCas: wrapSafe(service.updateRecordCas),
    supersedeRecordCas: wrapSafe(service.supersedeRecordCas),
    recordInjections: wrapSafe(service.recordInjections),
    listInjectionsForRun: wrapSafe(service.listInjectionsForRun),
    recordOutcome: wrapSafe(service.recordOutcome),
    recordRunOutcomes: wrapSafe(service.recordRunOutcomes),
    listOutcomes: wrapSafe(service.listOutcomes),
    getModelStats: wrapSafe(service.getModelStats),
    getModelStatsWithDiagnostics: wrapSafe(service.getModelStatsWithDiagnostics),
    getModelStatsForRecords: wrapSafe(service.getModelStatsForRecords),
    listRevisionModelStats: wrapSafe(service.listRevisionModelStats),
    listMalformedIdentityRows: wrapSafe(service.listMalformedIdentityRows),
    repairOriginProjectLessonCollisions: wrapSafe(service.repairOriginProjectLessonCollisions),
  });
});

export const layer: Layer.Layer<SimMemoryRepository, never, SqlClient.SqlClient> = Layer.effect(
  SimMemoryRepository,
  make,
);
