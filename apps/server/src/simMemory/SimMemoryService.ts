import {
  normalizeSimMemoryText,
  PositiveInt,
  ProjectId,
  SimInjectionPolicy,
  SimMemoryError,
  SimMemoryFields,
  SimMemoryScope,
  SimMemoryStatus,
  simLegacyRecordKey,
  type ProviderInstanceId,
  type RunId,
  type SimMemoryCreateInput,
  type SimMemoryListInput,
  type SimMemoryListResult,
  type SimMemoryPromoteWith,
  SimMemoryRecord,
  type SimMemoryRecordObservationInput,
  type SimMemoryReviseInput,
  type SimMemorySetScopeInput,
  type SimMemorySetStatusInput,
  type ThreadId,
} from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import {
  computeProjectLessonContentHash,
  projectVisibleLessons,
  withRegisteredProjectLessonOverlay,
  type ProjectLessonOverlayError,
  type ProjectLessonsSnapshot,
} from "../mcp/projectLessonOverlay.ts";
import {
  applyLessonRemove,
  applyLessonUpsert,
  normalizeLessonText,
  parseLessonSimMetadata,
  parseLessonsDocument,
  sha256Hex,
  type LessonEntry,
  type ParsedLesson,
} from "../mcp/projectLessonStorage.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Repository from "../persistence/SimMemoryRepository.ts";

export interface SimMemoryCaller {
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly canManageGlobal: boolean;
  readonly projectIds: ReadonlyArray<ProjectId> | "all";
}

export interface SimRunRef {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly model: string;
  readonly providerInstanceId?: ProviderInstanceId;
}

export interface SimRunEvidence {
  readonly source: "verify" | "review" | "receipt" | "checklist";
  readonly key: string;
  readonly result: "pass" | "fail" | "retry";
  readonly summary: string;
  readonly at: string;
}

export class SimMemoryService extends Context.Service<
  SimMemoryService,
  {
    readonly readRegisteredProjectLessons: (
      caller: SimMemoryCaller,
      projectId: ProjectId,
      selectedRoot: string,
    ) => Effect.Effect<ReadonlyArray<LessonEntry>, SimMemoryError>;
    readonly list: (
      caller: SimMemoryCaller,
      input: SimMemoryListInput,
    ) => Effect.Effect<SimMemoryListResult, SimMemoryError>;
    readonly create: (
      caller: SimMemoryCaller,
      input: SimMemoryCreateInput,
    ) => Effect.Effect<SimMemoryRecord, SimMemoryError>;
    readonly revise: (
      caller: SimMemoryCaller,
      input: SimMemoryReviseInput,
    ) => Effect.Effect<SimMemoryRecord, SimMemoryError>;
    readonly setScope: (
      caller: SimMemoryCaller,
      input: SimMemorySetScopeInput,
    ) => Effect.Effect<SimMemoryRecord, SimMemoryError>;
    readonly setStatus: (
      caller: SimMemoryCaller,
      input: SimMemorySetStatusInput,
    ) => Effect.Effect<SimMemoryRecord, SimMemoryError>;
    readonly recordObservation: (
      caller: SimMemoryCaller,
      input: SimMemoryRecordObservationInput,
    ) => Effect.Effect<SimMemoryRecord, SimMemoryError>;
    readonly recordInjection: (
      run: SimRunRef,
      recordIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, SimMemoryError>;
    readonly recordRunOutcome: (
      run: SimRunRef,
      evidence: SimRunEvidence,
    ) => Effect.Effect<void, SimMemoryError>;
  }
>()("ec/simMemory/SimMemoryService") {}

// The provider acceptance adapter supplies the persisted, post-truncation selection for this run.
export const SimMemoryAcceptedSelection = Context.Reference<
  | {
      readonly run: SimRunRef;
      readonly records: ReadonlyArray<Repository.SimMemoryInjectedRef>;
    }
  | undefined
>("ec/simMemory/AcceptedSelection", { defaultValue: () => undefined });

export const SimMemoryWriteGate = Context.Reference<
  (
    step: "beforeStage" | "afterStage" | "afterOverlay" | "afterFinalize",
  ) => Effect.Effect<void, SimMemoryError>
>("ec/simMemory/WriteGate", { defaultValue: () => () => Effect.void });

const Body = Schema.Struct({
  fields: SimMemoryFields,
  requestedModel: SimMemoryRecord.fields.requestedModel,
  injectionPolicyInvalid: SimMemoryRecord.fields.injectionPolicyInvalid,
  date: Schema.String,
  occurrences: PositiveInt,
});
type Body = typeof Body.Type;

const Destination = Schema.Struct({ scope: SimMemoryScope, projectId: Schema.NullOr(ProjectId) });
type Destination = typeof Destination.Type;

const Receipt = Schema.Struct({
  digest: Schema.String,
  destinations: Schema.Array(Destination),
});
type Receipt = typeof Receipt.Type;

const Request = Schema.Struct({ ...Receipt.fields, key: Schema.String });
type Request = typeof Request.Type;

// Project bodies live in Markdown. Receipts stay in SQL across edits and scope changes.
const Alias = Schema.Struct({
  lessonId: Schema.String,
  covered: Schema.optional(
    Schema.Struct({
      layer: Schema.Literals(["seed", "overlay"]),
      fingerprint: Schema.String,
      count: Schema.optional(PositiveInt),
    }),
  ),
  legacySeedHash: Schema.optional(Schema.String),
  evidence: Schema.optional(
    Schema.Struct({
      seed: Schema.String,
      overlay: Schema.String,
      published: Schema.String,
    }),
  ),
});
type Alias = typeof Alias.Type;

const Payload = Schema.Struct({
  body: Schema.optional(Body),
  receipts: Schema.Record(Schema.String, Receipt),
  hiddenLessons: Schema.optional(
    Schema.Array(Schema.Struct({ projectId: ProjectId, ...Alias.fields })),
  ),
});
type Payload = typeof Payload.Type;

const LessonState = Schema.Struct({
  ...Destination.fields,
  id: Schema.String,
  lessonId: Schema.String,
  body: Body,
  status: SimMemoryStatus,
  revision: PositiveInt,
  supersedesId: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
type LessonState = typeof LessonState.Type;

const Edit = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("write"),
    state: LessonState,
    selectedOverlay: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal("hide"),
    lessonId: Schema.String,
    date: Schema.String,
    suppressedBy: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("remove"), lessonId: Schema.String }),
]);
type Edit = typeof Edit.Type;

const Patch = Schema.Struct({
  projectId: ProjectId,
  seedPath: Schema.optional(Schema.String),
  seedHash: Schema.String,
  before: Schema.String,
  after: Schema.String,
  edits: Schema.Array(Edit),
  aliases: Schema.optional(Schema.Array(Alias)),
  guard: Schema.optional(
    Schema.Struct({
      version: Schema.Literal(1),
      keys: Schema.Array(Schema.String),
      seed: Schema.String,
      before: Schema.String,
      after: Schema.String,
    }),
  ),
  entriesBefore: Schema.optional(Schema.String),
  entriesAfter: Schema.optional(Schema.String),
});
type Patch = typeof Patch.Type;

const Intent = Schema.Struct({
  request: Request,
  next: LessonState,
  supersede: Schema.Boolean,
  patches: Schema.Array(Patch),
});
type Intent = typeof Intent.Type;

const decodeBody = Schema.decodeUnknownOption(Body);
const decodeRequestedModel = Schema.decodeUnknownOption(SimMemoryRecord.fields.requestedModel);
const decodeSimInjectionPolicy = Schema.decodeUnknownOption(SimInjectionPolicy);
const IntentJson = Schema.fromJsonString(Intent);
const decodeIntent = Schema.decodeUnknownResult(IntentJson);
const encodeIntent = Schema.encodeEffect(IntentJson);
const encodePendingObservation = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ observation: Schema.String })),
);
const PayloadJson = Schema.fromJsonString(Payload);
const decodePayload = Schema.decodeUnknownResult(PayloadJson);
const encodePayload = Schema.encodeEffect(PayloadJson);
const emptyPayload: Payload = { receipts: {} };

const errors = {
  invalid_input: "The memory request is invalid or its ID is already in use.",
  not_found: "Memory record not found.",
  revision_conflict: "The memory record has changed. Reload it and try again.",
  project_not_found: "The destination project is not available.",
  unauthorized: "This caller cannot perform the memory operation.",
  storage_error: "Memory storage is unavailable.",
  concurrent_modification:
    "The project lesson changed independently. Review the file before trying again.",
} satisfies Record<NonNullable<SimMemoryError["reason"]>, string>;

const failure = (reason: keyof typeof errors) =>
  new SimMemoryError({ reason, message: errors[reason] });
const isSimError = Schema.is(SimMemoryError);
const mapError = (error: { readonly _tag: string }) =>
  isSimError(error)
    ? error
    : failure(
        error._tag === "ProjectLessonOverlayAccessError"
          ? "unauthorized"
          : error._tag === "ProjectLessonOverlayConflictError"
            ? "concurrent_modification"
            : "storage_error",
      );

function digest(value: unknown): string {
  return sha256Hex(
    JSON.stringify(value, (_, item: unknown) =>
      typeof item === "object" && item !== null && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : item,
    ),
  );
}

const PROMOTION_MEASUREMENT_PREFIX =
  /^\[case=([A-Za-z0-9][A-Za-z0-9._:/-]{0,63}) (exit|failures)=(0|[1-9][0-9]*)\](?:$| .+)/;

const PROMOTION_SCALAR_FIELD_KEYS = [
  "rootCause",
  "rationale",
  "predicted",
  "observed",
  "model",
  "providerInstanceId",
  "domain",
  "problemGroup",
  "severity",
] as const;

interface PromotionMeasurement {
  readonly caseId: string;
  readonly metric: "exit" | "failures";
  readonly value: number;
}

function parsePromotionMeasurement(summary: string): PromotionMeasurement | undefined {
  const match = PROMOTION_MEASUREMENT_PREFIX.exec(normalizeSimMemoryText(summary));
  if (match === null) return undefined;
  const value = Number(match[3]);
  if (!Number.isSafeInteger(value)) return undefined;
  return {
    caseId: match[1]!,
    metric: match[2] as "exit" | "failures",
    value,
  };
}

function hasValidPromotionMeasurements(baselineSummary: string, probeSummary: string): boolean {
  const baseline = parsePromotionMeasurement(baselineSummary);
  const probe = parsePromotionMeasurement(probeSummary);
  if (baseline === undefined || probe === undefined) return false;
  return (
    baseline.caseId === probe.caseId &&
    baseline.metric === probe.metric &&
    baseline.value > 0 &&
    probe.value === 0
  );
}

function opaqueEvidenceRef(kind: "baseline" | "probe", requestKey: string): string {
  return `obs:${kind}:${requestKey.slice(0, 16)}`;
}

function policyWithProviders(
  status: SimInjectionPolicy["status"],
  providers: SimInjectionPolicy["providers"],
): SimInjectionPolicy {
  return {
    status,
    ...(providers !== undefined && providers.length > 0 ? { providers } : {}),
  };
}

function normalizeCallerPolicy(
  policy: SimInjectionPolicy,
): Result.Result<SimInjectionPolicy, SimMemoryError> {
  if (
    policy.status === "active" ||
    policy.verifiedRevision !== undefined ||
    policy.lastVerified !== undefined ||
    policy.evidence !== undefined
  ) {
    return Result.fail(failure("invalid_input"));
  }
  return Result.succeed(policyWithProviders(policy.status, policy.providers));
}

