import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const SIM_MEMORY_SCOPES = ["project", "global"] as const;
export const SimMemoryScope = Schema.Literals(SIM_MEMORY_SCOPES);
export type SimMemoryScope = typeof SimMemoryScope.Type;

export const SIM_MEMORY_STATUSES = ["active", "revised", "superseded", "retired"] as const;
export const SimMemoryStatus = Schema.Literals(SIM_MEMORY_STATUSES);
export type SimMemoryStatus = typeof SimMemoryStatus.Type;

export const SIM_TRANSFER_STATUSES = ["untested", "confirmed", "adapted", "regressed"] as const;
export const SimTransferStatus = Schema.Literals(SIM_TRANSFER_STATUSES);
export type SimTransferStatus = typeof SimTransferStatus.Type;

const SIM_INJECTION_POLICY_STATUSES = ["candidate", "active", "graduated", "archived"] as const;
export const SimInjectionPolicyStatus = Schema.Literals(SIM_INJECTION_POLICY_STATUSES);
export type SimInjectionPolicyStatus = typeof SimInjectionPolicyStatus.Type;

const SIM_MEMORY_MODES = ["legacy", "shadow", "strict"] as const;
export const SimMemoryMode = Schema.Literals(SIM_MEMORY_MODES);
export type SimMemoryMode = typeof SimMemoryMode.Type;

export const SIM_MEMORY_MODE_ENV = "ECCODE_SIM_MEMORY_MODE" as const;
export const SIM_MEMORY_DEFAULT_MODE: SimMemoryMode = "shadow";

export function parseSimMemoryMode(raw: string | undefined): SimMemoryMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "legacy" || normalized === "shadow" || normalized === "strict") {
    return normalized;
  }
  return SIM_MEMORY_DEFAULT_MODE;
}

export const SIM_DEFAULT_DOMAIN = "general" as const;
export const SIM_DEFAULT_STATUS = "active" as const;
export const SIM_MEMORY_DOMAINS = [
  "coding",
  "review",
  "planning",
  "testing",
  "ui",
  "ops",
  "general",
] as const;

export const SIM_MEMORY_MAX_TEXT_LENGTH = 500;
export const SIM_MEMORY_MAX_DETAIL_LENGTH = 2_000;
export const SIM_MEMORY_MAX_DOMAIN_LENGTH = 128;
export const SIM_MEMORY_MAX_GROUP_LENGTH = 200;
export const SIM_MEMORY_MAX_IDENTIFIER_LENGTH = 200;
export const SIM_MEMORY_MAX_ID_LENGTH = 1_024;
export const SIM_MEMORY_MAX_REQUEST_ID_LENGTH = 128;
export const SIM_MEMORY_MAX_PATHS = 20;
export const SIM_MEMORY_MAX_PATH_LENGTH = 240;
const SIM_INJECTION_POLICY_MAX_PROVIDERS = 20;
const SIM_INJECTION_POLICY_MAX_EVIDENCE = 20;

export const SIM_LESSON_ROLES = [
  "orchestrator",
  "planner",
  "coder",
  "reviewer",
  "designer",
  "inspector",
] as const;
export const LessonRole = Schema.Literals(SIM_LESSON_ROLES);
export type LessonRole = typeof LessonRole.Type;

export const SIM_LESSON_SEVERITIES = ["low", "medium", "high"] as const;
export const LessonSeverity = Schema.Literals(SIM_LESSON_SEVERITIES);
export type LessonSeverity = typeof LessonSeverity.Type;

const ABSOLUTE_OR_DRIVE_PREFIX_RE = /^(?:\/|[a-z]:)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/u;
const SIM_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2})))?$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidSimIsoDate(value: string): boolean {
  const match = SIM_ISO_DATE_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month - 1]!;
  if (day < 1 || day > maxDay) return false;
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (match[7] !== undefined) {
    const offHour = Number(match[7]);
    const offMinute = Number(match[8]);
    if (offHour > 23 || offMinute > 59) return false;
  }
  return true;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf16Be(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length * 2);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    bytes[i * 2] = code >> 8;
    bytes[i * 2 + 1] = code & 0xff;
  }
  return bytes;
}

