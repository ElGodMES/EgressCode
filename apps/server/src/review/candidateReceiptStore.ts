import { OrchestratorMcpFailure, ThreadId, TrimmedNonEmptyString } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  assertConfinedTeamFile,
  persistTeamCandidateAttempt,
  readTeamCandidateIndex,
  sha256Hex,
  type TeamScratchpadScope,
} from "../teamScratchpadStore.ts";

const CandidateDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const CommitOid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}([0-9a-f]{24})?$/u));
const CheckStatus = Schema.Literals(["passed", "failed", "skipped", "cancelled"]);
const CandidateManifest = Schema.Struct({
  version: Schema.Literal(1),
  teamThreadId: ThreadId,
  checklistItemId: TrimmedNonEmptyString,
  callerThreadId: ThreadId,
  reviewerTaskId: Schema.optionalKey(Schema.String),
  targetReceiptId: Schema.optionalKey(CandidateDigest),
  expectedSelectedReceiptId: Schema.NullOr(CandidateDigest),
  attemptId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  root: Schema.String,
  sourceDirectoryId: Schema.String,
  baseCommit: CommitOid,
  command: TrimmedNonEmptyString,
  policyHash: CandidateDigest,
  inputId: CandidateDigest,
  commit: CommitOid,
  tree: CommitOid,
  profileDigest: CandidateDigest,
  verifierDigest: CandidateDigest,
  status: Schema.Literals(["passed", "failed", "cancelled"]),
  rootErrorSignature: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
  checks: Schema.Record(Schema.String, Schema.Record(Schema.String, CandidateDigest)),
  checkStatuses: Schema.Record(Schema.String, CheckStatus),
});
type CandidateManifest = typeof CandidateManifest.Type;

export interface CandidateItemBinding {
  readonly checklistItemId: CandidateManifest["checklistItemId"];
  readonly callerThreadId: ThreadId;
  readonly authority: "select-and-replay" | "replay";
  readonly root: string;
  readonly sourceDirectoryId: string;
  readonly baseCommit: string;
  readonly command: string;
  readonly policyHash: string;
}

export type CandidateAttempt = Pick<
  CandidateManifest,
  | "expectedSelectedReceiptId"
  | "targetReceiptId"
  | "inputId"
  | "commit"
  | "tree"
  | "profileDigest"
  | "verifierDigest"
  | "status"
  | "checks"
  | "checkStatuses"
  | "rootErrorSignature"
> & {
  readonly attemptId: string;
  readonly artifacts: ReadonlyMap<string, Uint8Array>;
};

export const candidateSha256 = sha256Hex;

export const candidatePolicyHash = (fields: {
  readonly teamThreadId: ThreadId;
  readonly checklistItemId: string;
  readonly configuredRoot: string;
  readonly root: string;
  readonly sourceDirectoryId: string;
  readonly baseCommit: string;
  readonly command: string;
  readonly text: string;
  readonly acceptanceCriteria?: string | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
}) =>
  candidateSha256(
    [
      "ec-candidate-checklist-policy/v4",
      fields.teamThreadId,
      fields.checklistItemId,
      fields.configuredRoot,
      fields.root,
      fields.sourceDirectoryId,
      fields.baseCommit,
      fields.command,
      fields.text,
      fields.acceptanceCriteria ?? "",
      ...(fields.files ?? []),
    ]
      .map((field) => `${Buffer.byteLength(field, "utf8")}:${field}`)
      .join(""),
  );

export const candidateStoreFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

function canonicalManifestJson(value: CandidateManifest): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    typeof field === "object" && field !== null && !Array.isArray(field)
      ? Object.fromEntries(
          Object.entries(field).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : field,
  );
}

const readManifest = Schema.decodeUnknownOption(Schema.fromJsonString(CandidateManifest));
const decodeManifest = Schema.decodeUnknownOption(CandidateManifest);
const validDigest = Schema.is(CandidateDigest);
const objectPath = Effect.fn("CandidateReceiptStore.objectPath")(function* (
  scope: TeamScratchpadScope,
  digest: string,
) {
  if (!validDigest(digest)) return yield* candidateStoreFailure("Invalid candidate object digest.");
  const path = yield* Path.Path;
  const file = path.join(scope.dir, `candidate-object-${digest}`);
  yield* assertConfinedTeamFile(scope.dir, file);
  return file;
});