function policyForCreate(
  fields: SimMemoryFields,
): Result.Result<SimInjectionPolicy, SimMemoryError> {
  if (fields.injectionPolicy === undefined) {
    return Result.succeed({ status: "candidate" });
  }
  return normalizeCallerPolicy(fields.injectionPolicy);
}

function policyForOrdinaryRevise(
  currentPolicy: SimInjectionPolicy | undefined,
  requestedPolicy: SimInjectionPolicy | undefined,
): Result.Result<SimInjectionPolicy, SimMemoryError> {
  if (requestedPolicy !== undefined) {
    return normalizeCallerPolicy(requestedPolicy);
  }
  if (currentPolicy?.status === "graduated" || currentPolicy?.status === "archived") {
    return Result.succeed(policyWithProviders(currentPolicy.status, currentPolicy.providers));
  }
  return Result.succeed(policyWithProviders("candidate", currentPolicy?.providers));
}

function sameStringSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((value) => rightSet.has(value));
}

function assertFieldsUnchangedForPromotion(
  inputFields: SimMemoryFields,
  currentFields: SimMemoryFields,
): Result.Result<void, SimMemoryError> {
  if (inputFields.injectionPolicy !== undefined) {
    return Result.fail(failure("invalid_input"));
  }
  if (normalizeSimMemoryText(inputFields.text) !== normalizeSimMemoryText(currentFields.text)) {
    return Result.fail(failure("invalid_input"));
  }
  for (const key of PROMOTION_SCALAR_FIELD_KEYS) {
    if (inputFields[key] !== undefined && inputFields[key] !== currentFields[key]) {
      return Result.fail(failure("invalid_input"));
    }
  }
  if (inputFields.roles !== undefined) {
    const currentRoles = currentFields.roles ?? [];
    if (
      inputFields.roles.length !== currentRoles.length ||
      inputFields.roles.some((role, index) => role !== currentRoles[index])
    ) {
      return Result.fail(failure("invalid_input"));
    }
  }
  if (
    inputFields.paths !== undefined &&
    !sameStringSet(inputFields.paths, currentFields.paths ?? [])
  ) {
    return Result.fail(failure("invalid_input"));
  }
  return Result.succeed(undefined);
}

const bodyHash = (body: Body): string => digest(body);
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const hasProject = (caller: SimMemoryCaller, id: ProjectId) =>
  caller.projectIds === "all" || caller.projectIds.includes(id);
const canSee = (caller: SimMemoryCaller, value: Destination, write = false) =>
  value.scope === "global"
    ? !write || caller.canManageGlobal
    : value.projectId !== null && hasProject(caller, value.projectId);

const membership = ({ scope, projectId }: Destination): Destination => ({ scope, projectId });
const lessonKey = (key: string) => `sim-${key.slice(0, 32)}`;
const recordKey = (key: string) => `sim:${key}`;

function request(
  operation: string,
  input: { readonly requestId: string },
  destinations: ReadonlyArray<Destination>,
): Request {
  return {
    key: digest(["request", input.requestId]),
    digest: digest([operation, input]),
    destinations,
  };
}

function storedPayload(row: Repository.SimMemoryRecordRow): Payload | SimMemoryError {
  if (row.payloadJson === null) return emptyPayload;
  const parsed = decodePayload(row.payloadJson);
  return Result.isSuccess(parsed) ? parsed.success : failure("storage_error");
}

function recoverableIntent(row: Repository.SimMemoryRecordRow): Intent | SimMemoryError {
  const parsed = decodeIntent(row.pendingJson);
  if (Result.isFailure(parsed)) return failure("storage_error");
  const intent = parsed.success;
  const { next, request: req } = intent;
  const endpoints = [membership(row), membership(next)];
  const projectIds = endpoints.flatMap(({ scope, projectId }) =>
    scope === "project" && projectId !== null ? [projectId] : [],
  );
  const coversEndpoints = endpoints.every((end) =>
    req.destinations.some(
      (where) => where.scope === end.scope && where.projectId === end.projectId,
    ),
  );
  const validNext = intent.supersede
    ? next.id !== row.recordId && next.revision === 1 && next.supersedesId === row.recordId
    : next.id === row.recordId &&
      next.lessonId === row.lessonId &&
      (next.revision === row.revision + 1 ||
        (next.revision === row.revision &&
          row.lastRequestId === req.key &&
          row.contentHash === bodyHash(next.body)));
  const patchIds = new Set(intent.patches.map(({ projectId }) => projectId));
  const validPatches =
    patchIds.size === intent.patches.length &&
    projectIds.every((projectId) => patchIds.has(projectId)) &&
    intent.patches.every((patch) => projectIds.includes(patch.projectId));
  return coversEndpoints && validNext && validPatches ? intent : failure("storage_error");
}

function hasMalformedInjectionPolicy(rawMetadata: ParsedLesson["rawMetadata"]): boolean {
  return (
    rawMetadata !== undefined &&
    Object.hasOwn(rawMetadata, "injectionPolicy") &&
    rawMetadata.injectionPolicy !== undefined &&
    Option.isNone(decodeSimInjectionPolicy(rawMetadata.injectionPolicy))
  );
}

function bodyFromLesson(lesson: ParsedLesson): Option.Option<Body> {
  // Preserve legacy/shadow availability without leaking malformed policy data into Body.
  const injectionPolicyInvalid = hasMalformedInjectionPolicy(lesson.rawMetadata);
  const { text, paths, roles, severity, date, occurrences } = lesson.entry;
  const {
    status: _status,
    revision: _revision,
    supersedesId: _supersedes,
    simId: _id,
    suppressed: _suppressed,
    ...fields
  } = parseLessonSimMetadata(lesson.rawMetadata);
  const requestedModel = Option.getOrUndefined(
    decodeRequestedModel(lesson.rawMetadata?.requestedModel),
  );
  return decodeBody({
    fields: {
      ...fields,
      text,
      ...(paths?.length ? { paths } : {}),
      ...(roles?.length ? { roles } : {}),
      ...(severity === undefined ? {} : { severity }),
    },
    ...(requestedModel === undefined ? {} : { requestedModel }),
    ...(injectionPolicyInvalid ? { injectionPolicyInvalid: true as const } : {}),
    date,
    occurrences,
  });
}

function bodyWithFields(fields: SimMemoryFields, previous: Body | undefined, at: string): Body {
  const { roles, paths, ...rest } = fields;
  return {
    fields: { ...rest, ...(roles?.length ? { roles } : {}), ...(paths?.length ? { paths } : {}) },
    ...(previous?.requestedModel === undefined ? {} : { requestedModel: previous.requestedModel }),
    date: previous?.date ?? at.slice(0, 10),
    occurrences: previous?.occurrences ?? 1,
  };
}

function matchingStored(snapshot: ProjectLessonsSnapshot, lessonId: string) {
  return snapshot.overlay.document.lessons.findLast(({ entry }) => entry.id === lessonId);
}

function lessonTextKey(text: string) {
  return "normalized:" + normalizeLessonText(text);
}

function editKeys(edits: ReadonlyArray<Edit>) {
  return new Set(
    edits.flatMap((edit) =>
      edit.kind === "write"
        ? [`id:${edit.state.lessonId}`, lessonTextKey(edit.state.body.fields.text)]
        : [`id:${edit.lessonId}`],
    ),
  );
}

function patchKeys(patch: Patch) {
  if (!patch.guard) return editKeys(patch.edits);
  // Older guards used literal text keys. Rebasing still requires their original
  // raw entry hash, including every entry in the merge's equivalence class.
  return new Set(
    patch.guard.keys.map((key) => (key.startsWith("text:") ? lessonTextKey(key.slice(5)) : key)),
  );
}

function entryEvidence(doc: ReturnType<typeof parseLessonsDocument>, lesson: ParsedLesson) {
  return [
    lesson.entry,
    lesson.rawMetadata,
    doc.lines.slice(lesson.bulletLineIndex, lesson.bulletEndLineIndex + 1),
    lesson.metadataLineIndices.map((index) => doc.lines[index]),
  ];
}

function affectedEntriesHash(
  doc: ReturnType<typeof parseLessonsDocument>,
  keys: ReadonlySet<string>,
) {
  return digest(
    doc.lessons
      .filter(({ entry }) => keys.has(`id:${entry.id}`) || keys.has(lessonTextKey(entry.text)))
      .map((lesson) => entryEvidence(doc, lesson)),
  );
}

function editOverlay(raw: string, edits: ReadonlyArray<Edit>): string {
  let content = raw;
  for (const edit of edits) {
    const doc = parseLessonsDocument(content);
    if (edit.kind === "write") {
      const { id, lessonId, body, updatedAt, revision, status, supersedesId } = edit.state;
      const { text, roles, paths, severity, ...fields } = body.fields;
      const selected = edit.selectedOverlay;
      const writable =
        selected === undefined
          ? doc
          : {
              ...doc,
              lessons: doc.lessons.filter(
                (lesson) =>
                  lesson.entry.id === lessonId && selected === digest(entryEvidence(doc, lesson)),
              ),
            };
      content = applyLessonUpsert(
        writable,
        {
          id: lessonId,
          text,
          date: body.date,
          occurrences: body.occurrences,
          updatedAt,
          ...(roles && { roles }),
          ...(paths && { paths }),
          ...(severity && { severity }),
        },
        {
          extraMetadata: {
            rootCause: undefined,
            rationale: undefined,
            predicted: undefined,
            observed: undefined,
            model: undefined,
            providerInstanceId: undefined,
            domain: undefined,
            problemGroup: undefined,
            injectionPolicy: undefined,
            ...fields,
            ...(body.requestedModel === undefined ? {} : { requestedModel: body.requestedModel }),
            simId: id,
            revision,
            status,
            supersedesId: supersedesId ?? undefined,
            suppressed: undefined,
          },
        },
      );
    } else if (edit.kind === "hide") {
      content = applyLessonUpsert(
        doc,
        { id: edit.lessonId, text: `SIM hidden ${edit.lessonId}`, date: edit.date },
        {
          extraMetadata: { suppressed: true, simId: edit.suppressedBy },
          mergeExtraMetadata: false,
        },
      );
    } else {
      const previous = doc.lessons.findLast(({ entry }) => entry.id === edit.lessonId);
      if (previous !== undefined) content = applyLessonRemove(doc, previous);
    }
  }
  return content;
}

type Claim = {
  owner: string;
  kind: "current" | "pending" | "hidden";
  evidence?: Alias["evidence"];
  legacySeedHash?: Alias["legacySeedHash"];
};
type Ownership = ReadonlyMap<string, ReadonlyArray<Claim>>;

type Covered = NonNullable<Alias["covered"]>;
type OwnedCoverage = Covered & { readonly owner: string };
type HiddenLesson = NonNullable<Payload["hiddenLessons"]>[number];

function aliasKey(alias: Alias) {
  return JSON.stringify([alias.lessonId, alias.covered?.layer, alias.covered?.fingerprint]);
}

