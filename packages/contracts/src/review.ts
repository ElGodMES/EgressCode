import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { GitCommandError } from "./git.ts";
import { SimMemoryMode } from "./simMemory.ts";
import { VcsError } from "./vcs.ts";

export const ReviewDiffPreviewInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  baseRef: Schema.optional(TrimmedNonEmptyString),
  commitSha: Schema.optional(TrimmedNonEmptyString),
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  sourceKind: Schema.optionalKey(Schema.Literals(["working-tree", "branch-range"])),
  trackedOnly: Schema.optionalKey(Schema.Boolean),
  metadataOnly: Schema.optionalKey(Schema.Boolean),
  file: Schema.optionalKey(
    Schema.Struct({
      path: Schema.NonEmptyString,
      previousPath: Schema.NullOr(Schema.NonEmptyString),
      sourceKind: Schema.Literals(["working-tree", "branch-range", "commit"]),
    }),
  ),
  // Workspace-relative paths the diff is scoped to; omitted means the whole comparison.
  paths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(200))),
});
export type ReviewDiffPreviewInput = typeof ReviewDiffPreviewInput.Type;

export const ReviewBranchCommitsInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  baseRef: Schema.optional(TrimmedNonEmptyString),
});
export type ReviewBranchCommitsInput = typeof ReviewBranchCommitsInput.Type;

export const ReviewBranchCommitsResult = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      subject: Schema.String,
      committedAt: Schema.String,
    }),
  ),
  truncated: Schema.Boolean,
});
export type ReviewBranchCommitsResult = typeof ReviewBranchCommitsResult.Type;

export const ReviewDiffPreviewSourceKind = Schema.Literals([
  "working-tree",
  "branch-range",
  "commit",
]);
export type ReviewDiffPreviewSourceKind = typeof ReviewDiffPreviewSourceKind.Type;

export const ReviewDiffChangeType = Schema.Literals([
  "change",
  "rename-pure",
  "rename-changed",
  "new",
  "deleted",
]);
export type ReviewDiffChangeType = typeof ReviewDiffChangeType.Type;

export const ReviewDiffFileStat = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  // Older servers omit it.
  changeType: Schema.optionalKey(ReviewDiffChangeType),
  additions: Schema.Number,
  deletions: Schema.Number,
});
export type ReviewDiffFileStat = typeof ReviewDiffFileStat.Type;

export const ReviewDiffPreviewSource = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ReviewDiffPreviewSourceKind,
  title: TrimmedNonEmptyString,
  commitSubject: Schema.optionalKey(TrimmedNonEmptyString),
  baseRef: Schema.NullOr(TrimmedNonEmptyString),
  headRef: Schema.NullOr(TrimmedNonEmptyString),
  diff: Schema.String,
  diffHash: TrimmedNonEmptyString,
  truncated: Schema.Boolean,
  patchesDeferred: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(ReviewDiffFileStat)),
});
export type ReviewDiffPreviewSource = typeof ReviewDiffPreviewSource.Type;

export const ReviewDiffFileContentsInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  sourceKind: ReviewDiffPreviewSourceKind,
  changeType: ReviewDiffChangeType,
  baseRef: Schema.NullOr(TrimmedNonEmptyString),
  headRef: Schema.NullOr(TrimmedNonEmptyString),
  oldPath: Schema.NonEmptyString,
  newPath: Schema.NonEmptyString,
});
export type ReviewDiffFileContentsInput = typeof ReviewDiffFileContentsInput.Type;

export const ReviewDiffFileContentsResult = Schema.Struct({
  oldContents: Schema.String,
  newContents: Schema.String,
});
export type ReviewDiffFileContentsResult = typeof ReviewDiffFileContentsResult.Type;

export const ReviewDiffPreviewResult = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  generatedAt: Schema.DateTimeUtc,
  sources: Schema.Array(ReviewDiffPreviewSource),
  incomplete: Schema.optionalKey(Schema.Boolean),
  // Files outside `paths` the scoped preview left out, so the UI can report the hidden count.
  totalUnscopedFiles: Schema.optionalKey(Schema.Int),
});
export type ReviewDiffPreviewResult = typeof ReviewDiffPreviewResult.Type;

export const ReviewDiffPreviewError = Schema.Union([VcsError, GitCommandError]);
export type ReviewDiffPreviewError = typeof ReviewDiffPreviewError.Type;

export const ReviewDiagnosticSource = Schema.Literals([
  "typecheck",
  "lint",
  "test",
  "cargo",
  "verify_cmd",
]);
export type ReviewDiagnosticSource = typeof ReviewDiagnosticSource.Type;

export const ReviewDiagnosticSeverity = Schema.Literals(["error", "warning", "info"]);
export type ReviewDiagnosticSeverity = typeof ReviewDiagnosticSeverity.Type;

