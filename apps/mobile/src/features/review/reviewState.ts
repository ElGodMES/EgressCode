import { useAtomValue } from "@effect/atom-react";
import { buildTaskPinVerificationInput } from "@egresscode/client-runtime/mission-control";
import type {
  CompletionReceiptSummary,
  EnvironmentId,
  ReviewDiagnosticItem,
  ReviewDiagnosticSeverity,
  ReviewDiffPreviewInput,
  ReviewVerifyDiffInput,
  OrchestrationV2ThreadScratchpadItem,
  ReviewVerifyDiffResult,
  ThreadId,
} from "@egresscode/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  fileRoutePathSegments,
  isAbsolutePath,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { clearReviewCommentTarget } from "./reviewCommentSelection";
import { buildReviewParsedDiff, type ReviewParsedDiff } from "./reviewModel";

const CHANGES_SECTION_ID = "git:branch-range";
const MAX_SCOPED_DIFF_PATHS = 200;

export interface ReviewTaskPinInput {
  readonly checklistItemId: string;
  readonly taskLabel: string;
  readonly baseSha: string;
  readonly files: ReadonlyArray<string>;
  readonly root?: string | null;
  readonly verifyCmd?: string | null;
  readonly receipt?: CompletionReceiptSummary | null;
  readonly diagnostics?: ReadonlyArray<ReviewDiagnosticItem>;
  readonly includeAllWorkspaceFiles?: boolean;
}

export interface ReviewTaskPin {
  readonly checklistItemId: string;
  readonly taskLabel: string;
  readonly baseSha: string;
  readonly files: ReadonlyArray<string>;
  readonly root: string | null;
  readonly verifyCmd: string | null;
  readonly receipt: CompletionReceiptSummary | null;
  readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
  readonly includeAllWorkspaceFiles: boolean;
}

export interface ReviewStoredVerificationResult {
  readonly scopeKey: string;
  readonly result: ReviewVerifyDiffResult;
}

export interface ReviewDiagnosticRouteParams {
  readonly environmentId: string;
  readonly threadId: string;
  readonly path: string[];
  readonly line?: string;
  readonly cwd?: string;
}

const EMPTY_REVIEW_SECTION_FILE_IDS = Object.freeze<
  Readonly<Record<string, ReadonlyArray<string> | undefined>>
>({});
const EMPTY_REVIEW_SELECTED_SECTION_ID_ATOM = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:selected-section-id:null"),
);
const EMPTY_REVIEW_SECTION_FILE_IDS_ATOM = Atom.make(EMPTY_REVIEW_SECTION_FILE_IDS).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:section-file-ids:null"),
);
const EMPTY_REVIEW_TASK_PIN_ATOM = Atom.make<ReviewTaskPin | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:task-pin:null"),
);
const EMPTY_REVIEW_VERIFICATION_ATOM = Atom.make<ReviewStoredVerificationResult | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:verification:null"),
);

const reviewSelectedSectionIdByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:selected-section-id:${threadKey}`),
  ),
);

const reviewExpandedFileIdsByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make(EMPTY_REVIEW_SECTION_FILE_IDS).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:expanded-file-ids:${threadKey}`),
  ),
);

const reviewRevealedLargeFileIdsByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make(EMPTY_REVIEW_SECTION_FILE_IDS).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:revealed-large-file-ids:${threadKey}`),
  ),
);

const reviewViewedFileIdsByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make(EMPTY_REVIEW_SECTION_FILE_IDS).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:viewed-file-ids:${threadKey}`),
  ),
);

const reviewTaskPinByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make<ReviewTaskPin | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:task-pin:${threadKey}`),
  ),
);

const reviewVerificationByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make<ReviewStoredVerificationResult | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:verification:${threadKey}`),
  ),
);

export const MAX_CACHED_REVIEW_DIFFS = 8;
// This bounds source string length, not the parsed or native heap size.
export const MAX_CACHED_REVIEW_SOURCE_CHARACTERS = 4 * 1024 * 1024;

interface CachedReviewParsedDiff {
  readonly diff: string | null;
  readonly locale: string;
  readonly parsed: ReviewParsedDiff;
  readonly sourceCharacterCount: number;
}

const reviewParsedDiffCacheAtom = Atom.make(() => ({
  entries: new Map<string, CachedReviewParsedDiff>(),
  sourceCharacterCount: 0,
})).pipe(Atom.keepAlive, Atom.withLabel("mobile:review:parsed-diffs"));