// Entries in a single departure patch describe simultaneous physical occurrences.
export function countCoveredAliases(aliases: ReadonlyArray<Alias>): Alias[] {
  const snapshot = new Map<string, Alias>();
  for (const alias of aliases) {
    const key = aliasKey(alias);
    const covered = alias.covered;
    if (covered) {
      const count = (snapshot.get(key)?.covered?.count ?? 0) + (covered.count ?? 1);
      snapshot.set(key, { ...alias, covered: { ...covered, count } });
    } else snapshot.set(key, alias);
  }
  return [...snapshot.values()];
}

// A new snapshot replaces the same owner's previous evidence for each reported key.
export function mergeHiddenLessons(
  previous: ReadonlyArray<HiddenLesson>,
  projectId: ProjectId,
  aliases: ReadonlyArray<Alias>,
) {
  const updated = countCoveredAliases(aliases);
  const existingKeys = new Set(
    previous.filter((entry) => entry.projectId === projectId).map(aliasKey),
  );
  const replacements = new Set(updated.filter((alias) => alias.covered).map(aliasKey));
  return [
    ...previous.filter(
      (entry) => entry.projectId !== projectId || !replacements.has(aliasKey(entry)),
    ),
    ...updated
      .filter((alias) => alias.covered || !existingKeys.has(aliasKey(alias)))
      .map((alias) => ({ projectId, ...alias })),
  ];
}

interface PhysicalOccurrence {
  readonly raw: string;
  readonly legacy: string;
  readonly rawIndex: number;
  readonly legacyIndex: number;
  readonly rawTotal: number;
}

export function coveredOccurrenceMatches(
  entries: ReadonlyArray<OwnedCoverage>,
  layer: Covered["layer"],
  occurrence: PhysicalOccurrence,
  owner?: string,
) {
  const matches = entries.filter(
    (entry) =>
      entry.layer === layer &&
      (entry.fingerprint === occurrence.raw || entry.fingerprint === occurrence.legacy),
  );
  if (owner === undefined)
    return matches.some((entry) => {
      const index =
        entry.fingerprint === occurrence.raw ? occurrence.rawIndex : occurrence.legacyIndex;
      return index <= (entry.count ?? 1);
    });
  return (
    matches.every((entry) => entry.owner === owner) &&
    matches.some(
      (entry) => entry.fingerprint === occurrence.raw && (entry.count ?? 1) === occurrence.rawTotal,
    )
  );
}

function projectOwnership(
  rows: ReadonlyArray<Repository.SimMemoryRecordRow>,
  projectId: ProjectId,
) {
  const claims = new Map<string, Claim[]>();
  const covered = new Map<string, OwnedCoverage[]>();
  const addCovered = (owner: string, alias: Alias) => {
    if (!alias.covered) return;
    const entries = covered.get(alias.lessonId) ?? [];
    entries.push({ owner, ...alias.covered });
    covered.set(alias.lessonId, entries);
  };
  const add = (id: string, claim: Claim) => {
    const existing = claims.get(id);
    if (existing) existing.push(claim);
    else claims.set(id, [claim]);
  };
  for (const row of rows) {
    const owner = row.recordId;
    if (row.projectId === projectId)
      add(row.lessonId, { owner, kind: row.pendingJson ? "pending" : "current" });
    const payload = storedPayload(row);
    if (isSimError(payload)) return Result.fail(payload);
    let hiddenLessons = payload.hiddenLessons ?? [];
    if (row.pendingJson !== null) {
      const intent = recoverableIntent(row);
      if (isSimError(intent)) return Result.fail(intent);
      for (const patch of intent.patches) {
        if (patch.projectId !== projectId) continue;
        hiddenLessons = mergeHiddenLessons(
          hiddenLessons,
          projectId,
          patch.aliases?.filter((alias) => alias.covered) ?? [],
        );
        for (const edit of patch.edits) {
          add(edit.kind === "write" ? edit.state.lessonId : edit.lessonId, {
            owner,
            kind: "pending",
          });
        }
      }
    }
    for (const alias of hiddenLessons) {
      if (alias.projectId !== projectId) continue;
      if (alias.covered) addCovered(owner, alias);
      else
        add(alias.lessonId, {
          owner,
          kind: "hidden",
          evidence: alias.evidence,
          legacySeedHash: alias.legacySeedHash,
        });
    }
    if (
      row.originProjectId === projectId &&
      row.projectId !== projectId &&
      !payload.hiddenLessons?.some(
        (alias) => alias.projectId === projectId && alias.lessonId === row.lessonId,
      )
    ) {
      add(row.lessonId, { owner, kind: "hidden" });
    }
  }
  return Result.succeed({ claims, covered });
}

type OverlayAccess = {
  readonly snapshot: ProjectLessonsSnapshot;
  readonly effectiveById: ReadonlyMap<string, ParsedLesson>;
  readonly claims: Ownership;
  readonly isCovered: (lesson: ParsedLesson, layer: "seed" | "overlay", owner?: string) => boolean;
  readonly refresh: Effect.Effect<ProjectLessonsSnapshot, ProjectLessonOverlayError>;
  readonly replace: (content: string) => Effect.Effect<unknown, ProjectLessonOverlayError>;
};
type OverlayMap = ReadonlyMap<ProjectId, OverlayAccess>;
type OverlayEnv = FileSystem.FileSystem | Path.Path | ProjectStore.ProjectStoreV2;

function layerFingerprint(
  snapshot: ProjectLessonsSnapshot,
  layer: "seed" | "overlay",
  lesson: ParsedLesson,
) {
  return (
    "raw:" +
    digest(entryEvidence(layer === "seed" ? snapshot.seed.document : snapshot.stored, lesson))
  );
}

function coveredLessonMatcher(
  snapshot: ProjectLessonsSnapshot,
  covered: ReadonlyMap<string, ReadonlyArray<OwnedCoverage>>,
): OverlayAccess["isCovered"] {
  const occurrences = new Map<ParsedLesson, PhysicalOccurrence>();
  for (const [layer, document] of [
    ["seed", snapshot.seed.document],
    ["overlay", snapshot.stored],
  ] as const) {
    const groups = Map.groupBy(
      document.lessons.filter((lesson) => covered.has(lesson.entry.id)),
      (lesson) => lesson.entry.id,
    );
    for (const lessons of groups.values()) {
      const legacyCounts = new Map<string, number>();
      const physical = lessons.map((lesson) => {
        const legacy = digest([lesson.entry, lesson.rawMetadata]);
        const legacyIndex = (legacyCounts.get(legacy) ?? 0) + 1;
        legacyCounts.set(legacy, legacyIndex);
        return { lesson, legacy, legacyIndex, raw: layerFingerprint(snapshot, layer, lesson) };
      });
      for (const group of Map.groupBy(physical, (entry) => entry.raw).values()) {
        group.forEach(({ lesson, ...entry }, index) =>
          occurrences.set(lesson, { ...entry, rawIndex: index + 1, rawTotal: group.length }),
        );
      }
    }
  }
  return (lesson, layer, owner) => {
    const occurrence = occurrences.get(lesson);
    const entries = covered.get(lesson.entry.id);
    return !!occurrence && !!entries && coveredOccurrenceMatches(entries, layer, occurrence, owner);
  };
}

function matchesDepartingLesson(lesson: ParsedLesson, text: string, owner: string) {
  return (
    normalizeLessonText(lesson.entry.text) === text &&
    lesson.rawMetadata?.suppressed !== true &&
    (lesson.rawMetadata?.simId === undefined || lesson.rawMetadata.simId === owner)
  );
}

function coverMatchingGroups(
  snapshot: ProjectLessonsSnapshot,
  isCovered: OverlayAccess["isCovered"],
  lessonId: string,
  layer: Covered["layer"],
  entries: ReadonlyArray<ParsedLesson>,
): Result.Result<Alias[], SimMemoryError> {
  const aliases: Alias[] = [];
  for (const [fingerprint, group] of Map.groupBy(entries, (lesson) =>
    layerFingerprint(snapshot, layer, lesson),
  )) {
    const visible = group.filter((lesson) => !isCovered(lesson, layer));
    if (!visible.length) continue;
    // A count describes a prefix. It cannot claim only the tail of a covered group.
    if (visible.length !== group.length) return Result.fail(failure("concurrent_modification"));
    aliases.push({
      lessonId,
      covered: { layer, fingerprint, count: visible.length },
    });
  }
  return Result.succeed(aliases);
}

function departureEdits(
  { snapshot, claims, effectiveById, isCovered }: OverlayAccess,
  current: LessonState,
  includeCanonical: boolean,
): Result.Result<{ readonly edits: Edit[]; readonly covered: Alias[] }, SimMemoryError> {
  const edits: Edit[] = [];
  const covered: Alias[] = [];
  const seedsById = Map.groupBy(snapshot.seed.document.lessons, (lesson) => lesson.entry.id);
  const storedById = Map.groupBy(snapshot.stored.lessons, (lesson) => lesson.entry.id);
  const visibleStoredById = Map.groupBy(snapshot.visibleStored, (lesson) => lesson.entry.id);
  const canonical = effectiveById.get(current.lessonId);
  const departingText = normalizeLessonText(current.body.fields.text);
  const belongs = (lesson: ParsedLesson) =>
    matchesDepartingLesson(lesson, departingText, current.id);
  for (const lessonId of new Set([...seedsById.keys(), ...storedById.keys()])) {
    const seed = seedsById.get(lessonId) ?? [];
    const overlay = storedById.get(lessonId) ?? [];
    const isCanonical = lessonId === current.lessonId;
    if (isCanonical && !includeCanonical) continue;
    const lesson = isCanonical ? canonical : (overlay.at(-1) ?? seed.at(-1));
    if (!lesson) continue;
    const owners = claims.get(lessonId) ?? [];
    const foreignClaim = owners.some(
      (claim) => claim.owner !== current.id || claim.kind !== "current",
    );
    if (isCanonical && (foreignClaim || !belongs(lesson))) continue;
    let coverSeed = true;
    let coverOverlay = true;
    if (!isCanonical) {
      if (
        overlay.at(-1)?.rawMetadata?.suppressed === true ||
        owners.some((claim) => claim.kind !== "current")
      ) {
        continue;
      }
      const visibleOverlay = visibleStoredById.get(lessonId) ?? [];
      if (visibleOverlay.length > 0) {
        const hasForeignManagedOverlay = (entry: ParsedLesson) =>
          entry.rawMetadata?.simId !== undefined && entry.rawMetadata.simId !== current.id;
        if (hasForeignManagedOverlay(visibleOverlay.at(-1)!)) continue;
        if (visibleOverlay.some(hasForeignManagedOverlay)) coverSeed = false;
      } else {
        if (foreignClaim) continue;
        if (!seed.some((entry) => belongs(entry) && !isCovered(entry, "seed"))) continue;
        coverOverlay = false;
      }
    }
    const mixedAlias = !isCanonical && [...seed, ...overlay].some((entry) => !belongs(entry));
    if (
      mixedAlias ||
      overlay.some((entry) => isCovered(entry, "overlay")) ||
      seed.some((entry) => isCovered(entry, "seed"))
    ) {
      const layers: Array<readonly [Covered["layer"], ReadonlyArray<ParsedLesson>]> = [];
      if (coverSeed) layers.push(["seed", seed]);
      if (coverOverlay) layers.push(["overlay", overlay]);
      for (const [layer, entries] of layers) {
        const grouped = coverMatchingGroups(
          snapshot,
          isCovered,
          lessonId,
          layer,
          entries.filter(belongs),
        );
        if (Result.isFailure(grouped)) return Result.fail(grouped.failure);
        covered.push(...grouped.success);
      }
      if (!foreignClaim && coverOverlay && overlay.length > 0) {
        let removeStart = overlay.length;
        while (
          removeStart > 0 &&
          belongs(overlay[removeStart - 1]!) &&
          !isCovered(overlay[removeStart - 1]!, "overlay")
        ) {
          removeStart -= 1;
        }
        // Only remove trailing entries when no identical fingerprint remains earlier on disk.
        while (removeStart < overlay.length) {
          const prefixFingerprints = new Set(
            overlay
              .slice(0, removeStart)
              .map((entry) => layerFingerprint(snapshot, "overlay", entry)),
          );
          let splitIndex = -1;
          for (let index = removeStart; index < overlay.length; index += 1) {
            if (prefixFingerprints.has(layerFingerprint(snapshot, "overlay", overlay[index]!))) {
              splitIndex = index;
            }
          }
          if (splitIndex === -1) break;
          removeStart = splitIndex + 1;
        }
        for (let index = removeStart; index < overlay.length; index += 1) {
          edits.push({ kind: "remove", lessonId });
        }
      }
      continue;
    }
    if (!belongs(lesson) || foreignClaim) continue;
    edits.push(
      seed.length > 0 || overlay.length > 1
        ? { kind: "hide", lessonId, date: lesson.entry.date, suppressedBy: current.id }
        : { kind: "remove", lessonId },
    );
  }
  return Result.succeed({ edits, covered });
}