const readObject = Effect.fn("CandidateReceiptStore.readObject")(function* (
  scope: TeamScratchpadScope,
  digest: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* objectPath(scope, digest);
  const info = yield* fs
    .lstat(file)
    .pipe(Effect.mapError(() => candidateStoreFailure("Candidate object is missing.")));
  if (info.type !== "File") return yield* candidateStoreFailure("Candidate object is not a file.");
  const bytes = yield* fs
    .readFile(file)
    .pipe(Effect.mapError(() => candidateStoreFailure("Candidate object could not be read.")));
  if (candidateSha256(bytes) !== digest) {
    return yield* candidateStoreFailure("Candidate object digest mismatch.");
  }
  return bytes;
});

const createObject = Effect.fn("CandidateReceiptStore.createObject")(function* (
  scope: TeamScratchpadScope,
  digest: string,
  bytes: Uint8Array,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* objectPath(scope, digest);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempFileScoped({ directory: scope.dir, prefix: ".candidate-" });
      yield* fs.writeFile(temp, bytes);
      yield* fs.link(temp, file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
    }),
  ).pipe(Effect.mapError(() => candidateStoreFailure("Candidate object could not be sealed.")));
  yield* readObject(scope, digest);
});

const artifactDigests = (manifest: CandidateManifest) =>
  new Set(Object.values(manifest.checks).flatMap((check) => Object.values(check)));

function candidateChecksPassed(manifest: CandidateManifest): boolean {
  return (
    manifest.status === "passed" &&
    manifest.checkStatuses.verify_cmd === "passed" &&
    Object.values(manifest.checkStatuses).every(
      (status) => status === "passed" || status === "skipped",
    )
  );
}

export function candidateReplayChecksPassed(
  target: CandidateManifest,
  replay: CandidateManifest,
): boolean {
  const plan = Object.entries(target.checkStatuses);
  return (
    candidateChecksPassed(target) &&
    candidateChecksPassed(replay) &&
    plan.length === Object.keys(replay.checkStatuses).length &&
    plan.every(
      ([stage, status]) =>
        Object.hasOwn(replay.checkStatuses, stage) &&
        (status === "skipped" || replay.checkStatuses[stage] === "passed"),
    )
  );
}

export function sameCandidateInput(a: CandidateManifest, b: CandidateManifest): boolean {
  return (
    a.inputId === b.inputId &&
    a.commit === b.commit &&
    a.tree === b.tree &&
    a.profileDigest === b.profileDigest &&
    a.verifierDigest === b.verifierDigest &&
    a.policyHash === b.policyHash &&
    a.checklistItemId === b.checklistItemId &&
    a.baseCommit === b.baseCommit &&
    a.root === b.root &&
    a.sourceDirectoryId === b.sourceDirectoryId &&
    a.command === b.command
  );
}

export const prepareCandidateAttempt = Effect.fn("CandidateReceiptStore.prepareCandidateAttempt")(
  function* (
    scope: TeamScratchpadScope,
    binding: CandidateItemBinding,
    attempt: CandidateAttempt,
    reviewerTaskId: string | undefined,
  ) {
    const { artifacts, ...fields } = attempt;
    const decoded = decodeManifest({
      ...fields,
      version: 1,
      teamThreadId: scope.teamThreadId,
      checklistItemId: binding.checklistItemId,
      callerThreadId: binding.callerThreadId,
      root: binding.root,
      sourceDirectoryId: binding.sourceDirectoryId,
      baseCommit: binding.baseCommit,
      command: binding.command,
      policyHash: binding.policyHash,
      ...(reviewerTaskId === undefined ? {} : { reviewerTaskId }),
    });
    if (Option.isNone(decoded)) return yield* candidateStoreFailure("Invalid candidate manifest.");
    const manifest = decoded.value;
    const digests = artifactDigests(manifest);
    if (
      Object.keys(manifest.checks).length !== Object.keys(manifest.checkStatuses).length ||
      Object.keys(manifest.checkStatuses).some(
        (check) =>
          !Object.hasOwn(manifest.checks, check) ||
          Object.keys(manifest.checks[check]!).length === 0,
      ) ||
      (manifest.status === "passed" && !candidateChecksPassed(manifest)) ||
      (manifest.status === "passed" && digests.size === 0) ||
      artifacts.size !== digests.size
    )
      return yield* candidateStoreFailure("Candidate check evidence is incomplete.");

    const objects = new Map<string, Uint8Array>();
    for (const digest of digests) {
      const supplied = artifacts.get(digest);
      if (supplied === undefined)
        return yield* candidateStoreFailure("Candidate artifact is missing.");
      const bytes = new Uint8Array(supplied);
      if (candidateSha256(bytes) !== digest) {
        return yield* candidateStoreFailure("Candidate artifact digest mismatch.");
      }
      objects.set(digest, bytes);
    }
    const manifestBytes = new TextEncoder().encode(canonicalManifestJson(manifest));
    const id = candidateSha256(manifestBytes);
    objects.set(id, manifestBytes);
    return { record: candidateRecord(manifest, id), objects };
  },
);