/** A single verification finding in a workspace-relative POSIX file location. */
export const ReviewDiagnosticItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  source: ReviewDiagnosticSource,
  severity: ReviewDiagnosticSeverity,
  file: Schema.String,
  line: Schema.optionalKey(Schema.Int),
  column: Schema.optionalKey(Schema.Int),
  code: Schema.optionalKey(Schema.String),
  message: Schema.String,
});
export type ReviewDiagnosticItem = typeof ReviewDiagnosticItem.Type;

export const ReviewVerifyCheckResult = Schema.Struct({
  source: ReviewDiagnosticSource,
  status: Schema.Literals(["passed", "failed", "skipped", "cancelled"]),
  exitCode: Schema.NullOr(Schema.Int),
  durationMs: Schema.Number,
  errorCount: Schema.Int,
  warningCount: Schema.Int,
  outOfScopeErrorCount: Schema.optionalKey(Schema.Int),
  logTail: Schema.optionalKey(Schema.String),
});
export type ReviewVerifyCheckResult = typeof ReviewVerifyCheckResult.Type;

export const FullGitCommitOid = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40}([0-9a-f]{24})?$/u),
).annotate({ identifier: "GitOid" });
export type FullGitCommitOid = typeof FullGitCommitOid.Type;

export const Sha256Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({
  identifier: "Sha256",
});
export type Sha256Digest = typeof Sha256Digest.Type;

const CandidateSelectorParams = Schema.Struct({
  commit: Schema.optionalKey(Schema.String),
  profileDigest: Schema.optionalKey(Schema.String),
  receiptId: Schema.optionalKey(Schema.String),
});

export const CandidateSelector = Schema.StructWithRest(CandidateSelectorParams, [
  Schema.Record(Schema.String, Schema.Unknown),
])
  .check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).find(
        (key) => !Object.hasOwn(CandidateSelectorParams.fields, key),
      );
      if (unknown !== undefined)
        return { path: [unknown], issue: "Unknown candidate selector field." };
    }),
  )
  .pipe(
    Schema.decodeTo(
      Schema.Union([
        Schema.Struct({
          commit: FullGitCommitOid,
          profileDigest: Sha256Digest,
          receiptId: Schema.optionalKey(Schema.Never),
        }),
        Schema.Struct({
          receiptId: Sha256Digest,
          commit: Schema.optionalKey(Schema.Never),
          profileDigest: Schema.optionalKey(Schema.Never),
        }),
      ]),
    ),
  );
export type CandidateSelector = typeof CandidateSelector.Type;

export const CandidateReceipt = Schema.Struct({
  id: Sha256Digest,
  inputId: Sha256Digest,
  checklistItemId: TrimmedNonEmptyString,
  baseCommit: FullGitCommitOid,
  commit: FullGitCommitOid,
  tree: FullGitCommitOid,
  profileDigest: Sha256Digest,
  checks: Schema.Record(Schema.String, Schema.Record(Schema.String, Sha256Digest)),
});
export type CandidateReceipt = typeof CandidateReceipt.Type;

export const CandidateEvidenceInput = Schema.Struct({
  checklistItemId: TrimmedNonEmptyString,
  receiptId: Sha256Digest,
  artifactDigest: Sha256Digest,
  offset: Schema.optionalKey(NonNegativeInt),
});
export type CandidateEvidenceInput = typeof CandidateEvidenceInput.Type;

export const CANDIDATE_EVIDENCE_PAGE_BYTES = 4_096;

export const CandidateEvidencePage = Schema.Struct({
  bytesBase64: Schema.String.check(
    Schema.isBase64(),
    Schema.isMaxLength(Math.ceil(CANDIDATE_EVIDENCE_PAGE_BYTES / 3) * 4),
  ),
  nextOffset: Schema.NullOr(NonNegativeInt),
  sha256: Sha256Digest,
});
export type CandidateEvidencePage = typeof CandidateEvidencePage.Type;

export const ReviewVerifyDiffCommand = Schema.optionalKey(
  TrimmedNonEmptyString.check(Schema.isMaxLength(6_000)),
);

export const ReviewVerifyDiffInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
  baseRef: Schema.optionalKey(TrimmedNonEmptyString),
  paths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(200))),
  scopedOnly: Schema.optionalKey(Schema.Boolean),
  verifyCmd: ReviewVerifyDiffCommand,
  threadId: Schema.optionalKey(ThreadId),
  checklistItemId: Schema.optionalKey(TrimmedNonEmptyString),
  candidate: Schema.optionalKey(CandidateSelector),
});
export type ReviewVerifyDiffInput = typeof ReviewVerifyDiffInput.Type;

// Live diff findings (owned-scope or forbidden-pattern) kept apart from command outcomes.
export const VerificationScopeFindings = Schema.Struct({
  count: Schema.Int,
  paths: Schema.Array(Schema.String),
  pathsTruncated: Schema.Boolean,
  rules: Schema.Array(Schema.String),
});
export type VerificationScopeFindings = typeof VerificationScopeFindings.Type;