function legacyDepartureAliases(
  row: Repository.SimMemoryRecordRow,
  patch: Patch,
  overlays: OverlayMap,
): Alias[] {
  const seed = overlays.get(patch.projectId)?.snapshot.seed;
  return patch.edits.flatMap((edit) => {
    if (edit.kind === "write") return [];
    // A legacy intent authenticated the complete source file. Retain proof for
    // entries matching the staged owner's body, even if unrelated lines later change.
    const keys = new Set(["id:" + edit.lessonId]);
    const entries = seed?.document.lessons.filter(({ entry }) => entry.id === edit.lessonId) ?? [];
    const owned =
      seed?.contentHash === patch.seedHash &&
      entries.length > 0 &&
      entries.every((lesson) => {
        const body = bodyFromLesson(lesson);
        return (
          Option.isSome(body) &&
          bodyHash(body.value) === row.contentHash &&
          (lesson.rawMetadata?.simId === undefined || lesson.rawMetadata.simId === row.recordId)
        );
      });
    return [
      {
        lessonId: edit.lessonId,
        legacySeedHash: owned && seed ? affectedEntriesHash(seed.document, keys) : undefined,
      },
    ];
  });
}

function destinationOccupied({ snapshot, claims, isCovered }: OverlayAccess, next: LessonState) {
  const stored = snapshot.stored.lessons;
  const seedsById = Map.groupBy(snapshot.seed.document.lessons, (lesson) => lesson.entry.id);
  const overlaysById = Map.groupBy(stored, (lesson) => lesson.entry.id);
  const ids = new Set([next.lessonId]);
  for (const [id, owners] of claims) {
    if (owners.some((claim) => claim.owner === next.id && claim.kind === "hidden")) ids.add(id);
  }
  const nextText = normalizeLessonText(next.body.fields.text);
  for (const id of new Set([...seedsById.keys(), ...overlaysById.keys()])) {
    const shadow = overlaysById.get(id)?.findLast((lesson) => !isCovered(lesson, "overlay"));
    const effective = shadow
      ? [shadow]
      : seedsById.get(id)?.filter((lesson) => !isCovered(lesson, "seed"));
    if (effective?.some((lesson) => normalizeLessonText(lesson.entry.text) === nextText))
      ids.add(id);
  }
  for (const id of ids) {
    const owners = claims.get(id) ?? [];
    if (owners.some((claim) => claim.owner !== next.id || claim.kind !== "hidden")) return true;
    const seeds = seedsById.get(id) ?? [];
    const overlays = overlaysById.get(id) ?? [];
    if (!seeds.length && !overlays.length) continue;
    if (
      [...seeds, ...overlays].some(
        ({ rawMetadata }) => rawMetadata?.simId !== undefined && rawMetadata.simId !== next.id,
      )
    )
      return true;
    const claim = owners[0];
    if (!claim) {
      if (
        seeds.every((lesson) => isCovered(lesson, "seed", next.id)) &&
        overlays.every((lesson) => isCovered(lesson, "overlay", next.id))
      )
        continue;
      return true;
    }
    if (
      seeds.some((lesson) => isCovered(lesson, "seed")) ||
      overlays.some((lesson) => isCovered(lesson, "overlay"))
    )
      return true;
    const keys = new Set(["id:" + id]);
    if (claim.evidence) {
      if (seeds.length && affectedEntriesHash(snapshot.seed.document, keys) !== claim.evidence.seed)
        return true;
      const actual = affectedEntriesHash(snapshot.stored, keys);
      if (
        overlays.length &&
        actual !== claim.evidence.overlay &&
        actual !== claim.evidence.published
      )
        return true;
    } else if (
      (seeds.length > 0 &&
        affectedEntriesHash(snapshot.seed.document, keys) !== claim.legacySeedHash) ||
      overlays.length !== 1 ||
      overlays[0]?.rawMetadata?.suppressed !== true ||
      overlays[0].rawMetadata.simId !== next.id ||
      overlays[0].entry.text !== "SIM hidden " + id
    ) {
      return true;
    }
  }
  return false;
}

function patchesFor(
  current: LessonState | undefined,
  intent: Pick<Intent, "next" | "supersede">,
  overlays: OverlayMap,
): Result.Result<ReadonlyArray<Patch>, SimMemoryError> {
  const { next, supersede } = intent;
  const patches: Patch[] = [];
  for (const [projectId, access] of overlays) {
    const { snapshot, claims } = access;
    const edits: Edit[] = [];
    const aliases: Alias[] = [];
    const selected =
      current?.projectId === projectId ? access.effectiveById.get(current.lessonId) : undefined;
    const rawOverlay =
      current?.projectId === projectId ? matchingStored(snapshot, current.lessonId) : undefined;
    // An upsert normally targets the last overlay with this ID. A covered shadow can
    // sit above the selected seed or overlay and must survive a managed write.
    const writeTarget =
      selected && rawOverlay && selected !== rawOverlay
        ? {
            selectedOverlay: snapshot.visibleStored.includes(selected)
              ? digest(entryEvidence(snapshot.stored, selected))
              : null,
          }
        : {};
    if (current?.scope === "project" && current.projectId === projectId) {
      const hasCoveredSlot =
        writeTarget.selectedOverlay !== undefined ||
        snapshot.seed.document.lessons.some(
          (lesson) => lesson.entry.id === current.lessonId && access.isCovered(lesson, "seed"),
        ) ||
        snapshot.stored.lessons.some(
          (lesson) => lesson.entry.id === current.lessonId && access.isCovered(lesson, "overlay"),
        );
      if (next.projectId === projectId && selected && hasCoveredSlot) {
        const text = normalizeLessonText(selected.entry.text);
        const seedEntries = snapshot.seed.document.lessons.filter(
          (lesson) =>
            lesson.entry.id === current.lessonId &&
            matchesDepartingLesson(lesson, text, current.id),
        );
        const overlayEntries = snapshot.stored.lessons.filter(
          (lesson) =>
            lesson !== selected &&
            lesson.entry.id === current.lessonId &&
            matchesDepartingLesson(lesson, text, current.id),
        );
        for (const [layer, entries] of [
          ["seed", seedEntries],
          ["overlay", overlayEntries],
        ] as const) {
          const grouped = coverMatchingGroups(
            snapshot,
            access.isCovered,
            current.lessonId,
            layer,
            entries,
          );
          if (Result.isFailure(grouped)) return Result.fail(grouped.failure);
          aliases.push(...grouped.success);
        }
      }
      if (next.projectId !== projectId || next.scope !== "project") {
        const departing = departureEdits(access, current, true);
        if (Result.isFailure(departing)) return Result.fail(departing.failure);
        const { edits: departingEdits, covered: departingCovered } = departing.success;
        if (
          !departingCovered.some((alias) => alias.lessonId === current.lessonId) &&
          !departingEdits.some(
            (edit) => edit.kind !== "write" && edit.lessonId === current.lessonId,
          )
        )
          return Result.fail(failure("concurrent_modification"));
        edits.push(...departingEdits);
        aliases.push(...departingCovered);
      } else if (
        !supersede &&
        normalizeLessonText(current.body.fields.text) !== normalizeLessonText(next.body.fields.text)
      ) {
        const departing = departureEdits(access, current, false);
        if (Result.isFailure(departing)) return Result.fail(departing.failure);
        edits.push(...departing.success.edits);
        aliases.push(...departing.success.covered);
      } else if (supersede) {
        edits.push({
          kind: "write",
          ...writeTarget,
          state: {
            ...current,
            status: "superseded",
            revision: current.revision + 1,
            updatedAt: next.updatedAt,
          },
        });
      }
    }
    if (next.scope === "project" && next.projectId === projectId) {
      const collision = snapshot.merged.some(
        ({ entry, rawMetadata }) =>
          !(current?.projectId === projectId && entry.id === current.lessonId) &&
          !(rawMetadata?.status === "superseded" && typeof rawMetadata.simId === "string") &&
          (entry.id === next.lessonId ||
            normalizeLessonText(entry.text) === normalizeLessonText(next.body.fields.text)),
      );
      const sameProject = current?.projectId === projectId;
      const newIdOccupied =
        supersede &&
        (claims.has(next.lessonId) ||
          matchingStored(snapshot, next.lessonId) !== undefined ||
          snapshot.seed.document.lessons.some(({ entry }) => entry.id === next.lessonId));
      if (sameProject ? collision || newIdOccupied : destinationOccupied(access, next)) {
        return Result.fail(failure("concurrent_modification"));
      }
      edits.push({ kind: "write", state: next, ...(supersede ? {} : writeTarget) });
    }
    if (edits.length === 0 && aliases.length === 0) continue;
    const content = editOverlay(snapshot.overlay.raw, edits);
    const keys = editKeys(edits);
    if (next.projectId === projectId) {
      for (const [id, owners] of claims) {
        if (owners.some((claim) => claim.owner === next.id && claim.kind === "hidden"))
          keys.add("id:" + id);
      }
    }
    for (const state of [current, next]) {
      if (state?.projectId === projectId) {
        keys.add(`id:${state.lessonId}`);
        keys.add(lessonTextKey(state.body.fields.text));
      }
    }
    for (const edit of edits) {
      if (edit.kind === "hide") keys.add(lessonTextKey(`SIM hidden ${edit.lessonId}`));
    }
    // A differently worded overlay shadow can change whether a same-text seed alias is hidden.
    for (const { entry } of snapshot.seed.document.lessons) {
      if (keys.has(lessonTextKey(entry.text))) keys.add(`id:${entry.id}`);
    }
    const published = parseLessonsDocument(content);
    for (const alias of aliases) keys.add("id:" + alias.lessonId);
    for (const edit of edits) {
      if (
        edit.kind === "write" ||
        aliases.some((alias) => alias.covered && alias.lessonId === edit.lessonId)
      )
        continue;
      const keys = new Set(["id:" + edit.lessonId]);
      aliases.push({
        lessonId: edit.lessonId,
        evidence: {
          seed: affectedEntriesHash(snapshot.seed.document, keys),
          overlay: affectedEntriesHash(snapshot.stored, keys),
          published: affectedEntriesHash(published, keys),
        },
      });
    }
    patches.push({
      projectId,
      aliases: countCoveredAliases(aliases),
      seedHash: snapshot.seed.contentHash,
      ...(snapshot.seed.path === undefined ? {} : { seedPath: snapshot.seed.path }),
      before: snapshot.overlay.contentHash,
      guard: {
        version: 1,
        keys: [...keys],
        seed: affectedEntriesHash(snapshot.seed.document, keys),
        before: affectedEntriesHash(snapshot.overlay.document, keys),
        after: affectedEntriesHash(parseLessonsDocument(content), keys),
      },
      after: computeProjectLessonContentHash(content === "" ? null : content),
      edits,
    });
  }
  return Result.succeed(patches);
}