function sha256Hex(input: string): string {
  const bytes = encodeUtf16Be(input);
  const bitLen = bytes.length * 8;
  const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export function normalizeSimMemoryText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function normalizeSimMemoryRoles(roles: readonly LessonRole[]): LessonRole[] {
  return LessonRole.literals.filter((role) => roles.includes(role));
}

export function normalizeSimMemoryPath(path: string): string | undefined {
  let cleaned = path.trim().replaceAll("\\", "/");
  if (ABSOLUTE_OR_DRIVE_PREFIX_RE.test(cleaned) || CONTROL_CHAR_RE.test(cleaned)) {
    return undefined;
  }
  while (true) {
    const segments = cleaned.split("/").filter((segment) => segment !== "" && segment !== ".");
    if (segments.includes("..")) {
      return undefined;
    }
    const next = segments.join("/").trim();
    if (next.length === 0 || ABSOLUTE_OR_DRIVE_PREFIX_RE.test(next)) {
      return undefined;
    }
    if (next === cleaned) {
      return next.length <= SIM_MEMORY_MAX_PATH_LENGTH ? next : undefined;
    }
    cleaned = next;
  }
}

export function normalizeSimMemoryPaths(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths.flatMap((value) => {
        const normalized = normalizeSimMemoryPath(value);
        return normalized === undefined ? [] : [normalized];
      }),
    ),
  ].slice(0, SIM_MEMORY_MAX_PATHS);
}

/**
 * Bounded collision-resistant SHA-256 digest over unambiguous UTF-16 code-unit length framing.
 * Canonical identity is the stored `projectId`/`lessonId` pair; downstream writers must detect or resolve digest collisions rather than treating the digest as mathematical proof of identity.
 */
export function simLegacyRecordKey(projectIdentity: string, lessonId: string): string {
  const normalizedProject = projectIdentity.trim();
  const normalizedLesson = lessonId.trim();
  if (normalizedProject.length === 0) {
    throw new RangeError("projectIdentity must be a non-empty string.");
  }
  if (normalizedLesson.length === 0) {
    throw new RangeError("lessonId must be a non-empty string.");
  }
  const framed = `legacy:${normalizedProject.length}:${normalizedProject}:${normalizedLesson.length}:${normalizedLesson}`;
  return `legacy:${sha256Hex(framed)}`;
}

function trimString(value: string): string {
  const trimmed = value.trim();
  return trimmed.length === value.length ? value : trimmed;
}

function trimmedNonEmptyString(maxLength: number) {
  const ValidTrimmedString = Schema.String.check(
    Schema.makeFilter(
      (value: string) => {
        const trimmed = value.trim();
        return trimmed.length >= 1 && trimmed.length <= maxLength;
      },
      {
        expected: `a non-blank string with trimmed length at most ${maxLength}`,
      },
    ),
  );
  return ValidTrimmedString.pipe(
    Schema.decodeTo(
      ValidTrimmedString,
      SchemaTransformation.transform({
        decode: trimString,
        encode: trimString,
      }),
    ),
  );
}

function collapsedNonEmptyString(maxLength: number) {
  const ValidCollapsedString = Schema.String.check(
    Schema.makeFilter(
      (value: string) => {
        const normalized = normalizeSimMemoryText(value);
        return normalized.length >= 1 && normalized.length <= maxLength;
      },
      {
        expected: `a non-blank string with normalized length at most ${maxLength}`,
      },
    ),
  );
  return ValidCollapsedString.pipe(
    Schema.decodeTo(
      ValidCollapsedString,
      SchemaTransformation.transform({
        decode: normalizeSimMemoryText,
        encode: normalizeSimMemoryText,
      }),
    ),
  );
}

export const SimMemoryDomain = collapsedNonEmptyString(SIM_MEMORY_MAX_DOMAIN_LENGTH);
export type SimMemoryDomain = typeof SimMemoryDomain.Type;

export const SimMemoryRoles = Schema.Array(LessonRole).pipe(
  Schema.decodeTo(
    Schema.Array(LessonRole),
    SchemaTransformation.transform<readonly LessonRole[], readonly LessonRole[]>({
      decode: (roles) => normalizeSimMemoryRoles(roles),
      encode: (roles) => normalizeSimMemoryRoles(roles),
    }),
  ),
);
export type SimMemoryRoles = typeof SimMemoryRoles.Type;

const RawSimMemoryPath = Schema.String.check(
  Schema.isMaxLength(SIM_MEMORY_MAX_PATH_LENGTH),
  Schema.makeFilter((value: string) => normalizeSimMemoryPath(value) !== undefined, {
    expected: "a relative path without traversal or control characters",
  }),
);

export const SimMemoryPath = RawSimMemoryPath.pipe(
  Schema.decodeTo(
    RawSimMemoryPath,
    SchemaTransformation.transform({
      decode: (value) => normalizeSimMemoryPath(value)!,
      encode: (value) => normalizeSimMemoryPath(value)!,
    }),
  ),
);
export type SimMemoryPath = typeof SimMemoryPath.Type;

const ValidSimMemoryPaths = Schema.Array(RawSimMemoryPath).check(
  Schema.isMaxLength(SIM_MEMORY_MAX_PATHS),
);

function deduplicateValidatedSimMemoryPaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((value) => normalizeSimMemoryPath(value)!))];
}

export const SimMemoryPaths = ValidSimMemoryPaths.pipe(
  Schema.decodeTo(
    ValidSimMemoryPaths,
    SchemaTransformation.transform<readonly string[], readonly string[]>({
      decode: deduplicateValidatedSimMemoryPaths,
      encode: deduplicateValidatedSimMemoryPaths,
    }),
  ),
);
export type SimMemoryPaths = typeof SimMemoryPaths.Type;

const SimMemoryText = collapsedNonEmptyString(SIM_MEMORY_MAX_TEXT_LENGTH);
const SimMemoryDetail = collapsedNonEmptyString(SIM_MEMORY_MAX_DETAIL_LENGTH);
const SimMemoryModel = trimmedNonEmptyString(SIM_MEMORY_MAX_IDENTIFIER_LENGTH);
const SimMemoryProblemGroup = collapsedNonEmptyString(SIM_MEMORY_MAX_GROUP_LENGTH);
const SimMemoryId = trimmedNonEmptyString(SIM_MEMORY_MAX_ID_LENGTH);
const SimMemoryLessonId = trimmedNonEmptyString(SIM_MEMORY_MAX_IDENTIFIER_LENGTH);
const SimMemoryRequestId = trimmedNonEmptyString(SIM_MEMORY_MAX_REQUEST_ID_LENGTH);

export const SimMemoryErrorReason = Schema.Literals([
  "invalid_input",
  "not_found",
  "revision_conflict",
  "project_not_found",
  "unauthorized",
  "storage_error",
  "concurrent_modification",
]);
export type SimMemoryErrorReason = typeof SimMemoryErrorReason.Type;

export class SimMemoryError extends Schema.TaggedError<SimMemoryError>()("SimMemoryError", {
  message: Schema.String,
  reason: Schema.optional(SimMemoryErrorReason),
  recordId: Schema.optional(SimMemoryId),
  cause: Schema.optional(Schema.Defect()),
}) {}

const deduplicateTrimmedStrings = (values: readonly string[]): string[] => [
  ...new Set(values.map(trimString)),
];

const trimmedStringArray = (maxItems: number, maxLength: number) => {
  const RawItem = Schema.String.check(
    Schema.makeFilter(
      (value: string) => {
        const trimmed = value.trim();
        return trimmed.length >= 1 && trimmed.length <= maxLength;
      },
      { expected: `a non-blank string with trimmed length at most ${maxLength}` },
    ),
  );
  const ValidArray = Schema.Array(RawItem).check(Schema.isMaxLength(maxItems));
  return ValidArray.pipe(
    Schema.decodeTo(
      ValidArray,
      SchemaTransformation.transform<readonly string[], readonly string[]>({
        decode: deduplicateTrimmedStrings,
        encode: deduplicateTrimmedStrings,
      }),
    ),
  );
};

const ValidSimIsoDate = Schema.String.check(
  Schema.makeFilter(
    (value: string) => {
      const trimmed = value.trim();
      return trimmed.length <= 64 && isValidSimIsoDate(trimmed);
    },
    { expected: "an ISO-8601 date (YYYY-MM-DD) or timestamp" },
  ),
);

const SimInjectionPolicyLastVerified = ValidSimIsoDate.pipe(
  Schema.decodeTo(
    ValidSimIsoDate,
    SchemaTransformation.transform({
      decode: trimString,
      encode: trimString,
    }),
  ),
);

export const SimInjectionPolicy = Schema.Struct({
  status: SimInjectionPolicyStatus,
  providers: Schema.optional(
    trimmedStringArray(SIM_INJECTION_POLICY_MAX_PROVIDERS, SIM_MEMORY_MAX_IDENTIFIER_LENGTH),
  ),
  evidence: Schema.optional(
    trimmedStringArray(SIM_INJECTION_POLICY_MAX_EVIDENCE, SIM_MEMORY_MAX_TEXT_LENGTH),
  ),
  lastVerified: Schema.optional(SimInjectionPolicyLastVerified),
  verifiedRevision: Schema.optional(PositiveInt),
});
export type SimInjectionPolicy = typeof SimInjectionPolicy.Type;

export const SimMemoryFields = Schema.Struct({
  text: SimMemoryText,
  rootCause: Schema.optional(SimMemoryDetail),
  rationale: Schema.optional(SimMemoryDetail),
  predicted: Schema.optional(SimMemoryDetail),
  observed: Schema.optional(SimMemoryDetail),
  model: Schema.optional(SimMemoryModel),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  domain: Schema.optional(SimMemoryDomain),
  problemGroup: Schema.optional(SimMemoryProblemGroup),
  roles: Schema.optional(SimMemoryRoles),
  paths: Schema.optional(SimMemoryPaths),
  severity: Schema.optional(LessonSeverity),
  injectionPolicy: Schema.optional(SimInjectionPolicy),
});
export type SimMemoryFields = typeof SimMemoryFields.Type;