export interface ReviewCacheForThread {
  readonly threadKey: string | null;
  readonly selectedSectionId: string | null;
  readonly taskPin: ReviewTaskPin | null;
  readonly verificationResult: ReviewStoredVerificationResult | null;
  readonly expandedFileIdsBySection: Readonly<Record<string, ReadonlyArray<string> | undefined>>;
  readonly revealedLargeFileIdsBySection: Readonly<
    Record<string, ReadonlyArray<string> | undefined>
  >;
  readonly viewedFileIdsBySection: Readonly<Record<string, ReadonlyArray<string> | undefined>>;
}

function buildThreadKey(input: {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
}): string | null {
  return input.environmentId && input.threadId
    ? scopedThreadKey(input.environmentId, input.threadId)
    : null;
}

function buildSectionCacheKey(threadKey: string, sectionId: string): string {
  return `${threadKey}:${sectionId}`;
}

function sanitizeTaskPinPath(rawPath: string): string | null {
  const normalized = rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "");
  if (normalized.length === 0 || isAbsolutePath(normalized)) return null;
  const segments = normalized.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

function normalizeTaskPinFiles(files: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const candidate of files) {
    const clean = sanitizeTaskPinPath(candidate);
    if (clean === null || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

export function useReviewCacheForThread(input: {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
}): ReviewCacheForThread {
  const threadKey = buildThreadKey(input);
  const selectedSectionId = useAtomValue(
    threadKey
      ? reviewSelectedSectionIdByThreadKeyAtom(threadKey)
      : EMPTY_REVIEW_SELECTED_SECTION_ID_ATOM,
  );
  const taskPin = useAtomValue(
    threadKey ? reviewTaskPinByThreadKeyAtom(threadKey) : EMPTY_REVIEW_TASK_PIN_ATOM,
  );
  const verificationResult = useAtomValue(
    threadKey ? reviewVerificationByThreadKeyAtom(threadKey) : EMPTY_REVIEW_VERIFICATION_ATOM,
  );
  const expandedFileIdsBySection = useAtomValue(
    threadKey
      ? reviewExpandedFileIdsByThreadKeyAtom(threadKey)
      : EMPTY_REVIEW_SECTION_FILE_IDS_ATOM,
  );
  const revealedLargeFileIdsBySection = useAtomValue(
    threadKey
      ? reviewRevealedLargeFileIdsByThreadKeyAtom(threadKey)
      : EMPTY_REVIEW_SECTION_FILE_IDS_ATOM,
  );
  const viewedFileIdsBySection = useAtomValue(
    threadKey ? reviewViewedFileIdsByThreadKeyAtom(threadKey) : EMPTY_REVIEW_SECTION_FILE_IDS_ATOM,
  );

  return {
    threadKey,
    selectedSectionId,
    taskPin,
    verificationResult,
    expandedFileIdsBySection,
    revealedLargeFileIdsBySection,
    viewedFileIdsBySection,
  };
}

export function setReviewSelectedSectionId(threadKey: string, sectionId: string | null): void {
  // A line selection belongs to the section it was made in; switching away drops it, so
  // switching back does not bring back a range over lines that may have changed.
  clearReviewCommentTarget();
  appAtomRegistry.set(reviewSelectedSectionIdByThreadKeyAtom(threadKey), sectionId);
}

export function pinReviewTaskDiff(
  threadKey: string,
  input: ReviewTaskPinInput,
): ReviewTaskPin | null {
  const baseSha = input.baseSha.trim();
  if (baseSha.length === 0) return null;
  const normalized: ReviewTaskPin = {
    checklistItemId: input.checklistItemId.trim(),
    taskLabel: input.taskLabel.trim(),
    baseSha,
    files: normalizeTaskPinFiles(input.files),
    root: input.root?.trim() || null,
    verifyCmd: input.verifyCmd?.trim() || null,
    receipt: input.receipt ?? null,
    diagnostics: input.diagnostics ?? [],
    includeAllWorkspaceFiles: input.includeAllWorkspaceFiles ?? false,
  };
  clearReviewCommentTarget();
  appAtomRegistry.set(reviewTaskPinByThreadKeyAtom(threadKey), normalized);
  appAtomRegistry.set(reviewSelectedSectionIdByThreadKeyAtom(threadKey), CHANGES_SECTION_ID);
  return normalized;
}

export function getReviewTaskPin(threadKey: string): ReviewTaskPin | null {
  return appAtomRegistry.get(reviewTaskPinByThreadKeyAtom(threadKey));
}

export function setReviewTaskPinIncludeAllFiles(
  threadKey: string,
  includeAllWorkspaceFiles: boolean,
): void {
  const atom = reviewTaskPinByThreadKeyAtom(threadKey);
  const current = appAtomRegistry.get(atom);
  if (current === null || current.includeAllWorkspaceFiles === includeAllWorkspaceFiles) {
    return;
  }
  clearReviewCommentTarget();
  appAtomRegistry.set(atom, {
    ...current,
    includeAllWorkspaceFiles,
  });
}

export function clearReviewTaskPin(threadKey: string): void {
  const atom = reviewTaskPinByThreadKeyAtom(threadKey);
  if (appAtomRegistry.get(atom) === null) return;
  clearReviewCommentTarget();
  appAtomRegistry.set(atom, null);
  appAtomRegistry.set(reviewSelectedSectionIdByThreadKeyAtom(threadKey), CHANGES_SECTION_ID);
}

export function buildReviewVerificationInput(
  cwd: string,
  taskPin: Pick<
    ReviewTaskPin,
    "baseSha" | "checklistItemId" | "verifyCmd" | "files" | "includeAllWorkspaceFiles"
  > | null,
  storedItem?: Pick<OrchestrationV2ThreadScratchpadItem, "id" | "baseSha" | "verifyCmd">,
): Omit<ReviewVerifyDiffInput, "runId" | "threadId"> {
  return taskPin === null ? { cwd } : buildTaskPinVerificationInput(cwd, taskPin, storedItem);
}

export function resolveReviewVerificationCwd(
  taskPin: Pick<ReviewTaskPin, "includeAllWorkspaceFiles"> | null,
  selectedThreadCwd: string | null,
  effectiveCwd: string | null,
): string | null {
  return taskPin?.includeAllWorkspaceFiles ? selectedThreadCwd : effectiveCwd;
}

export function reviewVerificationAction(
  canVerifyDiff: boolean,
  verifyCwd: string | null,
): "denied" | "unavailable" | "available" {
  return !canVerifyDiff ? "denied" : verifyCwd === null ? "unavailable" : "available";
}

export function buildTaskVerificationAccessibilityLabel(
  rowParts: ReadonlyArray<string | null>,
  scopeLabels: ReadonlyArray<string | null>,
): string {
  return [...rowParts, ...scopeLabels].filter((part) => part !== null).join(" · ");
}

export const taskVerificationBadgeTextProps = {
  allowFontScaling: true,
  className: "max-w-full shrink rounded-full bg-subtle px-2 py-0.5 text-2xs",
} as const;

export function buildReviewVerificationScopeKey(
  cwd: string | null,
  taskPin: ReviewTaskPin | null,
): string {
  return JSON.stringify([
    cwd,
    taskPin?.checklistItemId ?? null,
    taskPin?.baseSha ?? null,
    taskPin?.verifyCmd ?? null,
    taskPin?.includeAllWorkspaceFiles ?? true,
    taskPin?.includeAllWorkspaceFiles ? [] : (taskPin?.files ?? []),
  ]);
}

export function setReviewVerificationResult(
  threadKey: string,
  scopeKey: string,
  result: ReviewVerifyDiffResult | null,
): void {
  appAtomRegistry.set(
    reviewVerificationByThreadKeyAtom(threadKey),
    result === null ? null : { scopeKey, result },
  );
}

export function getReviewVerificationResult(
  threadKey: string,
): ReviewStoredVerificationResult | null {
  return appAtomRegistry.get(reviewVerificationByThreadKeyAtom(threadKey));
}

export function buildReviewDiffPreviewInput(
  cwd: string,
  taskPin: ReviewTaskPin | null,
): ReviewDiffPreviewInput {
  if (taskPin === null) {
    return { cwd };
  }
  const scopedPaths =
    !taskPin.includeAllWorkspaceFiles && taskPin.files.length > 0
      ? taskPin.files.slice(0, MAX_SCOPED_DIFF_PATHS)
      : undefined;
  return {
    cwd,
    baseRef: taskPin.baseSha,
    ...(scopedPaths !== undefined ? { paths: scopedPaths } : {}),
  };
}

const SUMMARY_LOCATION_REGEX =
  /(?:^|\s)(?<path>[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+):(?<line>\d+)(?::(?<column>\d+))?/u;

function parseSummaryLocation(summary: string | undefined): {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
} | null {
  if (!summary) return null;
  const match = SUMMARY_LOCATION_REGEX.exec(summary);
  const rawPath = match?.groups?.path;
  const rawLine = match?.groups?.line;
  if (!rawPath || !rawLine) return null;
  const cleanFile = sanitizeTaskPinPath(rawPath);
  if (cleanFile === null) return null;
  const line = Number.parseInt(rawLine, 10);
  if (!Number.isInteger(line) || line <= 0) return null;
  const rawColumn = match?.groups?.column;
  const column = rawColumn !== undefined ? Number.parseInt(rawColumn, 10) : undefined;
  return {
    file: cleanFile,
    line,
    ...(column !== undefined && Number.isInteger(column) && column > 0 ? { column } : {}),
  };
}

export function deriveTaskReceiptDiagnostics(
  receipt: CompletionReceiptSummary | null,
  resolve: MessageResolver = m,
): ReadonlyArray<ReviewDiagnosticItem> {
  if (receipt === null) return [];
  const fallbackFile =
    receipt.files.length === 1 ? (sanitizeTaskPinPath(receipt.files[0]!) ?? "") : "";
  const diagnostics: Array<ReviewDiagnosticItem> = [];
  for (let index = 0; index < receipt.checks.length; index += 1) {
    const check = receipt.checks[index]!;
    if (check.errorCount === 0 && check.warningCount === 0 && check.exitCode === 0) {
      continue;
    }
    const severity: ReviewDiagnosticSeverity =
      check.errorCount > 0 || check.exitCode !== 0 ? "error" : "warning";
    const parsedLocation = parseSummaryLocation(check.summary);
    const trimmedSummary = check.summary?.trim();
    const message =
      trimmedSummary && trimmedSummary.length > 0
        ? trimmedSummary
        : resolve(
            msg("{source} reported {errors} errors and {warnings} warnings.", {
              source: check.source,
              errors: String(check.errorCount),
              warnings: String(check.warningCount),
            }),
          );
    diagnostics.push({
      id: `receipt:${receipt.id}:${check.source}:${index}`,
      source: check.source,
      severity,
      file: parsedLocation?.file ?? fallbackFile,
      ...(parsedLocation?.line !== undefined ? { line: parsedLocation.line } : {}),
      ...(parsedLocation?.column !== undefined ? { column: parsedLocation.column } : {}),
      message,
    });
  }
  return diagnostics;
}

export function resolveActiveReviewDiagnostics(input: {
  readonly cwd: string | null;
  readonly taskPin: ReviewTaskPin | null;
  readonly verificationResult: ReviewStoredVerificationResult | null;
  readonly liveReceipt?: CompletionReceiptSummary | null;
  readonly resolve?: MessageResolver;
}): {
  readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
  readonly truncated: boolean;
  readonly verificationStatus: ReviewVerifyDiffResult["status"] | null;
} {
  const scopeKey = buildReviewVerificationScopeKey(input.cwd, input.taskPin);
  if (input.verificationResult !== null && input.verificationResult.scopeKey === scopeKey) {
    return {
      diagnostics: input.verificationResult.result.diagnostics,
      truncated: input.verificationResult.result.truncated,
      verificationStatus: input.verificationResult.result.status,
    };
  }
  if (input.taskPin !== null && input.taskPin.diagnostics.length > 0) {
    return {
      diagnostics: input.taskPin.diagnostics,
      truncated: false,
      verificationStatus: null,
    };
  }
  const receipt = input.liveReceipt ?? input.taskPin?.receipt ?? null;
  return {
    diagnostics: deriveTaskReceiptDiagnostics(receipt, input.resolve),
    truncated: false,
    verificationStatus: null,
  };
}

export function buildReviewDiagnosticRouteParams(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly diagnostic: Pick<ReviewDiagnosticItem, "file" | "line">;
}): ReviewDiagnosticRouteParams | null {
  const rawFile = input.diagnostic.file.trim();
  if (rawFile.length === 0) return null;
  const resolved = resolveFileLinkPath(input.workspaceRoot, rawFile);
  if (resolved === null) return null;
  const relativeOrAbsolute =
    resolveWorkspaceRelativeFilePath(input.workspaceRoot, resolved) ?? resolved;
  const segments = fileRoutePathSegments(relativeOrAbsolute);
  if (segments.length === 0) return null;
  const validLine =
    typeof input.diagnostic.line === "number" &&
    Number.isInteger(input.diagnostic.line) &&
    input.diagnostic.line > 0
      ? String(input.diagnostic.line)
      : undefined;
  return {
    environmentId: String(input.environmentId),
    threadId: String(input.threadId),
    path: segments,
    ...(validLine !== undefined ? { line: validLine } : {}),
    ...(input.workspaceRoot !== null ? { cwd: input.workspaceRoot } : {}),
  };
}

/**
 * Ensures only single-origin HTTP(S) URLs minted by the mobile asset resolver reach `<Image>`.
 * Rejects `file://`, Windows drive paths, POSIX host paths, UNC shares, and non-HTTP schemes.
 */
export function isSafeSingleOriginSnapshotUri(uri: string | null | undefined): uri is string {
  if (typeof uri !== "string") return false;
  const trimmed = uri.trim();
  if (trimmed.length === 0) return false;
  return /^https?:\/\/[^\s]+$/iu.test(trimmed);
}

export function updateReviewExpandedFileIds(
  threadKey: string,
  sectionId: string,
  update: (current: ReadonlyArray<string> | undefined) => ReadonlyArray<string> | undefined,
): void {
  const atom = reviewExpandedFileIdsByThreadKeyAtom(threadKey);
  const current = appAtomRegistry.get(atom);
  const nextValue = update(current[sectionId]);
  appAtomRegistry.set(atom, {
    ...current,
    [sectionId]: nextValue,
  });
}

export function updateReviewViewedFileIds(
  threadKey: string,
  sectionId: string,
  update: (current: ReadonlyArray<string> | undefined) => ReadonlyArray<string> | undefined,
): void {
  const atom = reviewViewedFileIdsByThreadKeyAtom(threadKey);
  const current = appAtomRegistry.get(atom);
  const nextValue = update(current[sectionId]);
  appAtomRegistry.set(atom, {
    ...current,
    [sectionId]: nextValue,
  });
}

export function getReviewParsedDiffSourceCharacterCount(input: {
  readonly threadKey: string;
  readonly sectionId: string;
  readonly diff: string | null;
}): number {
  const sourceCharacterCount = input.diff?.length ?? 0;
  const cache = appAtomRegistry.get(reviewParsedDiffCacheAtom);
  const cached = cache.entries.get(buildSectionCacheKey(input.threadKey, input.sectionId));
  return cached && cached.diff === (input.diff?.trim() ?? null)
    ? Math.max(sourceCharacterCount, cached.sourceCharacterCount)
    : sourceCharacterCount;
}

export function getCachedReviewParsedDiff(input: {
  readonly threadKey: string | null;
  readonly sectionId: string | null;
  readonly diff: string | null | undefined;
  readonly resolve?: MessageResolver;
  readonly locale: string;
}): ReviewParsedDiff {
  const resolve = input.resolve ?? m;
  if (!input.threadKey || !input.sectionId) {
    return buildReviewParsedDiff(input.diff, input.sectionId ?? "mobile-review", resolve);
  }

  const cacheKey = buildSectionCacheKey(input.threadKey, input.sectionId);
  const normalizedDiff = input.diff?.trim() ?? null;
  const cache = appAtomRegistry.get(reviewParsedDiffCacheAtom);
  const cached = cache.entries.get(cacheKey);
  if (cached && cached.diff === normalizedDiff && cached.locale === input.locale) {
    cache.entries.delete(cacheKey);
    cache.entries.set(cacheKey, cached);
    return cached.parsed;
  }

  const parsed = buildReviewParsedDiff(input.diff, input.sectionId, resolve);
  if (cached) {
    cache.entries.delete(cacheKey);
    cache.sourceCharacterCount -= cached.sourceCharacterCount;
  }
  const sourceCharacterCount = input.diff?.length ?? 0;
  if (sourceCharacterCount > MAX_CACHED_REVIEW_SOURCE_CHARACTERS) {
    return parsed;
  }

  for (const [oldestKey, oldest] of cache.entries) {
    if (
      cache.entries.size < MAX_CACHED_REVIEW_DIFFS &&
      cache.sourceCharacterCount + sourceCharacterCount <= MAX_CACHED_REVIEW_SOURCE_CHARACTERS
    ) {
      break;
    }
    cache.entries.delete(oldestKey);
    cache.sourceCharacterCount -= oldest.sourceCharacterCount;
  }
  cache.entries.set(cacheKey, {
    diff: normalizedDiff,
    locale: input.locale,
    parsed,
    sourceCharacterCount,
  });
  cache.sourceCharacterCount += sourceCharacterCount;
  return parsed;
}