const make = Effect.gen(function* () {
  const repo = yield* Repository.SimMemoryRepository;
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const semaphore = yield* Semaphore.make(1);

  const withEnv = <A, E>(effect: Effect.Effect<A, E, OverlayEnv>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProjectStore.ProjectStoreV2, projects),
    );
  const serialized = <A>(effect: Effect.Effect<A, SimMemoryError>) =>
    semaphore.withPermits(1)(effect);

  const withOverlays = Effect.fn("SimMemoryService.withOverlays")(function* <A>(
    ids: ReadonlyArray<ProjectId>,
    use: (access: OverlayMap) => Effect.Effect<A, SimMemoryError>,
    selectedRoot?: string,
  ) {
    const unique = [...new Set(ids)].sort();
    const open = (index: number, access: OverlayMap): Effect.Effect<A, SimMemoryError> => {
      const id = unique[index];
      if (id === undefined) return use(access);
      return Effect.gen(function* () {
        const registered = yield* projects.get(id).pipe(Effect.mapError(mapError));
        if (Option.isNone(registered)) return yield* failure("project_not_found");
        return yield* withEnv(
          withRegisteredProjectLessonOverlay(
            {
              selectedRoot: selectedRoot ?? registered.value.workspaceRoot,
              stateDir,
              authorizedProjectId: id,
            },
            ({ snapshot, refresh, replace }) =>
              Effect.gen(function* () {
                const rows = yield* repo.listProjectOwnership(id).pipe(Effect.mapError(mapError));
                const ownership = projectOwnership(rows, id);
                if (Result.isFailure(ownership)) return yield* ownership.failure;
                const { claims, covered } = ownership.success;
                const isCovered = coveredLessonMatcher(snapshot, covered);
                const projected = projectVisibleLessons(
                  snapshot.seed,
                  snapshot.overlay,
                  (lesson, layer) => {
                    if (isCovered(lesson, layer)) return false;
                    const owners = claims.get(lesson.entry.id) ?? [];
                    return (
                      owners.every((claim) => claim.kind === "current") &&
                      (lesson.rawMetadata?.simId === undefined ||
                        owners.some((claim) => claim.owner === lesson.rawMetadata?.simId))
                    );
                  },
                );
                return yield* open(
                  index + 1,
                  new Map([
                    ...access,
                    [
                      id,
                      {
                        snapshot: projected,
                        effectiveById: new Map(
                          projected.merged.map((lesson) => [lesson.entry.id, lesson]),
                        ),
                        claims,
                        isCovered,
                        refresh: withEnv(refresh),
                        replace: (content: string) => withEnv(replace(content)),
                      },
                    ],
                  ]),
                );
              }),
          ),
        ).pipe(Effect.mapError(mapError));
      });
    };
    return yield* open(0, new Map());
  });

  const loadState = Effect.fn("SimMemoryService.loadState")(function* (
    row: Repository.SimMemoryRecordRow | undefined,
    projectId: ProjectId | null,
    lessonId: string,
    overlays: OverlayMap,
  ) {
    let body: Body;
    let updatedAt: string;
    if (row?.scope === "global") {
      const parsed = storedPayload(row);
      if (isSimError(parsed)) return yield* parsed;
      if (parsed.body === undefined) return yield* failure("storage_error");
      body = parsed.body;
      updatedAt = row.updatedAt;
    } else {
      const overlay = projectId === null ? undefined : overlays.get(projectId);
      const snapshot = overlay?.snapshot;
      const lesson =
        row?.status === "superseded"
          ? snapshot?.visibleStored.findLast(
              ({ entry, rawMetadata }) =>
                entry.id === lessonId &&
                rawMetadata?.simId === row.recordId &&
                rawMetadata.status === "superseded",
            )
          : overlay?.effectiveById.get(lessonId);
      if (lesson === undefined || lesson.rawMetadata?.suppressed === true) {
        return yield* failure(row === undefined ? "not_found" : "concurrent_modification");
      }
      if (row === undefined && lesson.rawMetadata?.simId !== undefined) {
        return yield* failure("not_found");
      }
      if (
        row !== undefined &&
        lesson.rawMetadata?.simId !== undefined &&
        lesson.rawMetadata.simId !== row.recordId
      ) {
        return yield* failure("concurrent_modification");
      }
      const expectedOwner =
        row?.recordId ?? (projectId === null ? undefined : simLegacyRecordKey(projectId, lessonId));
      if (
        overlay?.claims
          .get(lessonId)
          ?.some(
            (claim) =>
              claim.kind !== "current" ||
              (expectedOwner !== undefined && claim.owner !== expectedOwner),
          )
      ) {
        return yield* failure("not_found");
      }
      const decoded = bodyFromLesson(lesson);
      if (Option.isNone(decoded)) return yield* failure("invalid_input");
      body = decoded.value;
      updatedAt = row?.updatedAt ?? lesson.entry.updatedAt;
    }
    let revision = row?.revision ?? 1;
    const hash = bodyHash(body);
    if (row !== undefined && row.contentHash !== hash) {
      if (row.scope !== "project" || row.pendingJson !== null) {
        return yield* failure("concurrent_modification");
      }
      updatedAt = yield* now;
      const reconciled = yield* repo
        .updateRecordCas({
          recordId: row.recordId,
          expectedRevision: revision,
          nextRevision: revision + 1,
          expectedPendingJson: null,
          contentHash: hash,
          updatedAt,
        })
        .pipe(Effect.mapError(mapError));
      if (reconciled.status !== "updated") return yield* failure("revision_conflict");
      revision = reconciled.record.revision;
    }
    const id =
      row?.recordId ?? (projectId === null ? undefined : simLegacyRecordKey(projectId, lessonId));
    if (id === undefined) return yield* failure("not_found");
    return {
      id,
      lessonId,
      scope: row?.scope ?? "project",
      projectId,
      body,
      status: row?.status ?? "active",
      revision,
      supersedesId: row?.supersedesId ?? null,
      updatedAt,
    } satisfies LessonState;
  });

  const present = Effect.fn("SimMemoryService.present")(function* (
    caller: SimMemoryCaller,
    state: LessonState,
  ) {
    const stats = yield* repo.getModelStats({ recordId: state.id, revision: state.revision });
    const parent =
      state.supersedesId === null ? Option.none() : yield* repo.getRecordById(state.supersedesId);
    return {
      ...state.body.fields,
      ...(state.body.injectionPolicyInvalid === true ? { injectionPolicyInvalid: true } : {}),
      ...(state.body.requestedModel === undefined
        ? {}
        : { requestedModel: state.body.requestedModel }),
      id: state.id,
      lessonId: state.lessonId,
      scope: state.scope,
      ...(state.scope === "project" && state.projectId !== null
        ? { projectId: state.projectId }
        : {}),
      date: state.body.date,
      occurrences: state.body.occurrences,
      status: state.status,
      revision: state.revision,
      updatedAt: state.updatedAt,
      ...(Option.isSome(parent) && canSee(caller, parent.value)
        ? { supersedesId: parent.value.recordId }
        : {}),
      modelStats:
        state.scope === "project"
          ? stats
          : stats.map(({ lastObservedSummary: _summary, ...stat }) => stat),
    } satisfies SimMemoryRecord;
  }, Effect.mapError(mapError));

  const rowFor = (
    state: LessonState,
    origin: ProjectId | null,
    payload: Payload,
    req?: Request,
  ): Repository.SimMemoryInsertRecordInput => ({
    recordId: state.id,
    lessonId: state.lessonId,
    originProjectId: origin,
    projectId: state.projectId,
    scope: state.scope,
    status: state.status,
    supersedesId: state.supersedesId,
    revision: state.revision,
    contentHash: bodyHash(state.body),
    payloadJson: JSON.stringify({
      hiddenLessons: payload.hiddenLessons,
      receipts:
        req === undefined
          ? payload.receipts
          : {
              ...payload.receipts,
              [req.key]: { digest: req.digest, destinations: req.destinations },
            },
      ...(state.scope === "global" ? { body: state.body } : {}),
    } satisfies Payload),
    lastRequestId: req?.key,
    updatedAt: state.updatedAt,
  });

  const applyPatches = Effect.fn("SimMemoryService.applyPatches")(function* (
    intent: Intent,
    overlays: OverlayMap,
    allowRebase = false,
  ) {
    const expected = new Map<ProjectId, string>();
    const writes: { readonly content: string; readonly overlay: OverlayAccess }[] = [];
    for (const patch of intent.patches) {
      const overlay = overlays.get(patch.projectId);
      if (overlay === undefined) return yield* failure("storage_error");
      const { snapshot } = overlay;
      const keys = patchKeys(patch);
      const seedChanged = snapshot.seed.contentHash !== patch.seedHash;
      if (
        snapshot.seed.path !== patch.seedPath ||
        (seedChanged &&
          (!allowRebase ||
            !patch.guard ||
            affectedEntriesHash(snapshot.seed.document, keys) !== patch.guard.seed))
      ) {
        return yield* failure("concurrent_modification");
      }
      expected.set(patch.projectId, snapshot.overlay.contentHash);
      if (snapshot.overlay.contentHash === patch.after) continue;
      const rebasing = snapshot.overlay.contentHash !== patch.before;
      if (rebasing) {
        if (!allowRebase) return yield* failure("concurrent_modification");
        const actual = affectedEntriesHash(snapshot.overlay.document, keys);
        if (actual === (patch.guard?.after ?? patch.entriesAfter)) continue;
        if (actual !== (patch.guard?.before ?? patch.entriesBefore))
          return yield* failure("concurrent_modification");
      }
      const content = editOverlay(snapshot.overlay.raw, patch.edits);
      const after = computeProjectLessonContentHash(content === "" ? null : content);
      if (
        rebasing
          ? affectedEntriesHash(parseLessonsDocument(content), keys) !==
            (patch.guard?.after ?? patch.entriesAfter)
          : after !== patch.after
      ) {
        return yield* failure("concurrent_modification");
      }
      expected.set(patch.projectId, after);
      writes.push({ content, overlay });
    }
    const gate = yield* SimMemoryWriteGate;
    for (const { content, overlay } of writes) {
      yield* overlay.replace(content).pipe(Effect.mapError(mapError));
      yield* gate("afterOverlay");
    }
    // An independent editor does not participate in the shared overlay lock.
    for (const patch of intent.patches) {
      const overlay = overlays.get(patch.projectId);
      if (overlay === undefined) return yield* failure("storage_error");
      const snapshot = yield* overlay.refresh.pipe(Effect.mapError(mapError));
      if (
        snapshot.seed.path !== patch.seedPath ||
        snapshot.seed.contentHash !== overlay.snapshot.seed.contentHash ||
        snapshot.overlay.contentHash !== expected.get(patch.projectId)
      ) {
        return yield* failure("concurrent_modification");
      }
    }
  });

  const lostFinalization = failure("revision_conflict");
  const finalize = Effect.fn("SimMemoryService.finalize")(function* (
    row: Repository.SimMemoryRecordRow,
    intent: Intent,
    overlays: OverlayMap,
  ) {
    const { next, request: req } = intent;
    const payload = storedPayload(row);
    if (isSimError(payload)) return yield* payload;
    const previous = payload.hiddenLessons ?? [];
    let hiddenLessons = intent.supersede
      ? previous
      : previous.filter(
          (alias) =>
            alias.projectId !== next.projectId ||
            alias.lessonId !== next.lessonId ||
            (alias.covered !== undefined && row.projectId === next.projectId),
        );
    for (const patch of intent.patches) {
      const aliases = patch.aliases ?? legacyDepartureAliases(row, patch, overlays);
      if (aliases.length)
        hiddenLessons = mergeHiddenLessons(hiddenLessons, patch.projectId, aliases);
    }
    if (intent.supersede) {
      const result = yield* repo
        .supersedeRecordCas({
          supersededId: row.recordId,
          expectedRevision: row.revision,
          expectedPendingJson: row.pendingJson,
          supersededPayloadJson:
            hiddenLessons === previous
              ? undefined
              : yield* encodePayload({ ...payload, hiddenLessons }).pipe(Effect.mapError(mapError)),
          supersededPendingJson: null,
          replacement: rowFor(next, next.projectId, emptyPayload, req),
          updatedAt: next.updatedAt,
        })
        .pipe(Effect.mapError(mapError));
      if (result.status !== "superseded") return yield* lostFinalization;
      return;
    }
    const updated = rowFor(
      next,
      row.originProjectId,
      { ...payload, hiddenLessons: hiddenLessons.length ? hiddenLessons : undefined },
      req,
    );
    const result = yield* repo
      .updateRecordCas({
        ...updated,
        expectedPendingJson: row.pendingJson,
        expectedRevision: row.revision,
        nextRevision: next.revision,
        pendingJson: null,
      })
      .pipe(Effect.mapError(mapError));
    if (result.status !== "updated") return yield* lostFinalization;
  });

  const recover = Effect.fn("SimMemoryService.recover")(function* (
    row: Repository.SimMemoryRecordRow,
    intent: Intent,
    allowRebase = false,
  ) {
    return yield* withOverlays(
      intent.patches.map(({ projectId }) => projectId),
      (overlays) =>
        Effect.gen(function* () {
          const fresh = yield* repo.getRecordById(row.recordId).pipe(Effect.mapError(mapError));
          if (
            Option.isNone(fresh) ||
            fresh.value.pendingJson === null ||
            fresh.value.revision !== row.revision ||
            fresh.value.pendingJson !== row.pendingJson
          ) {
            return "stale" as const;
          }
          // Exact pending bytes identify the already decoded intent and its authorized endpoints.
          yield* applyPatches(intent, overlays, allowRebase);
          return yield* finalize(fresh.value, intent, overlays).pipe(
            Effect.as("applied" as const),
            Effect.catchIf(
              (error) => error === lostFinalization,
              () => Effect.succeed("stale" as const),
            ),
          );
        }),
    );
  });

  const availableRow = Effect.fn("SimMemoryService.availableRow")(function* (
    caller: SimMemoryCaller,
    id: string,
  ) {
    const row = yield* repo.getRecordById(id).pipe(Effect.mapError(mapError));
    if (Option.isNone(row)) return undefined;
    if (!canSee(caller, row.value, true)) return yield* failure("unauthorized");
    if (row.value.pendingJson === null) return row.value;
    const intent = recoverableIntent(row.value);
    if (isSimError(intent)) return yield* intent;
    if (intent.request.destinations.some((where) => !canSee(caller, where, true)))
      return yield* failure("unauthorized");
    yield* recover(row.value, intent);
    const current = yield* repo.getRecordById(id).pipe(Effect.mapError(mapError));
    if (Option.isNone(current)) return undefined;
    if (!canSee(caller, current.value, true)) return yield* failure("unauthorized");
    if (current.value.pendingJson !== null) return yield* failure("concurrent_modification");
    return current.value;
  });

  const projectIdsFor = Effect.fn("SimMemoryService.projectIdsFor")(function* (
    caller: SimMemoryCaller,
    requested?: ReadonlyArray<ProjectId>,
  ) {
    const filter =
      requested?.filter((id) => hasProject(caller, id)) ??
      (caller.projectIds === "all" ? undefined : caller.projectIds);
    if (filter?.length === 0) return [];
    const rows = yield* projects
      .list(filter === undefined ? undefined : { projectIds: filter })
      .pipe(Effect.mapError(mapError));
    return rows
      .map(({ projectId }) => projectId)
      .filter((id) => hasProject(caller, id) && (filter?.includes(id) ?? true));
  });

  const locateLegacy = Effect.fn("SimMemoryService.locateLegacy")(function* (
    caller: SimMemoryCaller,
    id: string,
  ) {
    if (!id.startsWith("legacy:")) return yield* failure("not_found");
    for (const projectId of yield* projectIdsFor(caller)) {
      const found = yield* withOverlays([projectId], (overlays) =>
        Effect.succeed(
          overlays
            .get(projectId)
            ?.snapshot.merged.find(({ entry }) => simLegacyRecordKey(projectId, entry.id) === id),
        ),
      );
      if (found !== undefined && found.rawMetadata?.simId === undefined)
        return { projectId, lessonId: found.entry.id };
    }
    return yield* failure("not_found");
  });

  const replay = Effect.fn("SimMemoryService.replay")(function* (
    caller: SimMemoryCaller,
    req: Request,
    committedOnly = false,
  ) {
    const found = yield* repo.getRecordByRequestKey(req.key).pipe(Effect.mapError(mapError));
    if (Option.isNone(found)) return undefined;
    let row = found.value;
    if (!canSee(caller, row, true)) return yield* failure("unauthorized");
    const existing = storedPayload(row);
    if (isSimError(existing)) return yield* existing;
    const existingReceipt = existing.receipts[req.key];
    if (existingReceipt !== undefined) {
      if (existingReceipt.destinations.some((where) => !canSee(caller, where, true)))
        return yield* failure("unauthorized");
      if (existingReceipt.digest !== req.digest) return yield* failure("invalid_input");
    }
    if (row.pendingJson !== null) {
      if (committedOnly) return yield* failure("concurrent_modification");
      const intent = recoverableIntent(row);
      if (isSimError(intent)) return yield* intent;
      if (intent.request.destinations.some((where) => !canSee(caller, where, true)))
        return yield* failure("unauthorized");
      if (intent.request.key === req.key && intent.request.digest !== req.digest)
        return yield* failure("invalid_input");
      const recovery = yield* recover(row, intent, intent.request.key === req.key);
      const replacement = yield* repo
        .getRecordByRequestKey(req.key)
        .pipe(Effect.mapError(mapError));
      if (Option.isNone(replacement))
        return yield* failure(recovery === "stale" ? "concurrent_modification" : "storage_error");
      row = replacement.value;
    }
    if (!canSee(caller, row, true)) return yield* failure("unauthorized");
    return yield* withOverlays(row.projectId === null ? [] : [row.projectId], (overlays) =>
      Effect.gen(function* () {
        const latest = yield* repo.getRecordByRequestKey(req.key).pipe(Effect.mapError(mapError));
        if (Option.isNone(latest)) return yield* failure("concurrent_modification");
        const current = latest.value;
        if (!canSee(caller, current, true)) return yield* failure("unauthorized");
        if (current.pendingJson !== null || current.projectId !== row.projectId)
          return yield* failure("concurrent_modification");
        const payload = storedPayload(current);
        if (isSimError(payload)) return yield* payload;
        const receipt = payload.receipts[req.key];
        if (receipt === undefined) return yield* failure("storage_error");
        if (receipt.destinations.some((where) => !canSee(caller, where, true)))
          return yield* failure("unauthorized");
        if (receipt.digest !== req.digest) return yield* failure("invalid_input");
        const state = yield* loadState(current, current.projectId, current.lessonId, overlays);
        return yield* present(caller, state);
      }),
    );
  });

  const checkPendingPatches = Effect.fn("SimMemoryService.checkPendingPatches")(function* (
    patches: ReadonlyArray<Patch>,
  ) {
    if (patches.length === 0) return;
    const keys = new Map(patches.map((patch) => [patch.projectId, patchKeys(patch)]));
    const pending = yield* repo.listRecords({ onlyPending: true }).pipe(Effect.mapError(mapError));
    for (const row of pending) {
      const intent = recoverableIntent(row);
      if (isSimError(intent)) {
        if (row.projectId !== null && keys.has(row.projectId)) return yield* intent;
        continue;
      }
      for (const patch of intent.patches) {
        const planned = keys.get(patch.projectId);
        if (planned && !planned.isDisjointFrom(patchKeys(patch))) {
          return yield* failure("concurrent_modification");
        }
      }
    }
  });

  const requestClaimed = failure("concurrent_modification");
  const checkRequestClaim = Effect.fn("SimMemoryService.checkRequestClaim")(function* (
    req: Request,
  ) {
    const owner = yield* repo.getRecordByRequestKey(req.key).pipe(Effect.mapError(mapError));
    if (Option.isSome(owner)) return yield* requestClaimed;
  });
  const withRequestClaim = Effect.fn("SimMemoryService.withRequestClaim")(
    <A>(req: Request, write: Effect.Effect<A, SimMemoryError>) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // BEGIN IMMEDIATE serializes the ownership check with the first durable receipt or intent.
            yield* checkRequestClaim(req);
            return yield* write;
          }),
        )
        .pipe(Effect.mapError(mapError)),
  );

  const runRequest = Effect.fn("SimMemoryService.runRequest")(
    (
      caller: SimMemoryCaller,
      req: Request,
      operation: Effect.Effect<SimMemoryRecord, SimMemoryError>,
    ) =>
      serialized(
        operation.pipe(
          Effect.catchIf(
            (error) => error === requestClaimed || error === lostFinalization,
            (error) =>
              replay(caller, req, error === lostFinalization).pipe(
                Effect.filterOrFail(
                  (record) => record !== undefined,
                  () => (error === lostFinalization ? lostFinalization : failure("storage_error")),
                ),
              ),
          ),
        ),
      ),
  );

  const stageAndWrite = Effect.fn("SimMemoryService.stageAndWrite")(function* (
    caller: SimMemoryCaller,
    row: Repository.SimMemoryRecordRow | undefined,
    current: LessonState | undefined,
    intent: Intent,
    overlays: OverlayMap,
  ) {
    const gate = yield* SimMemoryWriteGate;
    yield* gate("beforeStage");
    const pendingJson = yield* encodeIntent(intent).pipe(Effect.mapError(mapError));
    const staged = yield* withRequestClaim(
      intent.request,
      Effect.gen(function* () {
        yield* checkPendingPatches(intent.patches);
        if (row === undefined) {
          const initial = current ?? intent.next;
          const result = yield* repo
            .insertRecord({
              ...rowFor(
                initial,
                initial.projectId,
                emptyPayload,
                current === undefined ? intent.request : undefined,
              ),
              pendingJson,
            })
            .pipe(Effect.mapError(mapError));
          if (result.status !== "inserted") return yield* failure("concurrent_modification");
          return result.record;
        }
        const result = yield* repo
          .updateRecordCas({
            recordId: row.recordId,
            expectedRevision: current?.revision ?? row.revision,
            nextRevision: current?.revision ?? row.revision,
            expectedPendingJson: null,
            pendingJson,
            updatedAt: current?.updatedAt ?? row.updatedAt,
          })
          .pipe(Effect.mapError(mapError));
        if (result.status !== "updated") return yield* failure("revision_conflict");
        return result.record;
      }),
    );
    yield* gate("afterStage");
    yield* applyPatches(intent, overlays);
    yield* finalize(staged, intent, overlays);
    yield* gate("afterFinalize");
    return yield* present(caller, intent.next);
  });

  const projectDest = (input: {
    readonly scope: SimMemoryScope;
    readonly projectId?: ProjectId | undefined;
  }): Destination | SimMemoryError =>
    input.scope === "project" && input.projectId === undefined
      ? failure("invalid_input")
      : {
          scope: input.scope,
          projectId: input.scope === "project" ? (input.projectId ?? null) : null,
        };

  const canOperate = (caller: SimMemoryCaller) => caller.canRead && caller.canOperate;
  const overlayIds = (...destinations: ReadonlyArray<Destination>): ReadonlyArray<ProjectId> =>
    destinations.flatMap(({ scope, projectId }) =>
      scope === "project" && projectId !== null ? [projectId] : [],
    );

  const prepare = Effect.fn("SimMemoryService.prepare")(function* (
    caller: SimMemoryCaller,
    id: string,
    req: Request,
  ) {
    const existing = yield* repo.getRecordById(id).pipe(Effect.mapError(mapError));
    if (Option.isSome(existing) && !canSee(caller, existing.value, true))
      return yield* failure("unauthorized");
    const replayed = yield* replay(caller, req);
    if (replayed !== undefined) return { replayed } as const;
    const row = yield* availableRow(caller, id);
    const locator = row === undefined ? yield* locateLegacy(caller, id) : row;
    return { row, locator } as const;
  });

  const materializeLegacy = Effect.fn("SimMemoryService.materializeLegacy")(function* (
    state: LessonState,
  ) {
    const inserted = yield* repo
      .insertRecord(rowFor(state, state.projectId, emptyPayload))
      .pipe(Effect.mapError(mapError));
    if (
      inserted.status === "already_exists" &&
      (inserted.existing.recordId !== state.id ||
        inserted.existing.originProjectId !== state.projectId ||
        inserted.existing.lessonId !== state.lessonId)
    ) {
      return yield* failure("concurrent_modification");
    }
    return inserted.status === "inserted" ? inserted.record : inserted.existing;
  });

  const list = Effect.fn("SimMemoryService.list")(function* (
    caller: SimMemoryCaller,
    input: SimMemoryListInput,
  ) {
    if (!caller.canRead) return yield* failure("unauthorized");
    return yield* serialized(
      Effect.gen(function* () {
        const ids = yield* projectIdsFor(caller, input.projectIds);
        const filter = { projectIds: ids, includeGlobal: true };
        const pending = yield* repo
          .listRecords({ ...filter, onlyPending: true })
          .pipe(Effect.mapError(mapError));
        for (const row of pending) {
          const intent = recoverableIntent(row);
          if (
            isSimError(intent) ||
            intent.request.destinations.some((where) => !canSee(caller, where))
          )
            continue;
          yield* recover(row, intent).pipe(Effect.ignore);
        }
        const rows = yield* repo.listRecords({ scope: "global" }).pipe(Effect.mapError(mapError));
        const records = new Map<string, SimMemoryRecord>();
        const append = Effect.fn("SimMemoryService.appendListRecord")(function* (
          state: Effect.Effect<LessonState, SimMemoryError>,
        ) {
          const loaded = yield* Effect.result(state);
          if (Result.isSuccess(loaded))
            records.set(loaded.success.id, yield* present(caller, loaded.success));
          else if (loaded.failure.reason === "storage_error") return yield* loaded.failure;
        });
        for (const row of rows) {
          if (row.pendingJson === null) {
            yield* append(loadState(row, null, row.lessonId, new Map()));
          }
        }
        for (const id of ids) {
          yield* withOverlays([id], (overlays) =>
            Effect.gen(function* () {
              const overlay = overlays.get(id);
              if (overlay === undefined) return yield* failure("storage_error");
              const owned = yield* repo
                .listRecords({ projectIds: [id] })
                .pipe(Effect.mapError(mapError));
              for (const row of owned) {
                if (row.pendingJson === null)
                  yield* append(loadState(row, id, row.lessonId, overlays));
              }
              const knownLessonIds = new Set(owned.map(({ lessonId }) => lessonId));
              for (const lesson of overlay.snapshot.merged) {
                const lessonId = lesson.entry.id;
                if (knownLessonIds.has(lessonId) || lesson.rawMetadata?.simId !== undefined)
                  continue;
                yield* append(
                  Effect.gen(function* () {
                    const seed = yield* loadState(undefined, id, lessonId, overlays);
                    const owner = yield* materializeLegacy(seed);
                    if (
                      owner.pendingJson !== null ||
                      owner.scope !== "project" ||
                      owner.projectId !== id ||
                      !canSee(caller, owner)
                    )
                      return yield* failure("not_found");
                    return yield* loadState(owner, id, lessonId, overlays);
                  }),
                );
              }
            }),
          ).pipe(
            Effect.catchIf(
              (error) => error.reason === "project_not_found",
              () => Effect.void,
            ),
          );
        }
        return { records: [...records.values()] };
      }),
    );
  });

  const create = Effect.fn("SimMemoryService.create")(function* (
    caller: SimMemoryCaller,
    input: SimMemoryCreateInput,
  ) {
    if (!canOperate(caller)) return yield* failure("unauthorized");
    const destination = projectDest(input);
    if (isSimError(destination)) return yield* destination;
    if (!canSee(caller, destination, true)) return yield* failure("unauthorized");
    const initialPolicy = policyForCreate(input.fields);
    if (Result.isFailure(initialPolicy)) return yield* initialPolicy.failure;
    const req = request("create", input, [destination]);
    return yield* runRequest(
      caller,
      req,
      Effect.gen(function* () {
        const replayed = yield* replay(caller, req);
        if (replayed !== undefined) return replayed;
        const updatedAt = yield* now;
        const next: LessonState = {
          ...destination,
          id: recordKey(req.key),
          lessonId: lessonKey(req.key),
          body: bodyWithFields(
            { ...input.fields, injectionPolicy: initialPolicy.success },
            undefined,
            updatedAt,
          ),
          status: "active",
          revision: 1,
          supersedesId: null,
          updatedAt,
        };
        if (next.scope === "global") {
          const inserted = yield* withRequestClaim(
            req,
            repo
              .insertRecord(rowFor(next, null, emptyPayload, req))
              .pipe(Effect.mapError(mapError)),
          );
          if (inserted.status !== "inserted") return yield* failure("concurrent_modification");
          return yield* present(caller, next);
        }
        const ids = overlayIds(destination);
        return yield* withOverlays(ids, (overlays) =>
          Effect.gen(function* () {
            yield* checkRequestClaim(req);
            const patches = patchesFor(undefined, { next, supersede: false }, overlays);
            if (Result.isFailure(patches)) return yield* patches.failure;
            return yield* stageAndWrite(
              caller,
              undefined,
              undefined,
              { request: req, next, patches: patches.success, supersede: false },
              overlays,
            );
          }),
        );
      }),
    );
  });

  const validatePromotionEvidence = Effect.fn("SimMemoryService.validatePromotionEvidence")(
    function* (current: LessonState, promoteWith: SimMemoryPromoteWith, updatedAt: string) {
      const currentPolicy = current.body.fields.injectionPolicy;
      if (
        current.status === "retired" ||
        currentPolicy?.status === "graduated" ||
        currentPolicy?.status === "archived" ||
        (currentPolicy?.status === "active" && currentPolicy.verifiedRevision === current.revision)
      ) {
        return yield* failure("invalid_input");
      }
      const baselineKey = digest(["request", promoteWith.baselineRequestId]);
      const probeKey = digest(["request", promoteWith.probeRequestId]);
      if (baselineKey === probeKey) return yield* failure("invalid_input");
      const baselineEvidenceKey = `manual:${baselineKey}`;
      const probeEvidenceKey = `manual:${probeKey}`;
      const outcomes = yield* repo
        .listOutcomes({ recordId: current.id, revision: current.revision })
        .pipe(Effect.mapError(mapError));
      const baselineMatches = outcomes.filter((row) => row.evidenceKey === baselineEvidenceKey);
      const probeMatches = outcomes.filter((row) => row.evidenceKey === probeEvidenceKey);
      if (baselineMatches.length !== 1 || probeMatches.length !== 1) {
        return yield* failure("invalid_input");
      }
      const baseline = baselineMatches[0]!;
      const probe = probeMatches[0]!;
      if (
        baseline.recordId !== current.id ||
        baseline.revision !== current.revision ||
        probe.recordId !== current.id ||
        probe.revision !== current.revision ||
        baseline.source !== "manual" ||
        probe.source !== "manual" ||
        baseline.threadId !== null ||
        baseline.runId !== null ||
        probe.threadId !== null ||
        probe.runId !== null ||
        baseline.result !== "fail" ||
        probe.result !== "pass"
      ) {
        return yield* failure("invalid_input");
      }
      const baselineAt = Date.parse(baseline.observedAt);
      const probeAt = Date.parse(probe.observedAt);
      if (!Number.isFinite(baselineAt) || !Number.isFinite(probeAt) || probeAt <= baselineAt) {
        return yield* failure("invalid_input");
      }
      if (!hasValidPromotionMeasurements(baseline.summary, probe.summary)) {
        return yield* failure("invalid_input");
      }
      if (
        baseline.model !== probe.model ||
        baseline.providerInstanceId === undefined ||
        probe.providerInstanceId === undefined ||
        baseline.providerInstanceId !== probe.providerInstanceId
      ) {
        return yield* failure("invalid_input");
      }
      if (
        currentPolicy?.providers !== undefined &&
        currentPolicy.providers.length > 0 &&
        !currentPolicy.providers.includes(baseline.providerInstanceId)
      ) {
        return yield* failure("invalid_input");
      }
      return {
        status: "active",
        ...(currentPolicy?.providers !== undefined && currentPolicy.providers.length > 0
          ? { providers: currentPolicy.providers }
          : {}),
        evidence: [
          opaqueEvidenceRef("baseline", baselineKey),
          opaqueEvidenceRef("probe", probeKey),
        ],
        lastVerified: updatedAt.slice(0, 10),
        verifiedRevision: current.revision + 1,
      } satisfies SimInjectionPolicy;
    },
  );

  type Mutation =
    | { readonly kind: "revise"; readonly input: SimMemoryReviseInput }
    | { readonly kind: "setScope"; readonly input: SimMemorySetScopeInput }
    | { readonly kind: "setStatus"; readonly input: SimMemorySetStatusInput };

  const mutate = Effect.fn("SimMemoryService.mutate")(function* (
    caller: SimMemoryCaller,
    mutation: Mutation,
  ) {
    if (!canOperate(caller)) return yield* failure("unauthorized");
    const { input } = mutation;
    const destination = mutation.kind === "setScope" ? projectDest(mutation.input) : undefined;
    if (isSimError(destination)) return yield* destination;
    if (destination !== undefined && !canSee(caller, destination, true))
      return yield* failure("unauthorized");
    const req = request(mutation.kind, input, []);
    return yield* runRequest(
      caller,
      req,
      Effect.gen(function* () {
        const prepared = yield* prepare(caller, input.id, req);
        if ("replayed" in prepared) return prepared.replayed;
        const { row, locator } = prepared;
        const from: Destination =
          row === undefined ? { scope: "project", projectId: locator.projectId } : membership(row);
        const to = destination ?? from;
        const ids = overlayIds(from, to);
        return yield* withOverlays(ids, (overlays) =>
          Effect.gen(function* () {
            yield* checkRequestClaim(req);
            const current = yield* loadState(row, from.projectId, locator.lessonId, overlays);
            if (
              current.id !== input.id ||
              current.revision !== input.expectedRevision ||
              current.status === "superseded"
            ) {
              return yield* failure("revision_conflict");
            }
            const isPromotion =
              mutation.kind === "revise" && mutation.input.promoteWith !== undefined;
            if (
              current.body.injectionPolicyInvalid === true &&
              (mutation.kind !== "revise" ||
                isPromotion ||
                mutation.input.fields.injectionPolicy === undefined)
            ) {
              return yield* failure("invalid_input");
            }
            const updatedAt = yield* now;
            const supersede = mutation.kind === "revise" && mutation.input.mode === "supersede";
            let nextBody = current.body;
            if (mutation.kind === "revise") {
              if (mutation.input.promoteWith !== undefined) {
                if (mutation.input.mode !== "update_in_place") {
                  return yield* failure("invalid_input");
                }
                const unchanged = assertFieldsUnchangedForPromotion(
                  mutation.input.fields,
                  current.body.fields,
                );
                if (Result.isFailure(unchanged)) return yield* unchanged.failure;
                const promotedPolicy = yield* validatePromotionEvidence(
                  current,
                  mutation.input.promoteWith,
                  updatedAt,
                );
                nextBody = {
                  ...current.body,
                  fields: {
                    ...current.body.fields,
                    injectionPolicy: promotedPolicy,
                  },
                };
              } else {
                const revisedPolicy = policyForOrdinaryRevise(
                  current.body.fields.injectionPolicy,
                  mutation.input.fields.injectionPolicy,
                );
                if (Result.isFailure(revisedPolicy)) return yield* revisedPolicy.failure;
                nextBody = bodyWithFields(
                  { ...mutation.input.fields, injectionPolicy: revisedPolicy.success },
                  supersede ? undefined : current.body,
                  updatedAt,
                );
              }
            }
            const next: LessonState = {
              ...current,
              ...to,
              updatedAt,
              ...(supersede
                ? {
                    id: recordKey(req.key),
                    lessonId: lessonKey(req.key),
                    supersedesId: current.id,
                    revision: 1,
                  }
                : { revision: current.revision + 1 }),
              ...(mutation.kind === "revise"
                ? {
                    body: nextBody,
                    status:
                      current.status === "retired" && !supersede
                        ? ("retired" as const)
                        : ("revised" as const),
                  }
                : {}),
              ...(mutation.kind === "setStatus" ? { status: mutation.input.status } : {}),
            };
            const patches = patchesFor(current, { next, supersede }, overlays);
            if (Result.isFailure(patches)) return yield* patches.failure;
            return yield* stageAndWrite(
              caller,
              row,
              current,
              {
                request: { ...req, destinations: [from, to] },
                next,
                patches: patches.success,
                supersede,
              },
              overlays,
            );
          }),
        );
      }),
    );
  });

  const recordObservation = Effect.fn("SimMemoryService.recordObservation")(function* (
    caller: SimMemoryCaller,
    input: SimMemoryRecordObservationInput,
  ) {
    if (!canOperate(caller)) return yield* failure("unauthorized");
    const req = request("recordObservation", input, []);
    return yield* runRequest(
      caller,
      req,
      Effect.gen(function* () {
        const prepared = yield* prepare(caller, input.id, req);
        if ("replayed" in prepared) return prepared.replayed;
        const { locator, row } = prepared;
        const where =
          row === undefined
            ? { scope: "project" as const, projectId: locator.projectId }
            : membership(row);
        const ids = overlayIds(where);
        return yield* withOverlays(ids, (overlays) =>
          Effect.gen(function* () {
            yield* checkRequestClaim(req);
            const state = yield* loadState(row, where.projectId, locator.lessonId, overlays);
            const at = yield* now;
            const gate = yield* SimMemoryWriteGate;
            yield* gate("beforeStage");
            yield* withRequestClaim(
              req,
              Effect.gen(function* () {
                const actual = row ?? (yield* materializeLegacy(state));
                if (!canSee(caller, actual, true)) return yield* failure("unauthorized");
                if (
                  actual.projectId !== state.projectId ||
                  actual.pendingJson !== null ||
                  (row === undefined && actual.contentHash !== bodyHash(state.body))
                )
                  return yield* failure("concurrent_modification");
                const pending = yield* encodePendingObservation({ observation: req.key }).pipe(
                  Effect.mapError(mapError),
                );
                const cas = {
                  recordId: actual.recordId,
                  expectedRevision: state.revision,
                  nextRevision: state.revision,
                  updatedAt: state.updatedAt,
                };
                const staged = yield* repo
                  .updateRecordCas({ ...cas, expectedPendingJson: null, pendingJson: pending })
                  .pipe(Effect.mapError(mapError));
                if (staged.status !== "updated") return yield* failure("revision_conflict");
                yield* repo
                  .recordOutcome({
                    recordId: state.id,
                    revision: state.revision,
                    model: input.model,
                    providerInstanceId: input.providerInstanceId,
                    evidenceKey: `manual:${req.key}`,
                    source: "manual",
                    result: input.result,
                    summary: input.summary,
                    observedAt: at,
                  })
                  .pipe(Effect.mapError(mapError));
                const payload = storedPayload(staged.record);
                if (isSimError(payload)) return yield* payload;
                const updated = rowFor(state, staged.record.originProjectId, payload, {
                  ...req,
                  destinations: [where],
                });
                const done = yield* repo
                  .updateRecordCas({
                    ...cas,
                    expectedPendingJson: pending,
                    pendingJson: null,
                    finalizeReceiptOnly: true,
                    payloadJson: updated.payloadJson,
                    lastRequestId: req.key,
                  })
                  .pipe(Effect.mapError(mapError));
                if (done.status !== "updated") return yield* failure("revision_conflict");
              }),
            );
            return yield* present(caller, state);
          }),
        );
      }),
    );
  });

  const persistInjections = Effect.fn("SimMemoryService.persistInjections")(function* (
    run: SimRunRef,
    records: ReadonlyArray<Repository.SimMemoryInjectedRef>,
  ) {
    if (records.length === 0) return;
    yield* repo
      .recordInjections({ ...run, injectedAt: yield* now, records })
      .pipe(Effect.mapError(mapError));
  });

  const recordInjection = Effect.fn("SimMemoryService.recordInjection")(function* (
    run: SimRunRef,
    ids: ReadonlyArray<string>,
  ) {
    const accepted = yield* SimMemoryAcceptedSelection;
    if (
      accepted === undefined ||
      accepted.run.threadId !== run.threadId ||
      accepted.run.runId !== run.runId ||
      accepted.run.model !== run.model ||
      accepted.run.providerInstanceId !== run.providerInstanceId
    )
      return;
    const acceptedRevisions = new Map<string, Set<number>>();
    for (const ref of accepted.records) {
      const revisions = acceptedRevisions.get(ref.recordId) ?? new Set<number>();
      revisions.add(ref.revision);
      acceptedRevisions.set(ref.recordId, revisions);
    }
    return yield* serialized(
      Effect.gen(function* () {
        const refs: Repository.SimMemoryInjectedRef[] = [];
        for (const id of new Set(ids)) {
          const revisions = acceptedRevisions.get(id);
          if (revisions?.size !== 1) continue;
          const revision = revisions.values().next().value;
          if (revision === undefined || !Number.isSafeInteger(revision) || revision < 1) continue;
          const row = yield* repo.getRecordById(id).pipe(Effect.mapError(mapError));
          if (Option.isSome(row) && row.value.revision >= revision)
            refs.push({ recordId: id, revision });
        }
        yield* persistInjections(run, refs);
      }),
    );
  });

  const recordRunOutcome = Effect.fn("SimMemoryService.recordRunOutcome")(function* (
    run: SimRunRef,
    evidence: SimRunEvidence,
  ) {
    if (evidence.key.trim() === "") return yield* failure("invalid_input");
    yield* serialized(
      repo
        .recordRunOutcomes({
          ...run,
          evidenceKey: `run:${digest([run.threadId, run.runId, evidence.key])}`,
          source: evidence.source,
          result: evidence.result,
          summary: evidence.summary,
          observedAt: evidence.at,
        })
        .pipe(Effect.mapError(mapError), Effect.asVoid),
    );
  });

  const pending = yield* repo.listRecords({ onlyPending: true }).pipe(Effect.mapError(mapError));
  for (const row of pending) {
    const intent = recoverableIntent(row);
    if (!isSimError(intent)) {
      yield* recover(row, intent).pipe(
        Effect.catch((error) =>
          Effect.logWarning("SIM memory intent could not be reconciled", { reason: error.reason }),
        ),
      );
    }
  }

  const readRegisteredProjectLessons = Effect.fn("SimMemoryService.readRegisteredProjectLessons")(
    function* (caller: SimMemoryCaller, projectId: ProjectId, selectedRoot: string) {
      if (!caller.canRead || !hasProject(caller, projectId)) return yield* failure("unauthorized");
      return yield* withOverlays(
        [projectId],
        (overlays) => Effect.succeed(overlays.get(projectId)!.snapshot.lessons),
        selectedRoot,
      );
    },
  );

  return SimMemoryService.of({
    readRegisteredProjectLessons,
    list,
    create,
    revise: Effect.fn("SimMemoryService.revise")(
      (caller: SimMemoryCaller, input: SimMemoryReviseInput) =>
        mutate(caller, { kind: "revise", input }),
    ),
    setScope: Effect.fn("SimMemoryService.setScope")(
      (caller: SimMemoryCaller, input: SimMemorySetScopeInput) =>
        mutate(caller, { kind: "setScope", input }),
    ),
    setStatus: Effect.fn("SimMemoryService.setStatus")(
      (caller: SimMemoryCaller, input: SimMemorySetStatusInput) =>
        mutate(caller, { kind: "setStatus", input }),
    ),
    recordObservation,
    recordInjection,
    recordRunOutcome,
  });
});

export const layer: Layer.Layer<
  SimMemoryService,
  SimMemoryError,
  | Repository.SimMemoryRepository
  | SqlClient.SqlClient
  | ProjectStore.ProjectStoreV2
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
> = Layer.effect(SimMemoryService, make);