export const SimModelStat = Schema.Struct({
  model: SimMemoryModel,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  injections: NonNegativeInt,
  passes: NonNegativeInt,
  fails: NonNegativeInt,
  retries: NonNegativeInt,
  transferStatus: SimTransferStatus,
  lastObservedSummary: Schema.optional(SimMemoryDetail),
  lastObservedAt: Schema.optional(IsoDateTime),
});
export type SimModelStat = typeof SimModelStat.Type;

const requireProjectIdForProjectScope = Schema.makeFilter(
  (input: { readonly scope: SimMemoryScope; readonly projectId?: ProjectId | undefined }) =>
    input.scope !== "project" ||
    input.projectId !== undefined ||
    "projectId is required when scope is 'project'.",
);

export const SimMemoryRecord = Schema.Struct({
  ...SimMemoryFields.fields,
  injectionPolicyInvalid: Schema.optional(Schema.Literal(true)),
  requestedModel: Schema.optional(SimMemoryModel),
  id: SimMemoryId,
  lessonId: SimMemoryLessonId,
  projectId: Schema.optional(ProjectId),
  scope: SimMemoryScope,
  date: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
  occurrences: PositiveInt,
  revision: PositiveInt,
  status: SimMemoryStatus,
  supersedesId: Schema.optional(SimMemoryId),
  modelStats: Schema.Array(SimModelStat),
}).check(requireProjectIdForProjectScope);
export type SimMemoryRecord = typeof SimMemoryRecord.Type;

export const SimMemoryListInput = Schema.Struct({
  projectIds: Schema.optional(Schema.Array(ProjectId)),
});
export type SimMemoryListInput = typeof SimMemoryListInput.Type;

export const SimMemoryListResult = Schema.Struct({
  records: Schema.Array(SimMemoryRecord),
});
export type SimMemoryListResult = typeof SimMemoryListResult.Type;

export const SimMemoryCreateInput = Schema.Struct({
  requestId: SimMemoryRequestId,
  scope: SimMemoryScope,
  projectId: Schema.optional(ProjectId),
  fields: SimMemoryFields,
}).check(requireProjectIdForProjectScope);
export type SimMemoryCreateInput = typeof SimMemoryCreateInput.Type;

export const SimMemoryReviseMode = Schema.Literals(["update_in_place", "supersede"]);
export type SimMemoryReviseMode = typeof SimMemoryReviseMode.Type;

export const SimMemoryPromoteWith = Schema.Struct({
  baselineRequestId: SimMemoryRequestId,
  probeRequestId: SimMemoryRequestId,
});
export type SimMemoryPromoteWith = typeof SimMemoryPromoteWith.Type;

export const SimMemoryReviseInput = Schema.Struct({
  requestId: SimMemoryRequestId,
  id: SimMemoryId,
  expectedRevision: PositiveInt,
  mode: SimMemoryReviseMode,
  fields: SimMemoryFields,
  promoteWith: Schema.optional(SimMemoryPromoteWith),
});
export type SimMemoryReviseInput = typeof SimMemoryReviseInput.Type;

export const SimMemorySetScopeInput = Schema.Struct({
  requestId: SimMemoryRequestId,
  id: SimMemoryId,
  expectedRevision: PositiveInt,
  scope: SimMemoryScope,
  projectId: Schema.optional(ProjectId),
}).check(requireProjectIdForProjectScope);
export type SimMemorySetScopeInput = typeof SimMemorySetScopeInput.Type;

export const SimMemorySetStatusValue = Schema.Literals(["active", "retired"]);
export type SimMemorySetStatusValue = typeof SimMemorySetStatusValue.Type;

export const SimMemorySetStatusInput = Schema.Struct({
  requestId: SimMemoryRequestId,
  id: SimMemoryId,
  expectedRevision: PositiveInt,
  status: SimMemorySetStatusValue,
});
export type SimMemorySetStatusInput = typeof SimMemorySetStatusInput.Type;

export const SimMemoryObservationResult = Schema.Literals(["pass", "fail", "retry", "note"]);
export type SimMemoryObservationResult = typeof SimMemoryObservationResult.Type;

export const SimMemoryRecordObservationInput = Schema.Struct({
  requestId: SimMemoryRequestId,
  id: SimMemoryId,
  model: SimMemoryModel,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  result: SimMemoryObservationResult,
  summary: SimMemoryDetail,
});
export type SimMemoryRecordObservationInput = typeof SimMemoryRecordObservationInput.Type;