function candidateRecord(manifest: CandidateManifest, id: string) {
  const { checklistItemId, inputId, baseCommit, commit, tree, profileDigest, checks } = manifest;
  return {
    manifest,
    teamThreadId: manifest.teamThreadId,
    policyHash: manifest.policyHash,
    receipt: { id, checklistItemId, inputId, baseCommit, commit, tree, profileDigest, checks },
  };
}

export const sealCandidateObjects = Effect.fn("CandidateReceiptStore.sealCandidateObjects")(
  function* (scope: TeamScratchpadScope, objects: ReadonlyMap<string, Uint8Array>) {
    for (const [digest, bytes] of objects) yield* createObject(scope, digest, bytes);
  },
);

export const readIndexedCandidateReceipt = Effect.fn(
  "CandidateReceiptStore.readIndexedCandidateReceipt",
)(function* (scope: TeamScratchpadScope, itemId: string, receiptId: string) {
  const json = new TextDecoder().decode(yield* readObject(scope, receiptId));
  const decoded = readManifest(json);
  if (
    Option.isNone(decoded) ||
    decoded.value.teamThreadId !== scope.teamThreadId ||
    decoded.value.checklistItemId !== itemId ||
    canonicalManifestJson(decoded.value) !== json
  )
    return yield* candidateStoreFailure("Invalid or foreign candidate receipt.");
  const manifest = decoded.value;
  for (const digest of artifactDigests(manifest)) yield* readObject(scope, digest);
  return candidateRecord(manifest, receiptId);
});

export const appendCandidateAttempt = Effect.fn("CandidateReceiptStore.appendCandidateAttempt")(
  function* (
    scope: TeamScratchpadScope,
    itemBinding: CandidateItemBinding,
    attempt: CandidateAttempt,
  ) {
    return yield* persistTeamCandidateAttempt(scope, itemBinding, attempt);
  },
);

export const readCandidateReceipt = Effect.fn("CandidateReceiptStore.readCandidateReceipt")(
  function* (scope: TeamScratchpadScope, itemId: string, receiptId: string) {
    const index = yield* readTeamCandidateIndex(scope, itemId);
    if (!index?.attempts.some((entry) => entry.receiptId === receiptId)) return undefined;
    return yield* readIndexedCandidateReceipt(scope, itemId, receiptId);
  },
);

export const readCandidateAttempts = Effect.fn("CandidateReceiptStore.readCandidateAttempts")(
  function* (scope: TeamScratchpadScope, itemId: string) {
    const index = yield* readTeamCandidateIndex(scope, itemId);
    const attempts = yield* Effect.forEach(index?.attempts ?? [], ({ receiptId }) =>
      readIndexedCandidateReceipt(scope, itemId, receiptId),
    );
    return {
      selectedReceiptId: index?.selectedReceiptId ?? null,
      priorEvidence: index?.priorEvidence ?? [],
      reviewOutcomes: index?.reviewOutcomes ?? [],
      attempts,
    };
  },
);

export const readCandidateArtifact = Effect.fn("CandidateReceiptStore.readCandidateArtifact")(
  function* (scope: TeamScratchpadScope, itemId: string, receiptId: string, digest: string) {
    const record = yield* readCandidateReceipt(scope, itemId, receiptId);
    if (record === undefined || !artifactDigests(record.manifest).has(digest)) {
      return yield* candidateStoreFailure("Artifact is not part of the candidate receipt.");
    }
    return yield* readObject(scope, digest);
  },
);