export const CandidateReviewEvidence = Schema.Struct({
  targetReceiptId: Sha256Digest,
  replayReceiptId: Schema.optionalKey(Sha256Digest),
  commit: Schema.optionalKey(TrimmedNonEmptyString),
  tree: Schema.optionalKey(TrimmedNonEmptyString),
  status: Schema.Literals(["pending", "passed", "failed", "stale"]),
});
export type CandidateReviewEvidence = typeof CandidateReviewEvidence.Type;

export const CheckoutEvidence = Schema.Struct({
  runId: TrimmedNonEmptyString,
  root: TrimmedNonEmptyString,
  baseSha: TrimmedNonEmptyString,
  headSha: TrimmedNonEmptyString,
  digest: Sha256Digest,
  recordedAt: Schema.String,
  outcome: Schema.Literals(["passed", "failed"]),
  freshness: Schema.Literals(["current", "stale", "unknown"]),
});
export type CheckoutEvidence = typeof CheckoutEvidence.Type;

export const ReviewVerifyDiffResult = Schema.Struct({
  runId: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
  status: Schema.Literals(["passed", "failed", "cancelled"]),
  startedAt: Schema.String,
  completedAt: Schema.String,
  checks: Schema.Array(ReviewVerifyCheckResult),
  diagnostics: Schema.Array(ReviewDiagnosticItem),
  truncated: Schema.Boolean,
  candidateReceipt: Schema.optionalKey(CandidateReceipt),
  checkoutEvidence: Schema.optionalKey(CheckoutEvidence),
  scopedChecksStatus: Schema.optionalKey(Schema.Literals(["passed", "failed"])),
  scopeFindings: Schema.optionalKey(VerificationScopeFindings),
  partial: Schema.optionalKey(Schema.Boolean),
  simMemoryMode: Schema.optionalKey(SimMemoryMode),
  traceRef: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ReviewVerifyDiffResult = typeof ReviewVerifyDiffResult.Type;

export const ReviewCancelVerifyDiffInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type ReviewCancelVerifyDiffInput = typeof ReviewCancelVerifyDiffInput.Type;

export const ReviewCancelVerifyDiffResult = Schema.Struct({
  runId: TrimmedNonEmptyString,
  cancelled: Schema.Boolean,
});
export type ReviewCancelVerifyDiffResult = typeof ReviewCancelVerifyDiffResult.Type;

export const ScopedVerifyMode = Schema.Literals(["test", "typecheck", "lint", "check_changed"]);
export type ScopedVerifyMode = typeof ScopedVerifyMode.Type;

export const ScopedVerifyInput = Schema.Struct({
  mode: ScopedVerifyMode,
  cwd: TrimmedNonEmptyString,
  files: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(100))),
  testName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  cursor: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(512))),
});
export type ScopedVerifyInput = typeof ScopedVerifyInput.Type;

export const ScopedVerifyCounts = Schema.Struct({
  total: Schema.Int,
  passed: Schema.Int,
  failed: Schema.Int,
  skipped: Schema.Int,
  errors: Schema.Int,
  warnings: Schema.Int,
  targetFileErrors: Schema.optionalKey(Schema.Int),
  unrelatedErrors: Schema.optionalKey(Schema.Int),
});
export type ScopedVerifyCounts = typeof ScopedVerifyCounts.Type;

export const ScopedVerifyFailure = Schema.Struct({
  testName: Schema.optionalKey(Schema.String),
  file: Schema.String,
  line: Schema.optionalKey(Schema.Int),
  column: Schema.optionalKey(Schema.Int),
  code: Schema.optionalKey(Schema.String),
  message: Schema.String,
  assertionDiff: Schema.optionalKey(Schema.String),
});
export type ScopedVerifyFailure = typeof ScopedVerifyFailure.Type;

export const ScopedVerifyCommandOutcome = Schema.Struct({
  passed: Schema.Boolean,
  exitCode: Schema.Int,
  counts: ScopedVerifyCounts,
});
export type ScopedVerifyCommandOutcome = typeof ScopedVerifyCommandOutcome.Type;

export const ScopedVerifyResult = Schema.Struct({
  passed: Schema.Boolean,
  exitCode: Schema.Int,
  durationMs: Schema.Number,
  command: Schema.String,
  counts: ScopedVerifyCounts,
  failures: Schema.Array(ScopedVerifyFailure),
  truncated: Schema.Boolean,
  continuationHint: Schema.optionalKey(Schema.String),
  commandOutcome: Schema.optionalKey(ScopedVerifyCommandOutcome),
  scopeFindings: Schema.optionalKey(VerificationScopeFindings),
});
export type ScopedVerifyResult = typeof ScopedVerifyResult.Type;

export class ReviewVerificationError extends Schema.TaggedError<ReviewVerificationError>()(
  "ReviewVerificationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
