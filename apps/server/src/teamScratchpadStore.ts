// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto digest is effectful; sync SHA-256 hashing keeps content/file hash helpers simple and deterministic.
import * as NodeCrypto from "node:crypto";

import {
  AdaptiveExecutionDecision,
  type ChecklistItemStatus,
  CompletionReceiptSummary,
  ExecutionModeTransition,
  ExecutionTelemetrySnapshot,
  LessonDistillationStatus,
  NodeId,
  OrchestrationV2ChecklistCapExtension,
  OrchestrationV2FileReservation,
  type OrchestrationV2FileReservationMode,
  type OrchestrationV2GetThreadScratchpadInput,
  type OrchestrationV2ReleaseReservationInput,
  type OrchestrationV2ReleaseReservationOutput,
  type OrchestrationV2ScratchpadEntry,
  type OrchestrationV2ThreadScratchpad,
  type OrchestrationV2ThreadShell,
  type ReservationConflictMode,
  type RunId,
  type ScratchpadEntryKind,
  ScratchpadEntryMetadata,
  type ScratchpadScope,
  OrchestratorMcpFailure,
  type ThreadId,
  TrimmedNonEmptyString,
  VerificationEvidence,
} from "@egresscode/contracts";
import { isWindowsRenameLock } from "@egresscode/shared/atomicWrite";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as KeyedLock from "@egresscode/shared/KeyedLock";
import {
  isAbsolutePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
  resolveWorkspaceFilePath,
} from "@egresscode/shared/path";
import {
  addChecklistItem,
  appendScratchpadNote,
  DEFAULT_SCRATCHPAD_READ_LIMIT,
  DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
  DEFAULT_THREAD_SCRATCHPAD_WS_LIMIT,
  DEFAULT_THREAD_SCRATCHPAD_WS_MAX_BYTES,
  MAX_TEAM_SCRATCHPAD_FILE_BYTES,
  MAX_THREAD_SCRATCHPAD_WS_LIMIT,
  MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
  generateChecklistItemId,
  isValidChecklistItemId,
  normalizeChecklistMetadata,
  parseScratchpad,
  parseUtcIsoTimestamp,
  patchChecklistItem,
  readScratchpadNotes,
  removeChecklistItem,
  SCRATCHPAD_FILE_NAME,
  serializeScratchpad,
  updateChecklistItem,
  utf8ByteLength,
  utf8TailSlice,
  validateChecklistItemOwner,
  validateChecklistItems,
  validateChecklistItemText,
  verifyChecklistRoundTrip,
  type ChecklistItem,
  type ChecklistItemInput,
  type ChecklistItemMetadata,
  type ChecklistItemStatus as SharedChecklistItemStatus,
  type ScratchpadNoteEntry,
} from "@egresscode/shared/scratchpad";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "./config.ts";
import { sanitizeWinPath } from "./mcp/McpArgumentSanitizer.ts";
import { parseReviewVerdict } from "./mcp/reviewDelegationRetryCap.ts";
import { unavailable } from "./mcp/threadAccess.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import { toWorkspaceRelativePosixPath } from "./review/verificationDiagnostics.ts";

export const TEAM_SCRATCHPAD_ROOT_DIR = "scratchpads";
export const TEAM_CHECKLIST_FILE_NAME = "checklist.md";
export const TEAM_RESERVATIONS_FILE_NAME = "reservations.json";
export const TEAM_RECEIPTS_FILE_NAME = "receipts.json";
const TEAM_DELEGATED_TASKS_FILE_NAME = "delegated-tasks.json";
const TEAM_SCRATCHPAD_INDEX_FILE_NAME = "scratchpad-index.json";
const TEAM_CHECKLIST_META_FILE_NAME = "checklist-meta.json";
const MAX_TEAM_RECEIPTS = 100;
const MAX_TEAM_DELEGATED_TASKS = 200;
const MAX_INDEXED_SCRATCHPAD_ENTRIES = 500;
const MAX_INDEXED_MODE_TRANSITIONS = 50;
const MAX_SCRATCHPAD_INDEX_BYTES = 512 * 1024;
const MAX_HASHABLE_FILE_BYTES = 1_048_576;
const MAX_HASHED_FILES_PER_ENTRY = 50;
const MAX_VERIFICATION_EVIDENCE_PER_ITEM = 50;

const MAX_LINEAGE_DEPTH = 8;
const TEAM_DIR_SLUG_MAX = 48;
const LOCKED_RENAME_RETRIES = 20;
const LOCKED_RENAME_RETRY_DELAY = "100 millis";

interface FileLockState {
  readonly held: boolean;
  readonly waiters: ReadonlyArray<Deferred.Deferred<void>>;
}

// Shared across all invocation layers in the owning server process, keyed by canonical file path.
const sharedFileLocks = Ref.makeUnsafe<ReadonlyMap<string, FileLockState>>(new Map());

/**
 * Test seam: runs inside the per-file mutation permit right after the
 * authoritative read and before computing/publishing changes.
 */
export const TeamScratchpadMutationGate = Context.Reference<Effect.Effect<void>>(
  "ec/teamScratchpad/MutationGate",
  { defaultValue: () => Effect.void },
);

/** Fires when a mutation has to park because another mutation holds the file's permit. */
export const TeamScratchpadMutationQueue = Context.Reference<Effect.Effect<void>>(
  "ec/teamScratchpad/MutationQueue",
  { defaultValue: () => Effect.void },
);

/** Short content fingerprint shared by revision tags and per-team directory names. */
const scratchpadContentHash = (content: string): string => {
  const bytes = new TextEncoder().encode(content);
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ byte, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`.slice(0, 12);
};

const scratchpadRevision = (content: string): string =>
  Buffer.byteLength(content, "utf8") === 0 ? "0" : scratchpadContentHash(content);

const scratchpadMetadata = (filePath: string, content: string) => {
  const byteLength = Buffer.byteLength(content, "utf8");
  return {
    path: filePath,
    byteLength,
    revision: byteLength === 0 ? "0" : scratchpadContentHash(content),
  };
};

/**
 * One directory per top-level team thread under the environment's userdata, so
 * the pair never lands in a worktree, `git status`, or a changed-files list.
 * The name keeps a readable slug of the thread id plus a short hash so
 * sanitized collisions and long ids stay distinct.
 */
export const teamScratchpadDirName = (teamThreadId: string): string => {
  const slug = teamThreadId
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, TEAM_DIR_SLUG_MAX)
    .replace(/-+$/, "");
  return `${slug.length > 0 ? slug : "team"}-${scratchpadContentHash(teamThreadId)}`;
};

export interface TeamScratchpadScope {
  readonly teamThreadId: ThreadId;
  readonly dir: string;
  readonly scratchpadPath: string;
  readonly checklistPath: string;
  readonly reservationsPath: string;
  readonly receiptsPath: string;
}

/** The file pair a top-level team thread shares with its delegated descendants. */
export const teamScratchpadScope = Effect.fn("TeamScratchpadStore.teamScratchpadScope")(function* (
  teamThreadId: ThreadId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const dir = path.join(
    config.stateDir,
    TEAM_SCRATCHPAD_ROOT_DIR,
    teamScratchpadDirName(teamThreadId),
  );
  return {
    teamThreadId,
    dir,
    scratchpadPath: path.join(dir, SCRATCHPAD_FILE_NAME),
    checklistPath: path.join(dir, TEAM_CHECKLIST_FILE_NAME),
    reservationsPath: path.join(dir, TEAM_RESERVATIONS_FILE_NAME),
    receiptsPath: path.join(dir, TEAM_RECEIPTS_FILE_NAME),
  } satisfies TeamScratchpadScope;
});

export const resolveTeamThreadIdFromLookup = Effect.fn(
  "TeamScratchpadStore.resolveTeamThreadIdFromLookup",
)(function* <E, R>(
  threadId: ThreadId,
  lookup: (
    id: ThreadId,
  ) => Effect.Effect<
    Pick<OrchestrationV2ThreadShell, "id" | "deletedAt" | "lineage" | "delegatedFrom"> | null,
    E,
    R
  >,
  options?: { readonly strict?: boolean },
) {
  const initialShell = yield* lookup(threadId);
  if (initialShell === null || initialShell.deletedAt !== null) return null;
  let shell = initialShell;
  let teamThreadId = shell.id;
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    const parentId: ThreadId | null =
      shell.lineage.relationshipToParent === "subagent"
        ? shell.lineage.parentThreadId
        : (shell.delegatedFrom?.threadId ?? null);
    if (parentId === null) break;
    const parentLookup = lookup(parentId);
    const parent = yield* options?.strict
      ? parentLookup
      : parentLookup.pipe(Effect.orElseSucceed(() => null));
    if (parent === null || parent.deletedAt !== null) break;
    shell = parent;
    teamThreadId = parent.id;
  }
  return teamThreadId;
});

/**
 * The top-level thread whose file pair `threadId` shares. Follows subagent
 * parent links and delegated origins only, so independent threads (including
 * forks) resolve to themselves; a missing or deleted ancestor stops the walk
 * at the last live shell. `null` when `threadId` itself is gone.
 */
export const resolveTeamThreadId = Effect.fn("TeamScratchpadStore.resolveTeamThreadId")(function* (
  threadId: ThreadId,
  options?: { readonly strict?: boolean },
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return yield* resolveTeamThreadIdFromLookup(
    threadId,
    (id) => threads.getThreadShell(id).pipe(Effect.mapError(unavailable)),
    options,
  );
});

const isNotFoundError = (error: PlatformError.PlatformError): boolean =>
  error.reason._tag === "NotFound";

const toStoreFailure = (operation: string, filePath: string, cause?: unknown) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      cause instanceof Error && cause.message.length > 0
        ? `Failed to ${operation} ${filePath}: ${cause.message}`
        : `Failed to ${operation} ${filePath}.`,
  });

/**
 * Resolves a stable canonical lock key even before the team directory exists,
 * normalizing symlinks on existing ancestors and case on Windows.
 */
const resolveCanonicalLockKey = Effect.fn("TeamScratchpadStore.resolveCanonicalLockKey")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  let current = path.resolve(filePath);
  const tailSegments: Array<string> = [];

  for (let depth = 0; depth < 32; depth += 1) {
    const real = yield* fileSystem.realPath(current).pipe(
      Effect.asSome,
      Effect.catchIf(isNotFoundError, () => Effect.succeedNone),
      Effect.catch(() => Effect.succeedNone),
    );
    if (Option.isSome(real)) {
      const canonical =
        tailSegments.length > 0 ? path.join(real.value, ...tailSegments.reverse()) : real.value;
      return platform === "win32" ? canonical.toLowerCase() : canonical;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    tailSegments.push(path.basename(current));
    current = parent;
  }

  const fallback = path.resolve(filePath);
  return platform === "win32" ? fallback.toLowerCase() : fallback;
});

const assertConfinedTeamFile = Effect.fn("TeamScratchpadStore.assertConfinedTeamFile")(function* (
  scopeDir: string,
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedDir = path.resolve(scopeDir);
  const resolvedFile = path.resolve(filePath);
  const rel = path.relative(resolvedDir, resolvedFile);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `Team scratchpad path '${filePath}' escapes its team scope.`,
    });
  }
  const linkTarget = yield* fileSystem.readLink(resolvedFile).pipe(
    Effect.asSome,
    Effect.catch(() => Effect.succeedNone),
  );
  if (Option.isSome(linkTarget)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `Team scratchpad path '${filePath}' must not be a symbolic link.`,
    });
  }
});

const releaseFileMutation = Effect.fn("TeamScratchpadStore.releaseFileMutation")(function* (
  key: string,
) {
  const nextWaiter = yield* Ref.modify(sharedFileLocks, (map) => {
    const entry = map.get(key);
    if (entry === undefined) return [undefined, map] as const;
    const next = new Map(map);
    const [head, ...rest] = entry.waiters;
    if (head === undefined) {
      next.delete(key);
      return [undefined, next] as const;
    }
    next.set(key, { held: true, waiters: rest });
    return [head, next] as const;
  });
  if (nextWaiter !== undefined) {
    yield* Deferred.succeed(nextWaiter, undefined);
  }
});

const withFileMutationLock = <A, E, R>(
  key: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const mutationQueue = yield* TeamScratchpadMutationQueue;
      const ticket = yield* Deferred.make<void>();
      const acquired = yield* Ref.modify(sharedFileLocks, (map) => {
        const entry = map.get(key);
        const next = new Map(map);
        if (entry === undefined || !entry.held) {
          next.set(key, { held: true, waiters: [] });
          return [true, next] as const;
        }
        next.set(key, { held: true, waiters: [...entry.waiters, ticket] });
        return [false, next] as const;
      });
      if (!acquired) {
        yield* restore(mutationQueue.pipe(Effect.andThen(Deferred.await(ticket)))).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Ref.modify(sharedFileLocks, (map) => {
                  const entry = map.get(key);
                  if (entry === undefined) return [false, map] as const;
                  const index = entry.waiters.indexOf(ticket);
                  if (index === -1) return [false, map] as const;
                  const next = new Map(map);
                  next.set(key, {
                    held: entry.held,
                    waiters: [...entry.waiters.slice(0, index), ...entry.waiters.slice(index + 1)],
                  });
                  return [true, next] as const;
                }).pipe(
                  Effect.flatMap((removed) => (removed ? Effect.void : releaseFileMutation(key))),
                ),
          ),
        );
      }
      return yield* restore(effect).pipe(Effect.ensuring(releaseFileMutation(key)));
    }),
  );

export interface AuthoritativeScratchpadFile {
  readonly exists: boolean;
  readonly raw: string;
  readonly byteLength: number;
  readonly revision: string;
}

/**
 * Authoritative read: only ENOENT (`NotFound`) maps to empty. All other
 * filesystem errors propagate so callers never overwrite an unreadable file.
 */
const readScratchpadFile = Effect.fn("TeamScratchpadStore.readScratchpadFile")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.map((raw): AuthoritativeScratchpadFile => {
      const byteLength = Buffer.byteLength(raw, "utf8");
      return {
        exists: true,
        raw,
        byteLength,
        revision: byteLength === 0 ? "0" : scratchpadContentHash(raw),
      };
    }),
    Effect.catchIf(isNotFoundError, () =>
      Effect.succeed<AuthoritativeScratchpadFile>({
        exists: false,
        raw: "",
        byteLength: 0,
        revision: "0",
      }),
    ),
  );
});

const removeScratchpadFileStrict = Effect.fn("TeamScratchpadStore.removeScratchpadFileStrict")(
  function* (filePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(filePath).pipe(
      Effect.catchIf(isNotFoundError, () => Effect.void),
      Effect.mapError((cause) => toStoreFailure("remove", filePath, cause)),
    );
  },
);

const renameWithWindowsRetry = Effect.fn("TeamScratchpadStore.renameWithWindowsRetry")(function* (
  tempPath: string,
  targetPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32") {
    return yield* fileSystem.rename(tempPath, targetPath);
  }
  const firstAttempt = yield* Effect.result(fileSystem.rename(tempPath, targetPath));
  if (Result.isSuccess(firstAttempt)) return;
  let lastError = firstAttempt.failure;
  if (!isWindowsRenameLock(lastError)) {
    return yield* lastError;
  }
  for (let retry = 0; retry < LOCKED_RENAME_RETRIES; retry += 1) {
    yield* Effect.sleep(LOCKED_RENAME_RETRY_DELAY);
    const attempt = yield* Effect.result(fileSystem.rename(tempPath, targetPath));
    if (Result.isSuccess(attempt)) return;
    lastError = attempt.failure;
    if (!isWindowsRenameLock(lastError)) {
      return yield* lastError;
    }
  }
  return yield* lastError;
});

/**
 * Publishes a complete file via a same-directory temporary file and atomic
 * rename (with temp cleanup on error/interruption), or removes the file when
 * empty. Enforces team-scope path confinement.
 */
const publishTeamFile = Effect.fn("TeamScratchpadStore.publishTeamFile")(function* (
  scopeDir: string,
  filePath: string,
  content: string,
) {
  yield* assertConfinedTeamFile(scopeDir, filePath);
  if (content.trim().length === 0) {
    yield* removeScratchpadFileStrict(filePath);
    return;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetDir = path.dirname(filePath);
  yield* fileSystem
    .makeDirectory(targetDir, { recursive: true })
    .pipe(Effect.mapError((cause) => toStoreFailure("prepare directory for", filePath, cause)));

  yield* Effect.scoped(
    Effect.gen(function* () {
      const tempPath = yield* fileSystem
        .makeTempFileScoped({
          directory: targetDir,
          prefix: `.${path.basename(filePath)}.`,
          suffix: ".tmp",
        })
        .pipe(Effect.mapError((cause) => toStoreFailure("create temp file for", filePath, cause)));
      yield* fileSystem
        .writeFileString(tempPath, content)
        .pipe(Effect.mapError((cause) => toStoreFailure("write temp file for", filePath, cause)));
      yield* renameWithWindowsRetry(tempPath, filePath).pipe(
        Effect.mapError((cause) => toStoreFailure("publish", filePath, cause)),
      );
    }),
  );
});

/**
 * Runs a read -> check -> mutate -> publish cycle under a shared per-file FIFO
 * permit held from before the authoritative read through atomic publication.
 */
const withTeamFileMutation = Effect.fn("TeamScratchpadStore.withTeamFileMutation")(function* <
  A,
  E,
  R,
>(
  scopeDir: string,
  filePath: string,
  mutate: (
    current: AuthoritativeScratchpadFile,
  ) => Effect.Effect<{ readonly nextContent?: string | undefined; readonly result: A }, E, R>,
) {
  const lockKey = yield* resolveCanonicalLockKey(filePath);
  return yield* withFileMutationLock(
    lockKey,
    Effect.gen(function* () {
      yield* assertConfinedTeamFile(scopeDir, filePath);
      const current = yield* readScratchpadFile(filePath).pipe(
        Effect.mapError((cause) => toStoreFailure("read", filePath, cause)),
      );
      yield* yield* TeamScratchpadMutationGate;
      const outcome = yield* mutate(current);
      if (outcome.nextContent !== undefined) {
        yield* publishTeamFile(scopeDir, filePath, outcome.nextContent);
      }
      return outcome.result;
    }),
  );
});

class ScratchpadValidationError extends Schema.TaggedError<
  ScratchpadValidationError,
  { readonly brand: unique symbol }
>()("ScratchpadValidationError", { message: Schema.String }) {}

export interface TeamScratchpadChecklistItem extends Omit<ChecklistItem, "owner" | "status"> {
  readonly status: ChecklistItemStatus;
  readonly owner?: string;
  readonly parentId?: string;
  readonly discoveredFromId?: string;
  readonly blockedReason?: string;
  readonly failureReason?: string;
  readonly verificationEvidence?: ReadonlyArray<VerificationEvidence>;
  readonly capExtensions?: ReadonlyArray<OrchestrationV2ChecklistCapExtension>;
  readonly verificationRetryCount?: number;
  readonly consecutiveSameRootErrorCount?: number;
  readonly lastRootErrorSignature?: string;
  readonly circuitBreakerTripped?: boolean;
  readonly circuitBreakerSummary?: string;
  readonly lessonDistillationStatus?: LessonDistillationStatus;
  readonly lessonDistillationWaiverReason?: string;
  readonly distilledLessonId?: string;
}

export interface TeamChecklistResult {
  readonly path: string;
  readonly revision: string;
  readonly items: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly inProgressId: string | null;
  readonly completedCount: number;
  readonly totalCount: number;
}

interface ChecklistReassignmentRecord {
  readonly previousOwner?: string | undefined;
  readonly newOwner?: string | undefined;
  readonly previousStatus: ChecklistItemStatus;
  readonly reason?: string | undefined;
  readonly reassignedAt: string;
}

interface ChecklistItemSidecarMeta {
  readonly status?: "blocked" | "failed" | undefined;
  readonly parentId?: string | undefined;
  readonly discoveredFromId?: string | undefined;
  readonly blockedReason?: string | undefined;
  readonly failureReason?: string | undefined;
  readonly verificationEvidence?: ReadonlyArray<VerificationEvidence> | undefined;
  readonly reassignmentHistory?: ReadonlyArray<ChecklistReassignmentRecord> | undefined;
  readonly capExtensions?: ReadonlyArray<OrchestrationV2ChecklistCapExtension>;
  readonly verificationRetryCount?: number | undefined;
  readonly consecutiveSameRootErrorCount?: number | undefined;
  readonly lastRootErrorSignature?: string | undefined;
  readonly circuitBreakerTripped?: boolean | undefined;
  readonly circuitBreakerSummary?: string | undefined;
  readonly lessonDistillationStatus?: LessonDistillationStatus | undefined;
  readonly lessonDistillationWaiverReason?: string | undefined;
  readonly distilledLessonId?: string | undefined;
}

const MAX_ROOT_ERROR_SIGNATURE_LENGTH = 256;
const CIRCUIT_BREAKER_ERROR_STREAK_THRESHOLD = 3;
const MAX_ITEM_CAP_EXTENSIONS = 8;
const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;]*[A-Za-z]/gu;

export function reachedChecklistCapExtensionLimit(grantCount: number): number | undefined {
  return grantCount >= MAX_ITEM_CAP_EXTENSIONS ? MAX_ITEM_CAP_EXTENSIONS : undefined;
}

export function normalizeRootErrorSignature(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_REGEX, "")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/giu, "")
    .replace(/\[?\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b\]?/gu, "")
    .replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|us|µs|ns|sec|secs|seconds|min|mins|s)\s*\)/giu, "")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|µs|ns|sec|secs|seconds|min|mins|s)\b/giu, "")
    .replace(/\b0x[0-9a-f]+\b/giu, "")
    .replace(/\(\d+,\s*\d+\)/gu, "")
    .replace(/\bline\s+\d+(?:,?\s*(?:col|column)\s+\d+)?\b/giu, "")
    .replace(/(?<=\.[A-Za-z0-9]{1,8}):\d+(?::\d+)?/gu, "")
    .replace(/:\d+:\d+\b/gu, "")
    .replace(/[\r\n\t\s]+/gu, " ")
    .trim()
    .slice(0, MAX_ROOT_ERROR_SIGNATURE_LENGTH)
    .trim();
}

function buildCircuitBreakerSummary(input: {
  readonly itemId: string;
  readonly rootErrorSignature: string;
  readonly consecutiveCount: number;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly baseSha?: string | undefined;
}): string {
  const sig = input.rootErrorSignature.slice(0, 200);
  const scopeFiles =
    input.files !== undefined && input.files.length > 0
      ? input.files.slice(0, 8).join(", ") +
        (input.files.length > 8 ? ` (+${input.files.length - 8} more)` : "")
      : "unscoped";
  const baseShaLabel = input.baseSha?.trim() || "unpinned";
  const line1 = `Circuit breaker tripped on ${input.itemId} after ${input.consecutiveCount} consecutive identical root errors: ${sig}`;
  const line2 = `Scope files: ${scopeFiles} | Clean baseSha: ${baseShaLabel}`;
  const line3 =
    "Action: Escalate to Planner to revise task spec (text, acceptanceCriteria, verifyCmd, or files) before retrying.";
  return [line1, line2, line3].join("\n").slice(0, 2_048);
}

function didRevisePlannerSpec(previous: TeamScratchpadChecklistItem, next: ChecklistItem): boolean {
  if (previous.text !== next.text) return true;
  if ((previous.acceptanceCriteria ?? undefined) !== (next.acceptanceCriteria ?? undefined)) {
    return true;
  }
  if ((previous.verifyCmd ?? undefined) !== (next.verifyCmd ?? undefined)) return true;
  return JSON.stringify(previous.files ?? []) !== JSON.stringify(next.files ?? []);
}

function hasValidLessonDistillationWaiver(
  item: TeamScratchpadChecklistItem,
  reason?: string | undefined,
): boolean {
  return (
    item.lessonDistillationStatus === "waived_non_constraint" &&
    Boolean(reason?.trim() || item.lessonDistillationWaiverReason?.trim())
  );
}

function isLessonDistillationPending(
  item: TeamScratchpadChecklistItem,
  reason?: string | undefined,
): boolean {
  if (item.lessonDistillationStatus === "required") return true;
  if ((item.verificationRetryCount ?? 0) > 1) {
    const hasDistilled =
      item.lessonDistillationStatus === "distilled" && Boolean(item.distilledLessonId?.trim());
    const isWaived = hasValidLessonDistillationWaiver(item, reason);
    return !hasDistilled && !isWaived;
  }
  return false;
}

const decodeVerificationEvidenceOption = Schema.decodeUnknownOption(VerificationEvidence);
const decodeLessonDistillationStatusOption = Schema.decodeUnknownOption(LessonDistillationStatus);

const checklistMetaPath = (scope: TeamScratchpadScope, path: Path.Path): string =>
  path.join(scope.dir, TEAM_CHECKLIST_META_FILE_NAME);

const toMarkdownChecklistStatus = (status: ChecklistItemStatus): SharedChecklistItemStatus =>
  status === "blocked" || status === "failed" ? "pending" : status;

const checklistRevision = (content: string, metaRaw: string): string =>
  metaRaw.trim().length === 0
    ? scratchpadRevision(content)
    : scratchpadContentHash(`${content}\0${metaRaw}`);

const decodeCapExtension = Schema.decodeUnknownOption(OrchestrationV2ChecklistCapExtension);

function decodeChecklistMetaJson(
  raw: string,
  strict = false,
): ReadonlyMap<string, ChecklistItemSidecarMeta> {
  if (raw.length === 0 || (!strict && raw.trim().length === 0)) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    if (strict) throw cause;
    return new Map();
  }
  const rawItems =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { readonly items?: unknown }).items
      : undefined;
  if (typeof rawItems !== "object" || rawItems === null || Array.isArray(rawItems)) {
    if (strict) throw new Error("Invalid checklist metadata envelope.");
    return new Map();
  }
  const map = new Map<string, ChecklistItemSidecarMeta>();
  for (const [id, value] of Object.entries(rawItems as Record<string, unknown>)) {
    if (!isValidChecklistItemId(id) || typeof value !== "object" || value === null) {
      if (strict) throw new Error("Invalid checklist metadata item.");
      continue;
    }
    if (strict && Array.isArray(value)) throw new Error("Invalid checklist metadata item.");
    const record = value as Record<string, unknown>;
    const status =
      record.status === "blocked" || record.status === "failed" ? record.status : undefined;
    const parentId =
      typeof record.parentId === "string" && isValidChecklistItemId(record.parentId.trim())
        ? record.parentId.trim()
        : undefined;
    const discoveredFromId =
      typeof record.discoveredFromId === "string" &&
      isValidChecklistItemId(record.discoveredFromId.trim())
        ? record.discoveredFromId.trim()
        : undefined;
    const blockedReason =
      typeof record.blockedReason === "string" && record.blockedReason.trim().length > 0
        ? record.blockedReason.trim().slice(0, 1_000)
        : undefined;
    const failureReason =
      typeof record.failureReason === "string" && record.failureReason.trim().length > 0
        ? record.failureReason.trim().slice(0, 1_000)
        : undefined;
    let verificationEvidence: Array<VerificationEvidence> | undefined;
    if (Array.isArray(record.verificationEvidence)) {
      const decoded: Array<VerificationEvidence> = [];
      for (const candidate of record.verificationEvidence) {
        const option = decodeVerificationEvidenceOption(candidate);
        if (Option.isSome(option)) decoded.push(option.value);
      }
      if (decoded.length > 0) {
        verificationEvidence = decoded.slice(-MAX_VERIFICATION_EVIDENCE_PER_ITEM);
      }
    }
    let reassignmentHistory: Array<ChecklistReassignmentRecord> | undefined;
    if (Array.isArray(record.reassignmentHistory)) {
      const history: Array<ChecklistReassignmentRecord> = [];
      for (const candidate of record.reassignmentHistory) {
        if (typeof candidate !== "object" || candidate === null) continue;
        const entry = candidate as Record<string, unknown>;
        if (
          typeof entry.previousStatus === "string" &&
          typeof entry.reassignedAt === "string" &&
          entry.reassignedAt.trim().length > 0
        ) {
          history.push({
            ...(typeof entry.previousOwner === "string"
              ? { previousOwner: entry.previousOwner }
              : {}),
            ...(typeof entry.newOwner === "string" ? { newOwner: entry.newOwner } : {}),
            previousStatus: entry.previousStatus as ChecklistItemStatus,
            ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
            reassignedAt: entry.reassignedAt,
          });
        }
      }
      if (history.length > 0) reassignmentHistory = history.slice(-20);
    }
    const verificationRetryCount =
      typeof record.verificationRetryCount === "number" &&
      Number.isInteger(record.verificationRetryCount) &&
      record.verificationRetryCount >= 0
        ? record.verificationRetryCount
        : undefined;
    const consecutiveSameRootErrorCount =
      typeof record.consecutiveSameRootErrorCount === "number" &&
      Number.isInteger(record.consecutiveSameRootErrorCount) &&
      record.consecutiveSameRootErrorCount >= 0
        ? record.consecutiveSameRootErrorCount
        : undefined;
    const lastRootErrorSignature =
      typeof record.lastRootErrorSignature === "string" &&
      record.lastRootErrorSignature.trim().length > 0
        ? record.lastRootErrorSignature.trim().slice(0, MAX_ROOT_ERROR_SIGNATURE_LENGTH)
        : undefined;
    const circuitBreakerTripped =
      typeof record.circuitBreakerTripped === "boolean" ? record.circuitBreakerTripped : undefined;
    const circuitBreakerSummary =
      typeof record.circuitBreakerSummary === "string" &&
      record.circuitBreakerSummary.trim().length > 0
        ? record.circuitBreakerSummary.trim().slice(0, 2_048)
        : undefined;
    const distillationOption = decodeLessonDistillationStatusOption(
      record.lessonDistillationStatus,
    );
    const lessonDistillationStatus = Option.isSome(distillationOption)
      ? distillationOption.value
      : undefined;
    const lessonDistillationWaiverReason =
      typeof record.lessonDistillationWaiverReason === "string" &&
      record.lessonDistillationWaiverReason.trim().length > 0
        ? record.lessonDistillationWaiverReason.trim().slice(0, 1_000)
        : undefined;
    const distilledLessonId =
      typeof record.distilledLessonId === "string" && record.distilledLessonId.trim().length > 0
        ? record.distilledLessonId.trim().slice(0, 64)
        : undefined;
    const capExtensions: Array<OrchestrationV2ChecklistCapExtension> = [];
    if (Array.isArray(record.capExtensions)) {
      for (const candidate of record.capExtensions) {
        const decoded = decodeCapExtension(candidate);
        if (Option.isSome(decoded)) capExtensions.push(decoded.value);
      }
    }
    // Admission must not silently discard the fields that decide whether work can start.
    if (
      strict &&
      ((record.capExtensions !== undefined &&
        (!Array.isArray(record.capExtensions) ||
          record.capExtensions.length !== capExtensions.length)) ||
        (record.status !== undefined && status === undefined) ||
        (record.circuitBreakerTripped !== undefined && circuitBreakerTripped === undefined))
    ) {
      throw new Error(`Invalid delegation metadata for checklist item ${id}.`);
    }
    const entry: ChecklistItemSidecarMeta = {
      ...(status !== undefined ? { status } : {}),
      ...(capExtensions.length > 0 ? { capExtensions } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(discoveredFromId !== undefined ? { discoveredFromId } : {}),
      ...(blockedReason !== undefined ? { blockedReason } : {}),
      ...(failureReason !== undefined ? { failureReason } : {}),
      ...(verificationEvidence !== undefined ? { verificationEvidence } : {}),
      ...(reassignmentHistory !== undefined ? { reassignmentHistory } : {}),
      ...(verificationRetryCount !== undefined ? { verificationRetryCount } : {}),
      ...(consecutiveSameRootErrorCount !== undefined ? { consecutiveSameRootErrorCount } : {}),
      ...(lastRootErrorSignature !== undefined ? { lastRootErrorSignature } : {}),
      ...(circuitBreakerTripped !== undefined ? { circuitBreakerTripped } : {}),
      ...(circuitBreakerSummary !== undefined ? { circuitBreakerSummary } : {}),
      ...(lessonDistillationStatus !== undefined ? { lessonDistillationStatus } : {}),
      ...(lessonDistillationWaiverReason !== undefined ? { lessonDistillationWaiverReason } : {}),
      ...(distilledLessonId !== undefined ? { distilledLessonId } : {}),
    };
    if (Object.keys(entry).length > 0) {
      map.set(id, entry);
    }
  }
  return map;
}

function encodeChecklistMetaJson(meta: ReadonlyMap<string, ChecklistItemSidecarMeta>): string {
  const items: Record<string, ChecklistItemSidecarMeta> = {};
  let count = 0;
  for (const [id, entry] of meta) {
    const cleaned: ChecklistItemSidecarMeta = {
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      ...(entry.capExtensions !== undefined ? { capExtensions: entry.capExtensions } : {}),
      ...(entry.parentId !== undefined ? { parentId: entry.parentId } : {}),
      ...(entry.discoveredFromId !== undefined ? { discoveredFromId: entry.discoveredFromId } : {}),
      ...(entry.blockedReason !== undefined ? { blockedReason: entry.blockedReason } : {}),
      ...(entry.failureReason !== undefined ? { failureReason: entry.failureReason } : {}),
      ...(entry.verificationEvidence !== undefined && entry.verificationEvidence.length > 0
        ? {
            verificationEvidence: entry.verificationEvidence.slice(
              -MAX_VERIFICATION_EVIDENCE_PER_ITEM,
            ),
          }
        : {}),
      ...(entry.reassignmentHistory !== undefined && entry.reassignmentHistory.length > 0
        ? { reassignmentHistory: entry.reassignmentHistory.slice(-20) }
        : {}),
      ...(entry.verificationRetryCount !== undefined
        ? { verificationRetryCount: entry.verificationRetryCount }
        : {}),
      ...(entry.consecutiveSameRootErrorCount !== undefined
        ? { consecutiveSameRootErrorCount: entry.consecutiveSameRootErrorCount }
        : {}),
      ...(entry.lastRootErrorSignature !== undefined
        ? { lastRootErrorSignature: entry.lastRootErrorSignature }
        : {}),
      ...(entry.circuitBreakerTripped !== undefined
        ? { circuitBreakerTripped: entry.circuitBreakerTripped }
        : {}),
      ...(entry.circuitBreakerSummary !== undefined
        ? { circuitBreakerSummary: entry.circuitBreakerSummary }
        : {}),
      ...(entry.lessonDistillationStatus !== undefined
        ? { lessonDistillationStatus: entry.lessonDistillationStatus }
        : {}),
      ...(entry.lessonDistillationWaiverReason !== undefined
        ? { lessonDistillationWaiverReason: entry.lessonDistillationWaiverReason }
        : {}),
      ...(entry.distilledLessonId !== undefined
        ? { distilledLessonId: entry.distilledLessonId }
        : {}),
    };
    if (Object.keys(cleaned).length > 0) {
      items[id] = cleaned;
      count += 1;
    }
  }
  return count === 0 ? "" : `${JSON.stringify({ version: 1, items }, null, 2)}\n`;
}

const mergeChecklistWithSidecar = (
  items: ReadonlyArray<ChecklistItem>,
  sidecar: ReadonlyMap<string, ChecklistItemSidecarMeta>,
): ReadonlyArray<TeamScratchpadChecklistItem> =>
  items.map(({ owner, status, ...item }) => {
    const meta = sidecar.get(item.id);
    const effectiveStatus: ChecklistItemStatus =
      status === "pending" && (meta?.status === "blocked" || meta?.status === "failed")
        ? meta.status
        : status;
    return {
      ...item,
      status: effectiveStatus,
      ...(owner !== undefined ? { owner } : {}),
      ...(meta?.parentId !== undefined ? { parentId: meta.parentId } : {}),
      ...(meta?.discoveredFromId !== undefined ? { discoveredFromId: meta.discoveredFromId } : {}),
      ...(meta?.blockedReason !== undefined ? { blockedReason: meta.blockedReason } : {}),
      ...(meta?.failureReason !== undefined ? { failureReason: meta.failureReason } : {}),
      ...(meta?.verificationEvidence !== undefined && meta.verificationEvidence.length > 0
        ? { verificationEvidence: meta.verificationEvidence }
        : {}),
      ...(meta?.capExtensions !== undefined ? { capExtensions: meta.capExtensions } : {}),
      ...(meta?.verificationRetryCount !== undefined
        ? { verificationRetryCount: meta.verificationRetryCount }
        : {}),
      ...(meta?.consecutiveSameRootErrorCount !== undefined
        ? { consecutiveSameRootErrorCount: meta.consecutiveSameRootErrorCount }
        : {}),
      ...(meta?.lastRootErrorSignature !== undefined
        ? { lastRootErrorSignature: meta.lastRootErrorSignature }
        : {}),
      ...(meta?.circuitBreakerTripped !== undefined
        ? { circuitBreakerTripped: meta.circuitBreakerTripped }
        : {}),
      ...(meta?.circuitBreakerSummary !== undefined
        ? { circuitBreakerSummary: meta.circuitBreakerSummary }
        : {}),
      ...(meta?.lessonDistillationStatus !== undefined
        ? { lessonDistillationStatus: meta.lessonDistillationStatus }
        : {}),
      ...(meta?.lessonDistillationWaiverReason !== undefined
        ? { lessonDistillationWaiverReason: meta.lessonDistillationWaiverReason }
        : {}),
      ...(meta?.distilledLessonId !== undefined
        ? { distilledLessonId: meta.distilledLessonId }
        : {}),
    };
  });

const formatChecklistItems = (
  items: ReadonlyArray<ChecklistItem | TeamScratchpadChecklistItem>,
): ReadonlyArray<TeamScratchpadChecklistItem> =>
  items.map(({ owner, ...item }) => ({
    ...item,
    ...(owner !== undefined ? { owner } : {}),
  }));

const buildChecklistResult = (
  filePath: string,
  content: string,
  items: ReadonlyArray<ChecklistItem | TeamScratchpadChecklistItem>,
  metaRaw = "",
): TeamChecklistResult => {
  const formatted = formatChecklistItems(items);
  const inProgress = formatted.find((item) => item.status === "in_progress");
  const completedCount = formatted.filter((item) => item.status === "completed").length;
  return {
    path: filePath,
    revision: checklistRevision(content, metaRaw),
    items: formatted,
    inProgressId: inProgress?.id ?? null,
    completedCount,
    totalCount: formatted.length,
  };
};

const checkChecklistRevision = (input: {
  readonly action: string;
  readonly requireWhenPopulated: boolean;
  readonly expectedRevision?: string | undefined;
  readonly current: AuthoritativeScratchpadFile;
  readonly currentRevision?: string | undefined;
  readonly currentItems: ReadonlyArray<ChecklistItem | TeamScratchpadChecklistItem>;
}): OrchestratorMcpFailure | null => {
  const populated = input.current.exists && input.current.raw.trim().length > 0;
  const currentRevision = input.currentRevision ?? input.current.revision;
  if (input.expectedRevision !== undefined) {
    const expected = input.expectedRevision.trim();
    if (expected !== currentRevision) {
      const payload = JSON.stringify({
        error: "revision_conflict",
        expectedRevision: expected,
        currentRevision,
        items: formatChecklistItems(input.currentItems),
      });
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Checklist revision conflict: expected '${expected}', current '${currentRevision}'. Reconcile with the current items and retry with expectedRevision='${currentRevision}'. ${payload}`,
      });
    }
    return null;
  }
  if (input.requireWhenPopulated && populated) {
    const payload = JSON.stringify({
      error: "expected_revision_required",
      currentRevision,
      items: formatChecklistItems(input.currentItems),
    });
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Action '${input.action}' on a populated checklist requires 'expectedRevision'. Reconcile with the current items and retry with expectedRevision='${currentRevision}'. ${payload}`,
    });
  }
  return null;
};

const checkScratchpadRevision = (input: {
  readonly action: string;
  readonly requireWhenPopulated: boolean;
  readonly expectedRevision?: string | undefined;
  readonly current: AuthoritativeScratchpadFile;
}): OrchestratorMcpFailure | null => {
  const populated = input.current.exists && input.current.raw.trim().length > 0;
  const currentRevision = input.current.revision;
  if (input.expectedRevision !== undefined) {
    const expected = input.expectedRevision.trim();
    if (expected !== currentRevision) {
      const payload = JSON.stringify({
        error: "revision_conflict",
        expectedRevision: expected,
        currentRevision,
        byteLength: input.current.byteLength,
      });
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Scratchpad revision conflict: expected '${expected}', current '${currentRevision}'. Call ec_scratchpad with action 'read' (with limit/since/author/maxBytes for bounded reads) to reconcile, then retry with expectedRevision='${currentRevision}'. ${payload}`,
      });
    }
    return null;
  }
  if (input.requireWhenPopulated && populated) {
    const payload = JSON.stringify({
      error: "expected_revision_required",
      currentRevision,
      byteLength: input.current.byteLength,
    });
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Action '${input.action}' on a populated scratchpad requires 'expectedRevision'. Call ec_scratchpad with action 'read' (with limit/since/author/maxBytes for bounded reads) to inspect current notes, then retry with expectedRevision='${currentRevision}'. ${payload}`,
    });
  }
  return null;
};

const readChecklistSidecar = Effect.fn("TeamScratchpadStore.readChecklistSidecar")(function* (
  scope: TeamScratchpadScope,
  options?: { readonly strict?: boolean },
) {
  const path = yield* Path.Path;
  const metaPath = checklistMetaPath(scope, path);
  yield* assertConfinedTeamFile(scope.dir, metaPath);
  const read = readScratchpadFile(metaPath).pipe(Effect.map((file) => file.raw));
  const raw = yield* options?.strict
    ? read.pipe(Effect.mapError((cause) => toStoreFailure("read", metaPath, cause)))
    : read.pipe(Effect.orElseSucceed(() => ""));
  const meta = yield* Effect.try({
    try: () => decodeChecklistMetaJson(raw, options?.strict),
    catch: (cause) => toStoreFailure("decode", metaPath, cause),
  });
  return { metaPath, raw, meta };
});

export const readTeamChecklist = Effect.fn("TeamScratchpadStore.readTeamChecklist")(function* (
  scope: TeamScratchpadScope,
  options?: { readonly strict?: boolean },
) {
  yield* assertConfinedTeamFile(scope.dir, scope.checklistPath);
  const current = yield* readScratchpadFile(scope.checklistPath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", scope.checklistPath, cause)),
  );
  const sidecar = yield* readChecklistSidecar(scope, options);
  const parsed = parseScratchpad(current.raw);
  const merged = mergeChecklistWithSidecar(parsed.checklist, sidecar.meta);
  return buildChecklistResult(scope.checklistPath, current.raw, merged, sidecar.raw);
});

interface TeamChecklistItemInput extends Omit<ChecklistItemInput, "status"> {
  readonly status?: ChecklistItemStatus | undefined;
  readonly parentId?: string | undefined;
  readonly discoveredFromId?: string | undefined;
  readonly blockedReason?: string | undefined;
  readonly failureReason?: string | undefined;
  readonly verificationEvidence?: ReadonlyArray<VerificationEvidence> | undefined;
  readonly lessonDistillationStatus?: LessonDistillationStatus | undefined;
  readonly distilledLessonId?: string | undefined;
}

interface TeamChecklistMutationInput extends ChecklistItemMetadata {
  readonly action:
    | "add_item"
    | "update_item"
    | "remove_item"
    | "reassign_item"
    | "extend_cap"
    | "set"
    | "add"
    | "update"
    | "clear";
  readonly items?: ReadonlyArray<TeamChecklistItemInput> | undefined;
  readonly id?: string | undefined;
  readonly text?: string | undefined;
  readonly status?: ChecklistItemStatus | undefined;
  readonly owner?: string | undefined;
  readonly claim?: string | null | undefined;
  readonly parentId?: string | undefined;
  readonly discoveredFromId?: string | undefined;
  readonly blockedReason?: string | undefined;
  readonly failureReason?: string | undefined;
  readonly verificationEvidence?: ReadonlyArray<VerificationEvidence> | undefined;
  readonly lessonDistillationStatus?: LessonDistillationStatus | undefined;
  readonly distilledLessonId?: string | undefined;
  readonly requireVerificationEvidence?: boolean | undefined;
  readonly enforceEvidenceGate?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly checklistItemId?: string | undefined;
  readonly reviewIncrement?: number | undefined;
  readonly fixIncrement?: number | undefined;
  readonly onlyCompleted?: boolean | undefined;
  readonly expectedRevision?: string | undefined;
}

const buildItemsWithStableIds = (
  inputs: ReadonlyArray<TeamChecklistItemInput>,
  reason?: string | undefined,
):
  | {
      readonly ok: true;
      readonly items: ReadonlyArray<ChecklistItem>;
      readonly sidecar: Map<string, ChecklistItemSidecarMeta>;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code?: "invalid_request" | undefined;
    } => {
  const usedIds = new Set<string>();
  const built: Array<ChecklistItem> = [];
  const sidecar = new Map<string, ChecklistItemSidecarMeta>();
  for (const rawItem of inputs) {
    const textError = validateChecklistItemText(rawItem.text);
    if (textError !== null) return { ok: false, error: textError };
    if (rawItem.owner !== undefined) {
      const ownerError = validateChecklistItemOwner(rawItem.owner);
      if (ownerError !== null) return { ok: false, error: ownerError };
    }
    let id: string;
    if (rawItem.id !== undefined && rawItem.id.trim().length > 0) {
      const trimmedId = rawItem.id.trim();
      if (!isValidChecklistItemId(trimmedId)) {
        return { ok: false, error: `Invalid checklist item id '${rawItem.id}'.` };
      }
      if (usedIds.has(trimmedId)) {
        return { ok: false, error: `Duplicate checklist item id '${trimmedId}'.` };
      }
      id = trimmedId;
    } else {
      id = generateChecklistItemId(usedIds);
    }
    usedIds.add(id);
    const trimmedOwner = rawItem.owner?.trim();
    const rawStatus = rawItem.status ?? "pending";
    built.push({
      id,
      text: rawItem.text.trim(),
      status: toMarkdownChecklistStatus(rawStatus),
      ...(trimmedOwner ? { owner: trimmedOwner } : {}),
      ...normalizeChecklistMetadata(rawItem),
    });
    const meta = buildSidecarMetaFromPatch(undefined, {
      status: rawStatus,
      parentId: rawItem.parentId,
      discoveredFromId: rawItem.discoveredFromId,
      blockedReason: rawItem.blockedReason,
      failureReason: rawItem.failureReason,
      verificationEvidence: rawItem.verificationEvidence,
      lessonDistillationStatus: rawItem.lessonDistillationStatus,
      distilledLessonId: rawItem.distilledLessonId,
      reason,
    });
    if (!meta.ok) return meta;
    if (meta.meta !== undefined) {
      sidecar.set(id, meta.meta);
    }
  }
  return { ok: true, items: built, sidecar };
};

interface SidecarPatchInput {
  readonly status?: ChecklistItemStatus | undefined;
  readonly parentId?: string | undefined;
  readonly discoveredFromId?: string | undefined;
  readonly blockedReason?: string | undefined;
  readonly failureReason?: string | undefined;
  readonly verificationEvidence?: ReadonlyArray<VerificationEvidence> | undefined;
  readonly lessonDistillationStatus?: LessonDistillationStatus | undefined;
  readonly distilledLessonId?: string | undefined;
  readonly reason?: string | undefined;
}

function mergeVerificationEvidence(
  existing: ReadonlyArray<VerificationEvidence> | undefined,
  incoming: ReadonlyArray<VerificationEvidence> | undefined,
): ReadonlyArray<VerificationEvidence> | undefined {
  if (incoming === undefined || incoming.length === 0) return existing;
  const combined: Array<VerificationEvidence> = [...(existing ?? [])];
  for (const item of incoming) {
    const duplicate = combined.some(
      (candidate) =>
        (item.receiptId !== undefined && candidate.receiptId === item.receiptId) ||
        (candidate.kind === item.kind &&
          candidate.passed === item.passed &&
          candidate.summary === item.summary &&
          candidate.command === item.command &&
          candidate.recordedAt === item.recordedAt),
    );
    if (!duplicate) {
      combined.push(item);
    }
  }
  return combined.slice(-MAX_VERIFICATION_EVIDENCE_PER_ITEM);
}

function buildSidecarMetaFromPatch(
  previous: ChecklistItemSidecarMeta | undefined,
  patch: SidecarPatchInput,
):
  | { readonly ok: true; readonly meta: ChecklistItemSidecarMeta | undefined }
  | { readonly ok: false; readonly error: string; readonly code?: "invalid_request" | undefined } {
  let status = previous?.status;
  if (patch.status !== undefined) {
    status = patch.status === "blocked" || patch.status === "failed" ? patch.status : undefined;
  }

  let parentId = previous?.parentId;
  if (patch.parentId !== undefined) {
    const trimmed = patch.parentId.trim();
    if (trimmed.length === 0) {
      parentId = undefined;
    } else if (!isValidChecklistItemId(trimmed)) {
      return { ok: false, error: `Invalid checklist item parentId '${patch.parentId}'.` };
    } else {
      parentId = trimmed;
    }
  }

  let discoveredFromId = previous?.discoveredFromId;
  if (patch.discoveredFromId !== undefined) {
    const trimmed = patch.discoveredFromId.trim();
    if (trimmed.length === 0) {
      discoveredFromId = undefined;
    } else if (!isValidChecklistItemId(trimmed)) {
      return {
        ok: false,
        error: `Invalid checklist item discoveredFromId '${patch.discoveredFromId}'.`,
      };
    } else {
      discoveredFromId = trimmed;
    }
  }

  let blockedReason = previous?.blockedReason;
  if (patch.blockedReason !== undefined) {
    const trimmed = patch.blockedReason.trim();
    if (trimmed.length === 0) {
      blockedReason = undefined;
    } else if (trimmed.length > 1_000) {
      return {
        ok: false,
        error: "Checklist item 'blockedReason' must be at most 1000 characters.",
      };
    } else {
      blockedReason = trimmed;
    }
  }

  let failureReason = previous?.failureReason;
  if (patch.failureReason !== undefined) {
    const trimmed = patch.failureReason.trim();
    if (trimmed.length === 0) {
      failureReason = undefined;
    } else if (trimmed.length > 1_000) {
      return {
        ok: false,
        error: "Checklist item 'failureReason' must be at most 1000 characters.",
      };
    } else {
      failureReason = trimmed;
    }
  }

  let verificationEvidence = previous?.verificationEvidence;
  if (patch.verificationEvidence !== undefined) {
    if (patch.verificationEvidence.length > MAX_VERIFICATION_EVIDENCE_PER_ITEM) {
      return {
        ok: false,
        error: `Checklist item 'verificationEvidence' must contain at most ${MAX_VERIFICATION_EVIDENCE_PER_ITEM} entries.`,
      };
    }
    const decoded: Array<VerificationEvidence> = [];
    for (const candidate of patch.verificationEvidence) {
      const option = decodeVerificationEvidenceOption(candidate);
      if (Option.isNone(option)) {
        return { ok: false, error: "Invalid verificationEvidence entry on checklist item." };
      }
      decoded.push(option.value);
    }
    verificationEvidence = mergeVerificationEvidence(previous?.verificationEvidence, decoded);
  }

  let lessonDistillationStatus = previous?.lessonDistillationStatus;
  let lessonDistillationWaiverReason = previous?.lessonDistillationWaiverReason;
  if (patch.lessonDistillationStatus !== undefined) {
    const option = decodeLessonDistillationStatusOption(patch.lessonDistillationStatus);
    if (Option.isNone(option)) {
      return {
        ok: false,
        error: `Invalid checklist item lessonDistillationStatus '${String(patch.lessonDistillationStatus)}'.`,
      };
    }
    lessonDistillationStatus = option.value;
    if (lessonDistillationStatus === "waived_non_constraint") {
      const trimmedReason = patch.reason?.trim();
      const existingWaiverReason = previous?.lessonDistillationWaiverReason?.trim();
      if (trimmedReason !== undefined && trimmedReason.length > 0) {
        if (trimmedReason.length > 1_000) {
          return {
            ok: false,
            code: "invalid_request",
            error: "Checklist item waiver 'reason' must be at most 1000 characters.",
          };
        }
        lessonDistillationWaiverReason = trimmedReason;
      } else if (
        patch.reason === undefined &&
        previous?.lessonDistillationStatus === "waived_non_constraint" &&
        existingWaiverReason !== undefined &&
        existingWaiverReason.length > 0
      ) {
        lessonDistillationWaiverReason = existingWaiverReason;
      } else {
        return {
          ok: false,
          code: "invalid_request",
          error:
            "Setting lessonDistillationStatus='waived_non_constraint' requires a non-empty 'reason' explaining why this retry is not a reusable repository constraint.",
        };
      }
    } else {
      lessonDistillationWaiverReason = undefined;
    }
  }

  let distilledLessonId = previous?.distilledLessonId;
  if (patch.distilledLessonId !== undefined) {
    const trimmed = patch.distilledLessonId.trim();
    if (trimmed.length === 0) {
      distilledLessonId = undefined;
    } else if (trimmed.length > 64) {
      return {
        ok: false,
        error: "Checklist item 'distilledLessonId' must be at most 64 characters.",
      };
    } else {
      distilledLessonId = trimmed;
    }
  }

  const next: ChecklistItemSidecarMeta = {
    ...(status !== undefined ? { status } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    ...(discoveredFromId !== undefined ? { discoveredFromId } : {}),
    ...(blockedReason !== undefined ? { blockedReason } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(verificationEvidence !== undefined && verificationEvidence.length > 0
      ? { verificationEvidence }
      : {}),
    ...(previous?.reassignmentHistory !== undefined && previous.reassignmentHistory.length > 0
      ? { reassignmentHistory: previous.reassignmentHistory }
      : {}),
    ...(previous?.capExtensions !== undefined ? { capExtensions: previous.capExtensions } : {}),
    ...(previous?.verificationRetryCount !== undefined
      ? { verificationRetryCount: previous.verificationRetryCount }
      : {}),
    ...(previous?.consecutiveSameRootErrorCount !== undefined
      ? { consecutiveSameRootErrorCount: previous.consecutiveSameRootErrorCount }
      : {}),
    ...(previous?.lastRootErrorSignature !== undefined
      ? { lastRootErrorSignature: previous.lastRootErrorSignature }
      : {}),
    ...(previous?.circuitBreakerTripped !== undefined
      ? { circuitBreakerTripped: previous.circuitBreakerTripped }
      : {}),
    ...(previous?.circuitBreakerSummary !== undefined
      ? { circuitBreakerSummary: previous.circuitBreakerSummary }
      : {}),
    ...(lessonDistillationStatus !== undefined ? { lessonDistillationStatus } : {}),
    ...(lessonDistillationWaiverReason !== undefined ? { lessonDistillationWaiverReason } : {}),
    ...(distilledLessonId !== undefined ? { distilledLessonId } : {}),
  };
  return { ok: true, meta: Object.keys(next).length > 0 ? next : undefined };
}

function receiptToVerificationEvidence(
  receipt: CompletionReceiptSummary,
  fallbackIso: string,
): VerificationEvidence {
  const checkSummary =
    receipt.checks.length > 0
      ? receipt.checks.map((c) => `${c.source}:exit=${c.exitCode}`).join(", ")
      : `${receipt.files.length} files`;
  const summary = `Completion receipt ${receipt.id} (${receipt.status}): ${checkSummary}`.slice(
    0,
    1_000,
  );
  const verifierRole = receipt.ownerRole?.trim();
  const recordedAt =
    parseUtcIsoTimestamp(receipt.completedAt) !== null ? receipt.completedAt : fallbackIso;
  return {
    kind: "completion_receipt",
    passed: receipt.status === "passed",
    summary,
    receiptId: receipt.id,
    ...(verifierRole && verifierRole.length > 0 ? { verifierRole: verifierRole.slice(0, 64) } : {}),
    recordedAt,
  };
}

function validateExtendedChecklistDagAndGates(input: {
  readonly nextItems: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly previousItems: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly action: TeamChecklistMutationInput["action"];
  readonly requireEvidence: boolean;
  readonly explicitEvidenceItemIds: ReadonlySet<string>;
  readonly reason?: string | undefined;
}): string | null {
  const { nextItems, previousItems, action, requireEvidence, explicitEvidenceItemIds, reason } =
    input;
  const byId = new Map(nextItems.map((item) => [item.id, item]));
  const prevById = new Map(previousItems.map((item) => [item.id, item]));

  // 1. Validate self-references & combined DAG across dependsOn + parentId.
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, Array<string>>();
  for (const item of nextItems) {
    inDegree.set(item.id, 0);
    if (item.parentId === item.id) {
      return `Checklist item '${item.id}' cannot be its own parent.`;
    }
    if (item.discoveredFromId === item.id) {
      return `Checklist item '${item.id}' cannot be discovered from itself.`;
    }
  }
  const addEdge = (from: string, to: string) => {
    const list = outgoing.get(from);
    if (list === undefined) {
      outgoing.set(from, [to]);
    } else if (!list.includes(to)) {
      list.push(to);
    } else {
      return;
    }
    inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
  };
  for (const item of nextItems) {
    for (const dep of item.dependsOn ?? []) {
      if (dep === item.id) return `Checklist item '${item.id}' cannot depend on itself.`;
      if (byId.has(dep)) addEdge(dep, item.id);
    }
    if (item.parentId !== undefined && byId.has(item.parentId)) {
      addEdge(item.id, item.parentId);
    }
  }
  const queue: Array<string> = [];
  for (const [id, degree] of inDegree) {
    if (degree === 0) queue.push(id);
  }
  for (let i = 0; i < queue.length; i += 1) {
    for (const next of outgoing.get(queue[i]!) ?? []) {
      const nextDegree = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }
  if (queue.length !== nextItems.length) {
    return "Checklist dependencies and hierarchy contain a cycle.";
  }

  // 2. Enforce dependency readiness, child completion gate, and evidence gate.
  const isBulkOrNew = action === "set" || action === "add" || action === "add_item";
  for (const item of nextItems) {
    const prev = prevById.get(item.id);
    const statusChanged = prev === undefined || prev.status !== item.status;
    const depsChanged =
      prev === undefined ||
      JSON.stringify(prev.dependsOn ?? []) !== JSON.stringify(item.dependsOn ?? []);

    if (
      (item.status === "in_progress" || item.status === "completed") &&
      (statusChanged || depsChanged || isBulkOrNew)
    ) {
      const unsatisfied = (item.dependsOn ?? [])
        .map((depId) => byId.get(depId))
        .filter(
          (dep): dep is TeamScratchpadChecklistItem =>
            dep !== undefined && dep.status !== "completed",
        );
      if (unsatisfied.length > 0) {
        return `Cannot mark checklist item '${item.id}' as '${item.status}' while dependencies are not completed: ${unsatisfied
          .map((dep) => `${dep.id} (${dep.status})`)
          .join(", ")}.`;
      }
    }

    if (
      item.circuitBreakerTripped === true &&
      (item.status === "in_progress" || item.status === "completed")
    ) {
      return `Cannot mark checklist item '${item.id}' as '${item.status}' while its circuit breaker is tripped. Escalate to Planner to revise text, acceptanceCriteria, verifyCmd, or files first.`;
    }

    if (item.status === "completed") {
      const incompleteChildren = nextItems.filter(
        (child) => child.parentId === item.id && child.status !== "completed",
      );
      if (incompleteChildren.length > 0) {
        return `Cannot complete parent checklist item '${item.id}' while child subtasks are not completed: ${incompleteChildren
          .map((child) => `${child.id} (${child.status})`)
          .join(", ")}.`;
      }

      if (statusChanged) {
        const evidence = item.verificationEvidence ?? [];
        const hasPassingEvidence = evidence.some((entry) => entry.passed);
        if (requireEvidence && !hasPassingEvidence) {
          return `Cannot complete checklist item '${item.id}' without passing verificationEvidence (or a passing CompletionReceipt).`;
        }
        if (explicitEvidenceItemIds.has(item.id) && evidence.length > 0 && !hasPassingEvidence) {
          return `Cannot complete checklist item '${item.id}' because all provided verificationEvidence failed.`;
        }
        if (requireEvidence && (item.verificationRetryCount ?? 0) > 1) {
          const hasDistilledLesson =
            item.lessonDistillationStatus === "distilled" &&
            Boolean(item.distilledLessonId?.trim());
          const hasWaiver = hasValidLessonDistillationWaiver(item, reason);
          if (!hasDistilledLesson && !hasWaiver) {
            return `Cannot complete checklist item '${item.id}' after ${item.verificationRetryCount} verification retries without lesson distillation (record a lesson via ec_lesson_add with distilledLessonId, or pass lessonDistillationStatus='waived_non_constraint' with a non-empty reason).`;
          }
        }
      }
    }
  }

  return null;
}

const stripOuterRootQuotes = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      if (inner.trim().length > 0) return inner;
    }
  }
  return trimmed;
};

const isExplicitWindowsRootShape = (value: string): boolean =>
  value.includes("\\") ||
  /^[a-zA-Z]:/.test(value) ||
  /^\/[a-zA-Z]:(\/|$)/.test(value) ||
  /^\/\/\?\//.test(value) ||
  /^\/{2,}[^/]+\/[^/]+/.test(value);

const canonicalizeTeamRootPath = (raw: string): string => {
  const unquoted = stripOuterRootQuotes(raw);
  if (unquoted.length === 0) return "";
  if (isExplicitWindowsRootShape(unquoted)) {
    return sanitizeWinPath(unquoted);
  }
  if (unquoted.startsWith("/")) {
    const collapsed = unquoted.replace(/\/+/g, "/");
    if (collapsed.length > 1 && collapsed.endsWith("/")) {
      const stripped = collapsed.replace(/\/+$/, "");
      return stripped.length > 0 ? stripped : "/";
    }
    return collapsed;
  }
  return unquoted;
};

const canonicalizeOptionalTeamRoot = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const canonical = canonicalizeTeamRootPath(raw);
  return canonical.length > 0 ? canonical : raw;
};

const linkMatchingCompletionReceipts = Effect.fn(
  "TeamScratchpadStore.linkMatchingCompletionReceipts",
)(function* (
  scope: TeamScratchpadScope,
  newlyCompletedIds: ReadonlyArray<string>,
  nextSidecar: Map<string, ChecklistItemSidecarMeta>,
) {
  if (newlyCompletedIds.length === 0) return false;
  const receiptsFile = yield* readScratchpadFile(scope.receiptsPath).pipe(
    Effect.orElseSucceed(
      () =>
        ({
          exists: false,
          raw: "",
          byteLength: 0,
          revision: "0",
        }) satisfies AuthoritativeScratchpadFile,
    ),
  );
  const receipts = decodeReceiptsJson(receiptsFile.raw);
  if (receipts.length === 0) return false;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  let linkedAny = false;
  for (const completedId of newlyCompletedIds) {
    const matching = receipts.filter((receipt) => receipt.checklistItemId === completedId);
    if (matching.length === 0) continue;
    const prevMeta = nextSidecar.get(completedId);
    const mergedEvidence = mergeVerificationEvidence(
      prevMeta?.verificationEvidence,
      matching.map((receipt) => receiptToVerificationEvidence(receipt, nowIso)),
    );
    if (mergedEvidence !== undefined && mergedEvidence.length > 0) {
      nextSidecar.set(completedId, { ...prevMeta, verificationEvidence: mergedEvidence });
      linkedAny = true;
    }
  }
  return linkedAny;
});

export const mutateTeamChecklist = Effect.fn("TeamScratchpadStore.mutateTeamChecklist")(function* (
  scope: TeamScratchpadScope,
  rawInput: TeamChecklistMutationInput,
  shouldUpdate?: (item: TeamScratchpadChecklistItem) => boolean,
) {
  const input: TeamChecklistMutationInput = {
    ...rawInput,
    ...(rawInput.root !== undefined ? { root: canonicalizeOptionalTeamRoot(rawInput.root) } : {}),
    ...(rawInput.items !== undefined
      ? {
          items: rawInput.items.map((item) =>
            item.root !== undefined
              ? { ...item, root: canonicalizeOptionalTeamRoot(item.root) }
              : item,
          ),
        }
      : {}),
  };
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const existing = parseScratchpad(current.raw);
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const previousMerged = mergeChecklistWithSidecar(existing.checklist, sidecar.meta);
      const currentRevision = checklistRevision(current.raw, sidecar.raw);

      if (shouldUpdate !== undefined) {
        const item = previousMerged.find((candidate) => candidate.id === input.id);
        if (item === undefined || !shouldUpdate(item)) {
          return {
            result: buildChecklistResult(
              scope.checklistPath,
              current.raw,
              previousMerged,
              sidecar.raw,
            ),
          };
        }
      }
      const revisionError = checkChecklistRevision({
        action: input.action,
        requireWhenPopulated: input.action === "set" || input.action === "clear",
        expectedRevision: input.expectedRevision,
        current,
        currentRevision,
        currentItems: previousMerged,
      });
      if (revisionError !== null) {
        return yield* revisionError;
      }

      let nextChecklist: ReadonlyArray<ChecklistItem> = existing.checklist;
      const nextSidecar = new Map<string, ChecklistItemSidecarMeta>(sidecar.meta);
      if (input.action === "extend_cap") {
        const targetId = input.checklistItemId?.trim();
        if (targetId === undefined || !previousMerged.some((item) => item.id === targetId)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass an existing checklistItemId for 'extend_cap'.",
          });
        }
        const meta = nextSidecar.get(targetId);
        const capExtensionLimit = reachedChecklistCapExtensionLimit(
          meta?.capExtensions?.length ?? 0,
        );
        if (capExtensionLimit !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Checklist item '${targetId}' has reached the maximum of ${capExtensionLimit} cap extensions. Split or revise the checklist item instead of extending its cap further.`,
          });
        }
        const grant = decodeCapExtension({
          recordedAt: DateTime.formatIso(yield* DateTime.now),
          reason: input.reason?.trim(),
          reviewIncrement: input.reviewIncrement === undefined ? 8 : input.reviewIncrement,
          fixIncrement: input.fixIncrement === undefined ? 6 : input.fixIncrement,
        });
        if (Option.isNone(grant)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "'extend_cap' requires a non-blank reason and integer increments (reviews 0–8, fixes 0–6, at least one positive).",
          });
        }
        nextSidecar.set(targetId, {
          ...meta,
          capExtensions: [...(meta?.capExtensions ?? []), grant.value],
        });
        const nextMetaRaw = encodeChecklistMetaJson(nextSidecar);
        yield* publishTeamFile(scope.dir, sidecar.metaPath, nextMetaRaw);
        return {
          result: buildChecklistResult(
            scope.checklistPath,
            current.raw,
            mergeChecklistWithSidecar(existing.checklist, nextSidecar),
            nextMetaRaw,
          ),
        };
      }

      const explicitEvidenceItemIds = new Set<string>();
      const mdStatus =
        input.status !== undefined ? toMarkdownChecklistStatus(input.status) : undefined;

      const applyPatchToSidecar = (targetId: string, patch: SidecarPatchInput) => {
        if (patch.verificationEvidence !== undefined && patch.verificationEvidence.length > 0) {
          explicitEvidenceItemIds.add(targetId);
        }
        const metaResult = buildSidecarMetaFromPatch(nextSidecar.get(targetId), patch);
        if (!metaResult.ok) return metaResult;
        if (metaResult.meta !== undefined) nextSidecar.set(targetId, metaResult.meta);
        else nextSidecar.delete(targetId);
        return null;
      };

      const failFromMetaError = (metaError: {
        readonly error: string;
        readonly code?: "invalid_request" | undefined;
      }) =>
        metaError.code === "invalid_request"
          ? new OrchestratorMcpFailure({ code: "invalid_request", message: metaError.error })
          : new ScratchpadValidationError({ message: metaError.error });

      if (input.action === "add_item") {
        if (input.text === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass 'text' when calling ec_checklist with action 'add_item'.",
          });
        }
        const added = addChecklistItem(existing.checklist, {
          ...input,
          id: undefined,
          text: input.text,
          status: mdStatus,
          claim: input.claim ?? undefined,
        });
        if (!added.ok) return yield* new ScratchpadValidationError({ message: added.error });
        nextChecklist = added.items;
        const created = added.items[added.items.length - 1];
        if (created !== undefined) {
          const metaError = applyPatchToSidecar(created.id, input);
          if (metaError !== null) return yield* failFromMetaError(metaError);
        }
      } else if (input.action === "update_item") {
        if (input.id === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass exact 'id' when calling ec_checklist with action 'update_item'.",
          });
        }
        const patched = patchChecklistItem(existing.checklist, {
          ...input,
          id: input.id,
          status: mdStatus,
        });
        if (!patched.ok) return yield* new ScratchpadValidationError({ message: patched.error });
        nextChecklist = patched.items;
        const metaError = applyPatchToSidecar(input.id.trim(), input);
        if (metaError !== null) return yield* failFromMetaError(metaError);
      } else if (input.action === "reassign_item") {
        if (input.id === undefined || input.id.trim().length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass exact 'id' when calling ec_checklist with action 'reassign_item'.",
          });
        }
        const targetId = input.id.trim();
        const existingRich = previousMerged.find((candidate) => candidate.id === targetId);
        if (existingRich === undefined) {
          return yield* new ScratchpadValidationError({
            message: `No checklist item matched '${targetId}'. Call ec_checklist with action 'read' to inspect item ids.`,
          });
        }
        if (existingRich.status === "completed") {
          return yield* new ScratchpadValidationError({
            message: `Cannot reassign completed checklist item '${targetId}'.`,
          });
        }
        const patched = patchChecklistItem(existing.checklist, {
          id: targetId,
          status: "pending",
          claim: null,
          ...(input.owner !== undefined ? { owner: input.owner } : {}),
        });
        if (!patched.ok) return yield* new ScratchpadValidationError({ message: patched.error });
        nextChecklist = patched.items;
        const prevMeta = nextSidecar.get(targetId);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const nextOwner =
          input.owner !== undefined ? input.owner.trim() || undefined : existingRich.owner;
        const trimmedReason = input.reason?.trim();
        const record: ChecklistReassignmentRecord = {
          ...(existingRich.owner !== undefined ? { previousOwner: existingRich.owner } : {}),
          ...(nextOwner !== undefined ? { newOwner: nextOwner } : {}),
          previousStatus: existingRich.status,
          ...(trimmedReason && trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
          reassignedAt: nowIso,
        };
        nextSidecar.set(targetId, {
          ...(prevMeta?.circuitBreakerTripped === true ? { status: "blocked" as const } : {}),
          ...(prevMeta?.parentId !== undefined ? { parentId: prevMeta.parentId } : {}),
          ...(prevMeta?.discoveredFromId !== undefined
            ? { discoveredFromId: prevMeta.discoveredFromId }
            : {}),
          ...(prevMeta?.failureReason !== undefined
            ? { failureReason: prevMeta.failureReason }
            : {}),
          ...(prevMeta?.verificationEvidence !== undefined &&
          prevMeta.verificationEvidence.length > 0
            ? { verificationEvidence: prevMeta.verificationEvidence }
            : {}),
          ...(prevMeta?.verificationRetryCount !== undefined
            ? { verificationRetryCount: prevMeta.verificationRetryCount }
            : {}),
          ...(prevMeta?.consecutiveSameRootErrorCount !== undefined
            ? { consecutiveSameRootErrorCount: prevMeta.consecutiveSameRootErrorCount }
            : {}),
          ...(prevMeta?.lastRootErrorSignature !== undefined
            ? { lastRootErrorSignature: prevMeta.lastRootErrorSignature }
            : {}),
          ...(prevMeta?.circuitBreakerTripped !== undefined
            ? { circuitBreakerTripped: prevMeta.circuitBreakerTripped }
            : {}),
          ...(prevMeta?.circuitBreakerSummary !== undefined
            ? { circuitBreakerSummary: prevMeta.circuitBreakerSummary }
            : {}),
          ...(prevMeta?.lessonDistillationStatus !== undefined
            ? { lessonDistillationStatus: prevMeta.lessonDistillationStatus }
            : {}),
          ...(prevMeta?.lessonDistillationWaiverReason !== undefined
            ? { lessonDistillationWaiverReason: prevMeta.lessonDistillationWaiverReason }
            : {}),
          ...(prevMeta?.distilledLessonId !== undefined
            ? { distilledLessonId: prevMeta.distilledLessonId }
            : {}),
          ...(prevMeta?.capExtensions !== undefined
            ? { capExtensions: prevMeta.capExtensions }
            : {}),
          reassignmentHistory: [...(prevMeta?.reassignmentHistory ?? []), record].slice(-20),
        });
      } else if (input.action === "remove_item") {
        if (input.id === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass exact 'id' when calling ec_checklist with action 'remove_item'.",
          });
        }
        const removed = removeChecklistItem(existing.checklist, input.id);
        if (!removed.ok) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: removed.error,
          });
        }
        nextChecklist = removed.items;
        nextSidecar.delete(input.id.trim());
      } else if (input.action === "set") {
        const built = buildItemsWithStableIds(input.items ?? [], input.reason);
        if (!built.ok) return yield* failFromMetaError(built);
        nextChecklist = built.items;
        nextSidecar.clear();
        for (const [id, meta] of built.sidecar) {
          nextSidecar.set(id, meta);
          if (meta.verificationEvidence !== undefined && meta.verificationEvidence.length > 0) {
            explicitEvidenceItemIds.add(id);
          }
        }
        for (const { id } of built.items) {
          const previous = sidecar.meta.get(id);
          if (previous === undefined) continue;
          const submitted = nextSidecar.get(id);
          nextSidecar.set(id, {
            ...submitted,
            ...(previous.capExtensions !== undefined
              ? { capExtensions: previous.capExtensions }
              : {}),
            reassignmentHistory: previous.reassignmentHistory,
            verificationRetryCount: previous.verificationRetryCount,
            consecutiveSameRootErrorCount: previous.consecutiveSameRootErrorCount,
            lastRootErrorSignature: previous.lastRootErrorSignature,
            circuitBreakerTripped: previous.circuitBreakerTripped,
            circuitBreakerSummary: previous.circuitBreakerSummary,
            verificationEvidence: mergeVerificationEvidence(
              previous.verificationEvidence,
              submitted?.verificationEvidence,
            ),
            lessonDistillationStatus:
              submitted?.lessonDistillationStatus ?? previous.lessonDistillationStatus,
            lessonDistillationWaiverReason:
              submitted?.lessonDistillationStatus === undefined
                ? previous.lessonDistillationWaiverReason
                : submitted.lessonDistillationWaiverReason,
            distilledLessonId: submitted?.distilledLessonId ?? previous.distilledLessonId,
          });
        }
      } else if (input.action === "add") {
        const itemInputs = input.items ?? [];
        const addedInputs: Array<TeamChecklistItemInput> =
          itemInputs.length > 0
            ? [...itemInputs]
            : input.text !== undefined && input.text.trim().length > 0
              ? [{ ...input, id: undefined, text: input.text, claim: input.claim ?? undefined }]
              : [];
        if (addedInputs.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass 'items' or 'text' when calling ec_checklist with action 'add'.",
          });
        }
        let working = existing.checklist;
        for (const itemInput of addedInputs) {
          const added = addChecklistItem(working, {
            ...itemInput,
            status:
              itemInput.status !== undefined
                ? toMarkdownChecklistStatus(itemInput.status)
                : undefined,
          });
          if (!added.ok) return yield* new ScratchpadValidationError({ message: added.error });
          working = added.items;
          const created = working[working.length - 1];
          if (created !== undefined) {
            const metaError = applyPatchToSidecar(created.id, {
              ...itemInput,
              reason: input.reason,
            });
            if (metaError !== null) {
              return yield* failFromMetaError(metaError);
            }
          }
        }
        nextChecklist = working;
      } else if (input.action === "update") {
        const updated = updateChecklistItem(existing.checklist, { ...input, status: mdStatus });
        if (!updated.matched) {
          return yield* new ScratchpadValidationError({
            message:
              updated.error ??
              `No checklist item matched '${input.id ?? input.text ?? ""}'. Call ec_checklist with action 'read' to inspect item ids.`,
          });
        }
        nextChecklist = updated.items;
        const matchedItem =
          input.id !== undefined && input.id.trim().length > 0
            ? updated.items.find((candidate) => candidate.id === input.id!.trim())
            : updated.items.find(
                (candidate, index) =>
                  candidate !== existing.checklist[index] ||
                  (input.text !== undefined &&
                    candidate.text.toLowerCase() === input.text.trim().toLowerCase()),
              );
        if (matchedItem !== undefined) {
          const metaError = applyPatchToSidecar(matchedItem.id, input);
          if (metaError !== null) {
            return yield* failFromMetaError(metaError);
          }
        }
      } else if (input.action === "clear") {
        nextChecklist =
          input.onlyCompleted === true
            ? existing.checklist.filter((item) => item.status !== "completed")
            : [];
      }

      const survivingIds = new Set(nextChecklist.map((item) => item.id));
      for (const id of nextSidecar.keys()) {
        if (!survivingIds.has(id)) nextSidecar.delete(id);
      }

      const prevById = new Map(previousMerged.map((item) => [item.id, item]));
      if (input.action === "set" || input.action === "update_item" || input.action === "update") {
        for (const item of nextChecklist) {
          const prev = prevById.get(item.id);
          if (prev?.circuitBreakerTripped !== true) continue;
          const currentMeta = nextSidecar.get(item.id);
          if (!didRevisePlannerSpec(prev, item)) {
            if (input.action === "set") {
              nextSidecar.set(item.id, { ...currentMeta, status: "blocked" });
            }
            continue;
          }
          const resetStatus =
            input.action !== "set" &&
            input.status === undefined &&
            currentMeta?.status === "blocked" &&
            currentMeta.blockedReason === undefined
              ? undefined
              : currentMeta?.status;
          const {
            circuitBreakerSummary: _droppedSummary,
            status: _droppedStatus,
            ...restMeta
          } = currentMeta ?? {};
          nextSidecar.set(item.id, {
            ...restMeta,
            ...(resetStatus !== undefined ? { status: resetStatus } : {}),
            circuitBreakerTripped: false,
            consecutiveSameRootErrorCount: 0,
          });
        }
      }

      let mergedNext = mergeChecklistWithSidecar(nextChecklist, nextSidecar);
      const newlyCompletedIds = mergedNext
        .filter((item) => {
          if (item.status !== "completed") return false;
          const prev = prevById.get(item.id);
          return prev === undefined || prev.status !== "completed";
        })
        .map((item) => item.id);
      if (yield* linkMatchingCompletionReceipts(scope, newlyCompletedIds, nextSidecar)) {
        mergedNext = mergeChecklistWithSidecar(nextChecklist, nextSidecar);
      }

      const validationError = validateChecklistItems(nextChecklist);
      if (validationError !== null) {
        return yield* new ScratchpadValidationError({ message: validationError });
      }
      const extendedValidationError = validateExtendedChecklistDagAndGates({
        nextItems: mergedNext,
        previousItems: previousMerged,
        action: input.action,
        requireEvidence:
          input.requireVerificationEvidence === true || input.enforceEvidenceGate === true,
        explicitEvidenceItemIds,
        reason: input.reason,
      });
      if (extendedValidationError !== null) {
        return yield* new ScratchpadValidationError({ message: extendedValidationError });
      }

      const content = serializeScratchpad({ checklist: nextChecklist, notes: existing.rawNotes });
      if (!verifyChecklistRoundTrip(content, nextChecklist)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Checklist serialization round-trip verification failed; aborted write.",
        });
      }

      const nextMetaRaw = encodeChecklistMetaJson(nextSidecar);
      if (nextMetaRaw !== sidecar.raw) {
        yield* publishTeamFile(scope.dir, sidecar.metaPath, nextMetaRaw);
      }

      return {
        nextContent: !current.exists || content !== current.raw ? content : undefined,
        result: buildChecklistResult(scope.checklistPath, content, mergedNext, nextMetaRaw),
      };
    }),
  );
});

interface RecordChecklistVerificationAttemptInput {
  readonly id: string;
  readonly passed: boolean;
  readonly rootErrorSignature?: string | undefined;
  readonly evidence?: VerificationEvidence | undefined;
}

interface RecordChecklistVerificationAttemptResult {
  readonly revision: string;
  readonly item: TeamScratchpadChecklistItem;
  readonly circuitBreakerTripped: boolean;
  readonly circuitBreakerJustTripped: boolean;
}

export const recordChecklistVerificationAttempt = Effect.fn(
  "TeamScratchpadStore.recordChecklistVerificationAttempt",
)(function* (
  scope: TeamScratchpadScope,
  input: RecordChecklistVerificationAttemptInput,
): Effect.fn.Return<
  RecordChecklistVerificationAttemptResult,
  OrchestratorMcpFailure,
  FileSystem.FileSystem | Path.Path
> {
  const targetId = input.id.trim();
  if (targetId.length === 0) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass a non-empty checklist item 'id' when recording a verification attempt.",
    });
  }
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const existing = parseScratchpad(current.raw);
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const mergedExisting = mergeChecklistWithSidecar(existing.checklist, sidecar.meta);
      const existingItem = existing.checklist.find((candidate) => candidate.id === targetId);
      const existingRich = mergedExisting.find((candidate) => candidate.id === targetId);
      if (existingItem === undefined || existingRich === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No checklist item matched '${targetId}'.`,
        });
      }

      const prevMeta = sidecar.meta.get(targetId);
      let verificationEvidence = prevMeta?.verificationEvidence;
      if (input.evidence !== undefined) {
        const decodedEvidence = decodeVerificationEvidenceOption(input.evidence);
        if (Option.isNone(decodedEvidence)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Invalid verificationEvidence entry on verification attempt.",
          });
        }
        verificationEvidence = mergeVerificationEvidence(verificationEvidence, [
          decodedEvidence.value,
        ]);
      }

      const prevRetryCount = prevMeta?.verificationRetryCount ?? 0;
      const prevStreak = prevMeta?.consecutiveSameRootErrorCount ?? 0;
      const prevSignature = prevMeta?.lastRootErrorSignature;
      const wasTripped = prevMeta?.circuitBreakerTripped === true;
      const prevDistillation = prevMeta?.lessonDistillationStatus;

      let nextRetryCount = prevRetryCount;
      let nextStreak = prevStreak;
      let nextSignature = prevSignature;
      let nextTripped = wasTripped;
      let nextSummary = prevMeta?.circuitBreakerSummary;
      let nextDistillation = prevDistillation;
      let circuitBreakerJustTripped = false;

      if (input.passed) {
        nextStreak = 0;
      } else {
        nextRetryCount = prevRetryCount + 1;
        const normalizedSignature = normalizeRootErrorSignature(input.rootErrorSignature ?? "");
        if (normalizedSignature.length > 0) {
          nextStreak =
            prevSignature !== undefined && normalizedSignature === prevSignature
              ? prevStreak + 1
              : 1;
          nextSignature = normalizedSignature;
        } else {
          nextStreak = 0;
          nextSignature = undefined;
        }
        if (
          nextRetryCount > 1 &&
          prevDistillation !== "distilled" &&
          !(
            prevDistillation === "waived_non_constraint" &&
            Boolean(prevMeta?.lessonDistillationWaiverReason?.trim())
          )
        ) {
          nextDistillation = "required";
        }
        if (nextStreak >= CIRCUIT_BREAKER_ERROR_STREAK_THRESHOLD) {
          circuitBreakerJustTripped = !wasTripped;
          nextTripped = true;
          nextSummary = buildCircuitBreakerSummary({
            itemId: targetId,
            rootErrorSignature: nextSignature ?? "unknown root error",
            consecutiveCount: nextStreak,
            files: existingRich.files,
            baseSha: existingRich.baseSha,
          });
        }
      }

      let nextChecklist = existing.checklist;
      if (nextTripped && (existingItem.status !== "pending" || existingItem.claim !== undefined)) {
        const patched = patchChecklistItem(existing.checklist, {
          id: targetId,
          status: "pending",
          claim: null,
        });
        if (!patched.ok) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: patched.error,
          });
        }
        nextChecklist = patched.items;
      }

      const nextSidecar = new Map<string, ChecklistItemSidecarMeta>(sidecar.meta);
      const nextStatus = nextTripped ? ("blocked" as const) : prevMeta?.status;
      const nextMeta: ChecklistItemSidecarMeta = {
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(prevMeta?.parentId !== undefined ? { parentId: prevMeta.parentId } : {}),
        ...(prevMeta?.discoveredFromId !== undefined
          ? { discoveredFromId: prevMeta.discoveredFromId }
          : {}),
        ...(prevMeta?.blockedReason !== undefined ? { blockedReason: prevMeta.blockedReason } : {}),
        ...(prevMeta?.failureReason !== undefined ? { failureReason: prevMeta.failureReason } : {}),
        ...(verificationEvidence !== undefined && verificationEvidence.length > 0
          ? { verificationEvidence }
          : {}),
        ...(prevMeta?.reassignmentHistory !== undefined && prevMeta.reassignmentHistory.length > 0
          ? { reassignmentHistory: prevMeta.reassignmentHistory }
          : {}),
        ...(prevMeta?.capExtensions !== undefined ? { capExtensions: prevMeta.capExtensions } : {}),
        verificationRetryCount: nextRetryCount,
        consecutiveSameRootErrorCount: nextStreak,
        ...(nextSignature !== undefined ? { lastRootErrorSignature: nextSignature } : {}),
        ...(nextTripped
          ? { circuitBreakerTripped: true }
          : prevMeta?.circuitBreakerTripped !== undefined
            ? { circuitBreakerTripped: prevMeta.circuitBreakerTripped }
            : {}),
        ...(nextSummary !== undefined ? { circuitBreakerSummary: nextSummary } : {}),
        ...(nextDistillation !== undefined ? { lessonDistillationStatus: nextDistillation } : {}),
        ...(nextDistillation === "waived_non_constraint" &&
        prevMeta?.lessonDistillationWaiverReason !== undefined
          ? { lessonDistillationWaiverReason: prevMeta.lessonDistillationWaiverReason }
          : {}),
        ...(prevMeta?.distilledLessonId !== undefined
          ? { distilledLessonId: prevMeta.distilledLessonId }
          : {}),
      };
      nextSidecar.set(targetId, nextMeta);

      const content =
        nextChecklist === existing.checklist
          ? current.raw
          : serializeScratchpad({ checklist: nextChecklist, notes: existing.rawNotes });
      if (
        nextChecklist !== existing.checklist &&
        !verifyChecklistRoundTrip(content, nextChecklist)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Checklist serialization round-trip verification failed; aborted write.",
        });
      }

      const nextMetaRaw = encodeChecklistMetaJson(nextSidecar);
      if (nextMetaRaw !== sidecar.raw) {
        yield* publishTeamFile(scope.dir, sidecar.metaPath, nextMetaRaw);
      }

      const mergedNext = mergeChecklistWithSidecar(nextChecklist, nextSidecar);
      const updatedItem = mergedNext.find((candidate) => candidate.id === targetId)!;
      return {
        nextContent: !current.exists || content !== current.raw ? content : undefined,
        result: {
          revision: checklistRevision(content, nextMetaRaw),
          item: updatedItem,
          circuitBreakerTripped: nextTripped,
          circuitBreakerJustTripped,
        },
      };
    }),
  );
});

interface ReassignChecklistItemInput {
  readonly id: string;
  readonly owner?: string | undefined;
  readonly reason?: string | undefined;
  readonly expectedRevision?: string | undefined;
}

export const reassignChecklistItem = Effect.fn("TeamScratchpadStore.reassignChecklistItem")(
  function* (scope: TeamScratchpadScope, input: ReassignChecklistItemInput) {
    return yield* mutateTeamChecklist(scope, {
      action: "reassign_item",
      id: input.id,
      owner: input.owner,
      reason: input.reason,
      expectedRevision: input.expectedRevision,
    });
  },
);

export const claimChecklistItemForDelegation = Effect.fn(
  "TeamScratchpadStore.claimChecklistItemForDelegation",
)(function* (
  scope: TeamScratchpadScope,
  input: {
    readonly id: string;
    readonly claimToken: string;
    readonly expectedPreviousClaimToken?: string | undefined;
    readonly repairOnly?: boolean | undefined;
  },
) {
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const existing = parseScratchpad(current.raw);
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const mergedExisting = mergeChecklistWithSidecar(existing.checklist, sidecar.meta);
      const item = mergedExisting.find((candidate) => candidate.id === input.id);
      if (item === undefined) {
        if (input.repairOnly) {
          return {
            result: buildChecklistResult(
              scope.checklistPath,
              current.raw,
              mergedExisting,
              sidecar.raw,
            ),
          };
        }
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Checklist item ${input.id} does not exist.`,
        });
      }
      if (item.circuitBreakerTripped === true) {
        if (input.repairOnly) {
          return {
            result: buildChecklistResult(
              scope.checklistPath,
              current.raw,
              mergedExisting,
              sidecar.raw,
            ),
          };
        }
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Checklist item ${input.id} has its circuit breaker tripped and must have its spec revised by Planner before claiming.`,
        });
      }
      if (item.status === "in_progress" && item.claim === input.claimToken) {
        return {
          result: buildChecklistResult(
            scope.checklistPath,
            current.raw,
            mergedExisting,
            sidecar.raw,
          ),
        };
      }
      const canTransferClaim =
        !input.repairOnly &&
        input.expectedPreviousClaimToken !== undefined &&
        item.status === "in_progress" &&
        item.claim === input.expectedPreviousClaimToken;
      if (input.repairOnly) {
        if (item.status !== "pending" || item.claim !== undefined) {
          return {
            result: buildChecklistResult(
              scope.checklistPath,
              current.raw,
              mergedExisting,
              sidecar.raw,
            ),
          };
        }
      } else if (item.status !== "pending" && !canTransferClaim) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            item.status === "completed"
              ? `Checklist item ${input.id} is already completed.`
              : item.status === "blocked" || item.status === "failed"
                ? `Checklist item ${input.id} is ${item.status} and must be reassigned or reset to pending first.`
                : `Checklist item ${input.id} is already in progress.`,
        });
      }
      const patched = patchChecklistItem(existing.checklist, {
        id: input.id,
        status: "in_progress",
        claim: input.claimToken,
      });
      if (!patched.ok) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: patched.error,
        });
      }
      const content = serializeScratchpad({
        checklist: patched.items,
        notes: existing.rawNotes,
      });
      if (!verifyChecklistRoundTrip(content, patched.items)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Checklist serialization round-trip verification failed; aborted write.",
        });
      }
      const mergedNext = mergeChecklistWithSidecar(patched.items, sidecar.meta);
      return {
        nextContent: content,
        result: buildChecklistResult(scope.checklistPath, content, mergedNext, sidecar.raw),
      };
    }),
  );
});

export const releaseChecklistItemClaim = Effect.fn("TeamScratchpadStore.releaseChecklistItemClaim")(
  function* (
    scope: TeamScratchpadScope,
    input: {
      readonly id: string;
      readonly claimToken: string;
    },
  ) {
    return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
      Effect.gen(function* () {
        const existing = parseScratchpad(current.raw);
        const sidecar = yield* readChecklistSidecar(scope);
        const mergedExisting = mergeChecklistWithSidecar(existing.checklist, sidecar.meta);
        const item = existing.checklist.find((candidate) => candidate.id === input.id);
        if (
          item === undefined ||
          item.status !== "in_progress" ||
          item.claim !== input.claimToken
        ) {
          return {
            result: buildChecklistResult(
              scope.checklistPath,
              current.raw,
              mergedExisting,
              sidecar.raw,
            ),
          };
        }
        const patched = patchChecklistItem(existing.checklist, {
          id: input.id,
          status: "pending",
          claim: null,
        });
        if (!patched.ok) {
          return {
            result: buildChecklistResult(
              scope.checklistPath,
              current.raw,
              mergedExisting,
              sidecar.raw,
            ),
          };
        }
        const content = serializeScratchpad({
          checklist: patched.items,
          notes: existing.rawNotes,
        });
        if (!verifyChecklistRoundTrip(content, patched.items)) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Checklist serialization round-trip verification failed; aborted write.",
          });
        }
        const mergedNext = mergeChecklistWithSidecar(patched.items, sidecar.meta);
        return {
          nextContent: content,
          result: buildChecklistResult(scope.checklistPath, content, mergedNext, sidecar.raw),
        };
      }),
    );
  },
);

interface IndexedScratchpadEntry {
  readonly id: string;
  readonly timestamp?: string | undefined;
  readonly timestampMs?: number | undefined;
  readonly author?: string | undefined;
  readonly heading?: string | undefined;
  readonly text: string;
  readonly body: string;
  readonly idempotencyKey?: string | undefined;
  readonly metadata: ScratchpadEntryMetadata;
  readonly supersededById?: string | undefined;
  readonly updatedAt?: string | undefined;
}

interface TeamScratchpadIndexFile {
  readonly version: 1;
  readonly entries: ReadonlyArray<IndexedScratchpadEntry>;
  readonly adaptiveDecision?: AdaptiveExecutionDecision | undefined;
  readonly modeTransitions?: ReadonlyArray<ExecutionModeTransition> | undefined;
  readonly telemetry?: ExecutionTelemetrySnapshot | undefined;
}

const EMPTY_SCRATCHPAD_INDEX: TeamScratchpadIndexFile = {
  version: 1,
  entries: [],
};

const decodeScratchpadEntryMetadataOption = Schema.decodeUnknownOption(ScratchpadEntryMetadata);
const decodeAdaptiveExecutionDecisionOption = Schema.decodeUnknownOption(AdaptiveExecutionDecision);
const decodeExecutionModeTransitionOption = Schema.decodeUnknownOption(ExecutionModeTransition);
const decodeExecutionTelemetrySnapshotOption = Schema.decodeUnknownOption(
  ExecutionTelemetrySnapshot,
);

const THINKING_BLOCK_REGEX = /<(thinking|thought)\b[^>]*>[\s\S]*?<\/\1>/giu;
const EXCESS_BLANK_LINES_REGEX = /\n{3,}/gu;

function stripPrivateThinkingBlocks(raw: string): string {
  if (!/<(?:thinking|thought)\b/iu.test(raw)) return raw;
  return raw.replace(THINKING_BLOCK_REGEX, "").replace(EXCESS_BLANK_LINES_REGEX, "\n\n").trim();
}

const MAX_SCRATCHPAD_RAW_LOG_LINES = 49;
const SCRATCHPAD_RAW_LOG_TRUNCATION_MARKER =
  "[... raw log truncated at 49 lines (<50 line protocol cap) ...]";
const FENCE_OPEN_REGEX = /^\s*(`{3,}|~{3,})/;
const MARKDOWN_HEADING_REGEX = /^\s{0,3}#{1,6}\s/;
const MARKDOWN_LIST_ITEM_REGEX = /^\s{0,3}(?:[-*+]\s|\d+[.)]\s)/;
const RAW_LOG_START_PATTERNS: ReadonlyArray<RegExp> = [
  ANSI_ESCAPE_REGEX,
  /^\s*at\s+\S+/u,
  /^(?:[A-Z][A-Za-z0-9_]*Error|AssertionError|Error|Exception|FAIL|PASS|ERROR|WARN|WARNING|INFO|DEBUG|TRACE|FATAL|PANIC)(?:[:\s[(]|$)/u,
  /^\s*(?:Caused by:|Traceback \(most recent call last\):|File ".*", line \d+|thread '.*' panicked at|stack backtrace:|-->\s+\S+:\d+|(?:error|warning|note|help)(?:\[[A-Z0-9]+\])?:)/iu,
  /^\s*\d+:\s+(?:0x[0-9a-f]+|.+::)/iu,
  /^\s*(?:\[\d{2,4}[-/:]\d{2}[^\]]*\]|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2}(?:\.\d+)?)\b/u,
  /^\s*\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL|LOG|STDERR|STDOUT|FAIL|PASS|RUN|TEST)\]/iu,
  /^\s*(?:[A-Za-z]:)?[^\s:]+\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?|\(\d+,\d+\))/u,
  /^\s*(?:stdout|stderr)\s*\|/u,
  /^\s*(?:✓|✗|×|❯|⎯{3,}|─{3,}|={5,}|-{5,})/u,
  /^\s*(?:\$\s+|PS [A-Za-z]:\\|C:\\[^>]*>|npm (?:ERR!|WARN|notice)|ERR_PNPM_|VITEST|RUN\s+v\d|Test Files\s+\d|Tests\s+\d|Compiling |Finished |Running )/u,
];
const RAW_LOG_CONTINUATION_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:\t|  +)\S/u,
  /^\s*\d*\s*\|/u,
  /^(?:Expected|Received|Actual|Diff)\b/u,
  /^[+-]\s/u,
];

function isRawLogStartLine(line: string): boolean {
  if (
    line.trim().length === 0 ||
    line.trim() === SCRATCHPAD_RAW_LOG_TRUNCATION_MARKER ||
    MARKDOWN_HEADING_REGEX.test(line) ||
    MARKDOWN_LIST_ITEM_REGEX.test(line)
  ) {
    return false;
  }
  return RAW_LOG_START_PATTERNS.some((pattern) => pattern.test(line));
}

function isRawLogContinuationLine(line: string): boolean {
  if (
    line.trim().length === 0 ||
    line.trim() === SCRATCHPAD_RAW_LOG_TRUNCATION_MARKER ||
    FENCE_OPEN_REGEX.test(line) ||
    MARKDOWN_HEADING_REGEX.test(line) ||
    MARKDOWN_LIST_ITEM_REGEX.test(line)
  ) {
    return false;
  }
  return (
    RAW_LOG_START_PATTERNS.some((pattern) => pattern.test(line)) ||
    RAW_LOG_CONTINUATION_PATTERNS.some((pattern) => pattern.test(line))
  );
}

function truncateScratchpadRawLogs(raw: string): string {
  const lines = raw.split(/\r?\n/u);
  if (lines.length <= MAX_SCRATCHPAD_RAW_LOG_LINES) return raw;

  const output: Array<string> = [];
  let didTruncate = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const fenceMatch = FENCE_OPEN_REGEX.exec(line);
    if (fenceMatch !== null) {
      const fenceToken = fenceMatch[1]!;
      const fenceChar = fenceToken[0]!;
      const closeRegex = new RegExp(`^\\s*${fenceChar}{${fenceToken.length},}\\s*$`);
      const interior: Array<string> = [];
      let closed = false;
      let closingLine = "";
      i += 1;
      while (i < lines.length) {
        const current = lines[i]!;
        if (closeRegex.test(current)) {
          closed = true;
          closingLine = current;
          i += 1;
          break;
        }
        interior.push(current);
        i += 1;
      }
      output.push(line);
      const alreadyTruncated =
        interior.length === MAX_SCRATCHPAD_RAW_LOG_LINES + 1 &&
        interior[MAX_SCRATCHPAD_RAW_LOG_LINES] === SCRATCHPAD_RAW_LOG_TRUNCATION_MARKER;
      if (interior.length > MAX_SCRATCHPAD_RAW_LOG_LINES && !alreadyTruncated) {
        didTruncate = true;
        output.push(...interior.slice(0, MAX_SCRATCHPAD_RAW_LOG_LINES));
        output.push(SCRATCHPAD_RAW_LOG_TRUNCATION_MARKER);
      } else {
        output.push(...interior);
      }
      if (closed) output.push(closingLine);
      continue;
    }

    if (isRawLogStartLine(line)) {
      const block: Array<string> = [line];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i]!;
        if (isRawLogContinuationLine(candidate)) {
          block.push(candidate);
          i += 1;
          continue;
        }
        if (
          candidate.trim().length === 0 &&
          i + 1 < lines.length &&
          isRawLogContinuationLine(lines[i + 1]!)
        ) {
          block.push(candidate);
          i += 1;
          continue;
        }
        break;
      }
      if (block.length > MAX_SCRATCHPAD_RAW_LOG_LINES) {
        didTruncate = true;
        output.push(...block.slice(0, MAX_SCRATCHPAD_RAW_LOG_LINES));
        output.push(SCRATCHPAD_RAW_LOG_TRUNCATION_MARKER);
      } else {
        output.push(...block);
      }
      continue;
    }

    output.push(line);
    i += 1;
  }

  return didTruncate ? output.join("\n") : raw;
}

function sha256Hex(value: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function normalizeNoteForDedup(body: string, heading?: string | undefined): string {
  const normalizedBody = body.replace(/\r\n/gu, "\n").replace(/\s+/gu, " ").trim().toLowerCase();
  const normalizedHeading = heading?.replace(/\s+/gu, " ").trim().toLowerCase();
  return normalizedHeading !== undefined && normalizedHeading.length > 0
    ? `${normalizedHeading}\n${normalizedBody}`
    : normalizedBody;
}

function scratchpadIndexPath(scope: TeamScratchpadScope, path: Path.Path): string {
  return path.join(scope.dir, TEAM_SCRATCHPAD_INDEX_FILE_NAME);
}

function generateScratchpadEntryId(
  existing: ReadonlyArray<IndexedScratchpadEntry>,
  seed: string,
): string {
  const usedIds = new Set(existing.map((entry) => entry.id));
  for (let salt = 0; salt < 64; salt += 1) {
    const candidate = `note_${sha256Hex(`${seed}:${salt}`).slice(0, 12)}`;
    if (!usedIds.has(candidate)) return candidate;
  }
  return `note_${existing.length + 1}`;
}

function normalizeStringList(
  values: ReadonlyArray<string> | undefined,
  maxItems: number,
  maxLength: number,
): ReadonlyArray<string> | undefined {
  if (values === undefined) return undefined;
  const out: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > maxLength) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

function decodeScratchpadIndexJson(raw: string): TeamScratchpadIndexFile {
  if (raw.trim().length === 0) return EMPTY_SCRATCHPAD_INDEX;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_SCRATCHPAD_INDEX;
  }
  if (typeof parsed !== "object" || parsed === null) return EMPTY_SCRATCHPAD_INDEX;
  const obj = parsed as Record<string, unknown>;
  const entries: Array<IndexedScratchpadEntry> = [];
  if (Array.isArray(obj.entries)) {
    for (const candidate of obj.entries) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const rec = candidate as Record<string, unknown>;
      if (typeof rec.id !== "string" || typeof rec.text !== "string") continue;
      const metaOption = decodeScratchpadEntryMetadataOption(rec.metadata);
      if (Option.isNone(metaOption)) continue;
      entries.push({
        id: rec.id,
        ...(typeof rec.timestamp === "string" ? { timestamp: rec.timestamp } : {}),
        ...(typeof rec.timestampMs === "number" && Number.isFinite(rec.timestampMs)
          ? { timestampMs: rec.timestampMs }
          : {}),
        ...(typeof rec.author === "string" ? { author: rec.author } : {}),
        ...(typeof rec.heading === "string" ? { heading: rec.heading } : {}),
        text: rec.text,
        body: typeof rec.body === "string" ? rec.body : rec.text,
        ...(typeof rec.idempotencyKey === "string" ? { idempotencyKey: rec.idempotencyKey } : {}),
        metadata: metaOption.value,
        ...(typeof rec.supersededById === "string" ? { supersededById: rec.supersededById } : {}),
        ...(typeof rec.updatedAt === "string" ? { updatedAt: rec.updatedAt } : {}),
      });
    }
  }
  const adaptiveDecisionOption =
    obj.adaptiveDecision !== undefined
      ? decodeAdaptiveExecutionDecisionOption(obj.adaptiveDecision)
      : Option.none();
  const telemetryOption =
    obj.telemetry !== undefined
      ? decodeExecutionTelemetrySnapshotOption(obj.telemetry)
      : Option.none();
  let modeTransitions: Array<ExecutionModeTransition> | undefined;
  if (Array.isArray(obj.modeTransitions)) {
    const decoded: Array<ExecutionModeTransition> = [];
    for (const candidate of obj.modeTransitions) {
      const option = decodeExecutionModeTransitionOption(candidate);
      if (Option.isSome(option)) decoded.push(option.value);
    }
    if (decoded.length > 0) {
      modeTransitions = decoded.slice(-MAX_INDEXED_MODE_TRANSITIONS);
    }
  }
  return {
    version: 1,
    entries: entries.slice(-MAX_INDEXED_SCRATCHPAD_ENTRIES),
    ...(Option.isSome(adaptiveDecisionOption)
      ? { adaptiveDecision: adaptiveDecisionOption.value }
      : {}),
    ...(modeTransitions !== undefined ? { modeTransitions } : {}),
    ...(Option.isSome(telemetryOption) ? { telemetry: telemetryOption.value } : {}),
  };
}

function encodeScratchpadIndexJson(index: TeamScratchpadIndexFile): string {
  const hasAdaptiveState =
    index.adaptiveDecision !== undefined ||
    (index.modeTransitions !== undefined && index.modeTransitions.length > 0) ||
    index.telemetry !== undefined;
  if (index.entries.length === 0 && !hasAdaptiveState) return "";

  let entries = index.entries.slice(-MAX_INDEXED_SCRATCHPAD_ENTRIES);
  const modeTransitions =
    index.modeTransitions !== undefined && index.modeTransitions.length > 0
      ? index.modeTransitions.slice(-MAX_INDEXED_MODE_TRANSITIONS)
      : undefined;

  const buildPayload = (candidateEntries: ReadonlyArray<IndexedScratchpadEntry>) =>
    `${JSON.stringify(
      {
        version: 1,
        entries: candidateEntries,
        ...(index.adaptiveDecision !== undefined
          ? { adaptiveDecision: index.adaptiveDecision }
          : {}),
        ...(modeTransitions !== undefined ? { modeTransitions } : {}),
        ...(index.telemetry !== undefined ? { telemetry: index.telemetry } : {}),
      },
      null,
      2,
    )}\n`;

  let serialized = buildPayload(entries);
  while (utf8ByteLength(serialized) > MAX_SCRATCHPAD_INDEX_BYTES && entries.length > 1) {
    const dropIdx = entries.findIndex((entry) => entry.metadata.kind !== "checkpoint");
    entries =
      dropIdx >= 0
        ? [...entries.slice(0, dropIdx), ...entries.slice(dropIdx + 1)]
        : entries.slice(1);
    serialized = buildPayload(entries);
  }
  return serialized;
}

const readScratchpadIndex = Effect.fn("TeamScratchpadStore.readScratchpadIndex")(function* (
  scope: TeamScratchpadScope,
) {
  const path = yield* Path.Path;
  const indexPath = scratchpadIndexPath(scope, path);
  yield* assertConfinedTeamFile(scope.dir, indexPath);
  const file = yield* readScratchpadFile(indexPath).pipe(
    Effect.orElseSucceed(
      () =>
        ({
          exists: false,
          raw: "",
          byteLength: 0,
          revision: "0",
        }) satisfies AuthoritativeScratchpadFile,
    ),
  );
  return {
    indexPath,
    raw: file.raw,
    index: decodeScratchpadIndexJson(file.raw),
  };
});

interface WorkspaceFileHashCacheEntry {
  readonly status: "missing" | "skip" | "too_large" | "ok";
  readonly hash?: string;
}

const hashWorkspaceFileIfExists = Effect.fn("TeamScratchpadStore.hashWorkspaceFileIfExists")(
  function* (resolvedPath: string, cache?: Map<string, WorkspaceFileHashCacheEntry>) {
    const cached = cache?.get(resolvedPath);
    if (cached !== undefined) {
      return cached;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const stat = yield* fileSystem.stat(resolvedPath).pipe(
      Effect.asSome,
      Effect.catch(() => Effect.succeedNone),
    );
    let outcome: WorkspaceFileHashCacheEntry;
    if (Option.isNone(stat)) {
      outcome = { status: "missing" };
    } else if (stat.value.type !== "File") {
      outcome = { status: "skip" };
    } else if (Number(stat.value.size) > MAX_HASHABLE_FILE_BYTES) {
      outcome = { status: "too_large" };
    } else {
      const bytes = yield* fileSystem.readFile(resolvedPath).pipe(
        Effect.asSome,
        Effect.catch(() => Effect.succeedNone),
      );
      outcome = Option.isNone(bytes)
        ? { status: "skip" }
        : { status: "ok", hash: sha256Hex(bytes.value) };
    }
    cache?.set(resolvedPath, outcome);
    return outcome;
  },
);

function resolveEntryFileOnDisk(fileKey: string, root: string | undefined): string | null {
  const trimmed = fileKey.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return null;
  if (isAbsolutePath(trimmed)) return canonicalizeTeamRootPath(trimmed);
  if (root === undefined || root.trim().length === 0) return null;
  return resolveWorkspaceFilePath(trimmed, root);
}

const computeEntryFileHashes = Effect.fn("TeamScratchpadStore.computeEntryFileHashes")(function* (
  root: string | undefined,
  files: ReadonlyArray<string> | undefined,
) {
  if (files === undefined || files.length === 0) return undefined;
  const targets: Array<{ readonly fileKey: string; readonly resolved: string }> = [];
  const uniqueResolved: Array<string> = [];
  const seenResolved = new Set<string>();
  for (const fileKey of files) {
    if (targets.length >= MAX_HASHED_FILES_PER_ENTRY) break;
    const resolved = resolveEntryFileOnDisk(fileKey, root);
    if (resolved === null) continue;
    targets.push({ fileKey, resolved });
    if (!seenResolved.has(resolved)) {
      seenResolved.add(resolved);
      uniqueResolved.push(resolved);
    }
  }
  if (uniqueResolved.length === 0) return undefined;

  const cache = new Map<string, WorkspaceFileHashCacheEntry>();
  yield* Effect.forEach(uniqueResolved, (resolved) => hashWorkspaceFileIfExists(resolved, cache), {
    concurrency: 8,
    discard: true,
  });

  const hashes: Record<string, string> = {};
  let hashedCount = 0;
  for (const target of targets) {
    const outcome = cache.get(target.resolved);
    if (outcome?.status === "ok" && outcome.hash !== undefined) {
      hashes[target.fileKey] = outcome.hash;
      hashedCount += 1;
    }
  }
  return hashedCount > 0 ? hashes : undefined;
});

const evaluateMetadataStaleness = Effect.fn("TeamScratchpadStore.evaluateMetadataStaleness")(
  function* (
    metadata: ScratchpadEntryMetadata,
    supersededById: string | undefined,
    nowMs: number,
    fileHashCache?: Map<string, WorkspaceFileHashCacheEntry>,
  ) {
    const expiresMs =
      metadata.expiresAt !== undefined ? parseUtcIsoTimestamp(metadata.expiresAt) : null;
    if (expiresMs !== null && expiresMs <= nowMs) {
      return {
        expired: true,
        metadata: {
          ...metadata,
          stale: true,
          staleReason: `Expired at ${metadata.expiresAt}`,
        } satisfies ScratchpadEntryMetadata,
      };
    }
    if (supersededById !== undefined) {
      return {
        expired: false,
        metadata: {
          ...metadata,
          stale: true,
          staleReason: metadata.staleReason ?? `Superseded by ${supersededById}`,
        } satisfies ScratchpadEntryMetadata,
      };
    }
    if (metadata.fileHashes !== undefined) {
      const modifiedFiles: Array<string> = [];
      const removedFiles: Array<string> = [];
      for (const [fileKey, expectedHash] of Object.entries(metadata.fileHashes)) {
        const resolved = resolveEntryFileOnDisk(fileKey, metadata.root);
        if (resolved === null) continue;
        const current = yield* hashWorkspaceFileIfExists(resolved, fileHashCache);
        if (current.status === "missing") {
          removedFiles.push(fileKey);
        } else if (
          current.status === "too_large" ||
          (current.status === "ok" && current.hash !== expectedHash)
        ) {
          modifiedFiles.push(fileKey);
        }
      }
      if (modifiedFiles.length > 0 || removedFiles.length > 0) {
        const reasons: Array<string> = [];
        if (modifiedFiles.length > 0) {
          reasons.push(`Referenced file modified: ${modifiedFiles.join(", ")}`);
        }
        if (removedFiles.length > 0) {
          reasons.push(`Referenced file removed: ${removedFiles.join(", ")}`);
        }
        return {
          expired: false,
          metadata: {
            ...metadata,
            stale: true,
            staleReason: reasons.join("; ").slice(0, 500),
          } satisfies ScratchpadEntryMetadata,
        };
      }
    }
    return { expired: false, metadata };
  },
);

function matchesScratchpadRootIsolation(
  metadata: ScratchpadEntryMetadata | undefined,
  queryRootKey: string | undefined,
): boolean {
  if (queryRootKey === undefined) return true;
  if (metadata === undefined) return true;
  if (metadata.scope === "workspace") return true;
  if (metadata.root !== undefined) {
    return (
      normalizeProjectPathForComparison(canonicalizeTeamRootPath(metadata.root)) === queryRootKey
    );
  }
  return metadata.scope !== "project";
}

interface IndexedScratchpadLookup {
  readonly indexed: ReadonlyArray<IndexedScratchpadEntry>;
  readonly byIdempotencyKey: ReadonlyMap<string, ReadonlyArray<number>>;
  readonly byText: ReadonlyMap<string, ReadonlyArray<number>>;
  readonly usedIndices: Set<number>;
}

function createIndexedScratchpadLookup(
  indexed: ReadonlyArray<IndexedScratchpadEntry>,
): IndexedScratchpadLookup {
  const byIdempotencyKey = new Map<string, Array<number>>();
  const byText = new Map<string, Array<number>>();
  for (let i = 0; i < indexed.length; i += 1) {
    const entry = indexed[i]!;
    if (entry.idempotencyKey !== undefined) {
      const bucket = byIdempotencyKey.get(entry.idempotencyKey);
      if (bucket === undefined) byIdempotencyKey.set(entry.idempotencyKey, [i]);
      else bucket.push(i);
    }
    const textBucket = byText.get(entry.text);
    if (textBucket === undefined) byText.set(entry.text, [i]);
    else textBucket.push(i);
  }
  return {
    indexed,
    byIdempotencyKey,
    byText,
    usedIndices: new Set<number>(),
  };
}

function findMatchingIndexedEntry(
  source: ScratchpadNoteEntry,
  lookup: IndexedScratchpadLookup,
): IndexedScratchpadEntry | undefined {
  if (source.idempotencyKey !== undefined) {
    const bucket = lookup.byIdempotencyKey.get(source.idempotencyKey);
    if (bucket !== undefined) {
      for (const idx of bucket) {
        if (!lookup.usedIndices.has(idx)) {
          lookup.usedIndices.add(idx);
          return lookup.indexed[idx];
        }
      }
    }
  }
  const textBucket = lookup.byText.get(source.text);
  if (textBucket === undefined) return undefined;
  for (const idx of textBucket) {
    if (lookup.usedIndices.has(idx)) continue;
    const candidate = lookup.indexed[idx]!;
    if (
      source.timestamp === undefined ||
      candidate.timestamp === undefined ||
      candidate.timestamp === source.timestamp
    ) {
      lookup.usedIndices.add(idx);
      return candidate;
    }
  }
  for (const idx of textBucket) {
    if (!lookup.usedIndices.has(idx)) {
      lookup.usedIndices.add(idx);
      return lookup.indexed[idx];
    }
  }
  return undefined;
}

function tokenizeQuery(text: string): ReadonlyArray<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
  return [...new Set(tokens)];
}

function normalizePathForScoring(filePath: string, root: string | undefined): string {
  const trimmed = filePath.trim().replace(/\\/gu, "/");
  if (root !== undefined && isAbsolutePath(filePath)) {
    const rel = toWorkspaceRelativePosixPath(root, filePath);
    if (rel !== null && rel !== undefined) return rel.toLowerCase();
  }
  return trimmed.replace(/^\.\//u, "").replace(/\/+$/u, "").toLowerCase();
}

function scoreScratchpadEntry(input: {
  readonly text: string;
  readonly heading?: string | undefined;
  readonly metadata: ScratchpadEntryMetadata;
  readonly recencyRank: number;
  readonly totalCandidates: number;
  readonly queryTokens: ReadonlyArray<string>;
  readonly targetFiles: ReadonlyArray<string>;
  readonly queryRoot?: string | undefined;
}): number {
  const { metadata, queryTokens, targetFiles, queryRoot } = input;
  let score = 0;

  switch (metadata.kind) {
    case "verified_fact":
      score += 30;
      break;
    case "decision":
    case "constraint":
      score += 25;
      break;
    case "checkpoint":
    case "unresolved_problem":
    case "failed_approach":
    case "dependency":
      score += 18;
      break;
    case "file_ref":
    case "handoff":
      score += 12;
      break;
    case "note":
      score += 8;
      break;
    case "hypothesis":
      score += 2;
      break;
  }
  if (metadata.verified) score += 20;
  if (metadata.confidence !== undefined) score += metadata.confidence * 10;
  if (metadata.stale === true) score -= 40;

  if (targetFiles.length > 0) {
    const normalizedTargets = targetFiles.map((file) => normalizePathForScoring(file, queryRoot));
    const entryFiles = (metadata.files ?? []).map((file) =>
      normalizePathForScoring(file, metadata.root ?? queryRoot),
    );
    const haystack = input.text.toLowerCase();
    let exactBonus = 0;
    let prefixBonus = 0;
    let mentionBonus = 0;
    for (const target of normalizedTargets) {
      if (target.length === 0) continue;
      let matchedExact = false;
      let matchedPrefix = false;
      for (const entryFile of entryFiles) {
        if (entryFile === target) {
          matchedExact = true;
          break;
        }
        const targetDir = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
        const entryDir = entryFile.includes("/")
          ? entryFile.slice(0, entryFile.lastIndexOf("/"))
          : "";
        if (
          entryFile.startsWith(`${target}/`) ||
          target.startsWith(`${entryFile}/`) ||
          (targetDir.length > 0 && targetDir === entryDir)
        ) {
          matchedPrefix = true;
        }
      }
      if (matchedExact) exactBonus = Math.min(120, exactBonus + 50);
      else if (matchedPrefix) prefixBonus = Math.min(60, prefixBonus + 20);
      else {
        const basename = target.includes("/") ? target.slice(target.lastIndexOf("/") + 1) : target;
        if (basename.length >= 3 && haystack.includes(basename)) {
          mentionBonus = Math.min(30, mentionBonus + 10);
        }
      }
    }
    score += exactBonus + prefixBonus + mentionBonus;
  }

  if (queryTokens.length > 0) {
    const corpus = [
      input.text,
      input.heading ?? "",
      ...(metadata.tags ?? []),
      ...(metadata.files ?? []),
    ]
      .join(" ")
      .toLowerCase();
    let matchedCount = 0;
    for (const token of queryTokens) {
      if (corpus.includes(token)) matchedCount += 1;
    }
    if (matchedCount > 0) {
      score += matchedCount * 15 + (matchedCount / queryTokens.length) * 25;
    }
  }

  if (input.totalCandidates > 1) {
    score += (input.recencyRank / (input.totalCandidates - 1)) * 15;
  } else {
    score += 15;
  }

  return Math.round(score * 100) / 100;
}

interface TeamScratchpadReadInput {
  readonly limit?: number | undefined;
  readonly tail?: number | undefined;
  readonly since?: string | undefined;
  readonly author?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly query?: string | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly root?: string | undefined;
  readonly scope?: ScratchpadScope | undefined;
  readonly kind?: ScratchpadEntryKind | undefined;
  readonly verifiedOnly?: boolean | undefined;
  readonly includeStale?: boolean | undefined;
  readonly excludeHypotheses?: boolean | undefined;
}

interface TeamScratchpadReadResult {
  readonly path: string;
  readonly byteLength: number;
  readonly revision: string;
  readonly exists: boolean;
  readonly notes: string;
  readonly truncated: boolean;
  readonly checklist: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly entries?: ReadonlyArray<OrchestrationV2ScratchpadEntry> | undefined;
}

interface ScoredScratchpadEntry extends OrchestrationV2ScratchpadEntry {
  readonly score: number;
}

interface QueryScratchpadRelevantInput {
  readonly query?: string | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly root?: string | undefined;
  readonly scope?: ScratchpadScope | undefined;
  readonly kind?: ScratchpadEntryKind | undefined;
  readonly verifiedOnly?: boolean | undefined;
  readonly includeStale?: boolean | undefined;
  readonly excludeHypotheses?: boolean | undefined;
  readonly author?: string | undefined;
  readonly since?: string | undefined;
  readonly limit?: number | undefined;
  readonly maxBytes?: number | undefined;
}

interface QueryScratchpadRelevantResult {
  readonly path: string;
  readonly byteLength: number;
  readonly revision: string;
  readonly exists: boolean;
  readonly notes: string;
  readonly truncated: boolean;
  readonly entries: ReadonlyArray<ScoredScratchpadEntry>;
  readonly totalMatched: number;
}

interface EvaluatedScratchpadCandidate {
  readonly source: ScratchpadNoteEntry;
  readonly heading?: string | undefined;
  readonly metadata: ScratchpadEntryMetadata;
  readonly originalIndex: number;
}

const loadEvaluatedScratchpadCandidates = Effect.fn(
  "TeamScratchpadStore.loadEvaluatedScratchpadCandidates",
)(function* (
  parsedEntries: ReadonlyArray<ScratchpadNoteEntry>,
  index: TeamScratchpadIndexFile,
  filters: {
    readonly root?: string | undefined;
    readonly scope?: ScratchpadScope | undefined;
    readonly kind?: ScratchpadEntryKind | undefined;
    readonly verifiedOnly?: boolean | undefined;
    readonly includeStale?: boolean | undefined;
    readonly excludeHypotheses?: boolean | undefined;
    readonly author?: string | undefined;
    readonly sinceMs?: number | null | undefined;
  },
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const queryRoot = canonicalizeOptionalTeamRoot(filters.root);
  const queryRootKey =
    queryRoot !== undefined && queryRoot.trim().length > 0
      ? normalizeProjectPathForComparison(queryRoot)
      : undefined;
  const normalizedAuthor = filters.author?.trim().toLowerCase();
  const indexedLookup = createIndexedScratchpadLookup(index.entries);
  const fileHashCache = new Map<string, WorkspaceFileHashCacheEntry>();
  const candidates: Array<EvaluatedScratchpadCandidate> = [];

  for (let i = 0; i < parsedEntries.length; i += 1) {
    const source = parsedEntries[i]!;
    const indexed = findMatchingIndexedEntry(source, indexedLookup);
    const baseMetadata: ScratchpadEntryMetadata = indexed?.metadata ?? {
      id: `legacy_${i}`,
      kind: "note",
      scope: "team",
      verified: false,
      version: 1,
    };
    if (!matchesScratchpadRootIsolation(baseMetadata, queryRootKey)) continue;
    if (filters.scope !== undefined && baseMetadata.scope !== filters.scope) continue;
    if (filters.kind !== undefined && baseMetadata.kind !== filters.kind) continue;
    if (filters.verifiedOnly === true && !baseMetadata.verified) continue;
    if (filters.excludeHypotheses === true && baseMetadata.kind === "hypothesis") continue;
    if (normalizedAuthor !== undefined) {
      const entryAuthor = (source.author ?? indexed?.author)?.trim().toLowerCase();
      if (entryAuthor !== normalizedAuthor) continue;
    }
    if (filters.sinceMs !== undefined && filters.sinceMs !== null) {
      const ts = source.timestampMs ?? indexed?.timestampMs;
      if (ts === undefined || ts < filters.sinceMs) continue;
    }
    const staleness = yield* evaluateMetadataStaleness(
      baseMetadata,
      indexed?.supersededById,
      nowMs,
      fileHashCache,
    );
    if (staleness.expired) continue;
    const metadata = staleness.metadata;
    if (filters.includeStale !== true && metadata.stale === true) continue;
    candidates.push({
      source,
      heading: indexed?.heading ?? extractScratchpadEntryHeading(source.text),
      metadata,
      originalIndex: i,
    });
  }

  return { candidates, queryRoot };
});

function packScratchpadEntriesToBudget<T extends { readonly text: string }>(
  orderedEntries: ReadonlyArray<T>,
  limit: number,
  maxBytes: number,
  mode: "tail" | "head",
): { readonly selected: ReadonlyArray<T>; readonly notes: string; readonly truncated: boolean } {
  const effectiveLimit = Math.max(1, limit);
  const effectiveMaxBytes = Math.max(1, maxBytes);

  if (mode === "tail") {
    const picked: Array<T> = [];
    let available = effectiveMaxBytes;
    let truncated = false;
    for (let i = orderedEntries.length - 1; i >= 0; i -= 1) {
      if (picked.length >= effectiveLimit) {
        truncated = true;
        break;
      }
      const entry = orderedEntries[i]!;
      const bytes = utf8ByteLength(entry.text);
      const separatorCost = picked.length > 0 ? 2 : 0;
      if (bytes + separatorCost > available) {
        if (picked.length === 0) {
          const tail = utf8TailSlice(entry.text, available);
          picked.push({ ...entry, text: tail });
        }
        truncated = true;
        break;
      }
      picked.push(entry);
      available -= bytes + separatorCost;
    }
    picked.reverse();
    return {
      selected: picked,
      notes: picked.map((entry) => entry.text).join("\n\n"),
      truncated,
    };
  }

  const picked: Array<T> = [];
  let available = effectiveMaxBytes;
  let truncated = false;
  for (let i = 0; i < orderedEntries.length; i += 1) {
    if (picked.length >= effectiveLimit) {
      truncated = true;
      break;
    }
    const entry = orderedEntries[i]!;
    const bytes = utf8ByteLength(entry.text);
    const separatorCost = picked.length > 0 ? 2 : 0;
    if (bytes + separatorCost > available) {
      if (picked.length === 0) {
        const sliced = boundedTaskNote(entry.text, available);
        picked.push({ ...entry, text: sliced });
      }
      truncated = true;
      break;
    }
    picked.push(entry);
    available -= bytes + separatorCost;
  }
  return {
    selected: picked,
    notes: picked.map((entry) => entry.text).join("\n\n"),
    truncated,
  };
}

export const queryScratchpadRelevant = Effect.fn("TeamScratchpadStore.queryScratchpadRelevant")(
  function* (scope: TeamScratchpadScope, input: QueryScratchpadRelevantInput = {}) {
    const sinceMs = input.since !== undefined ? parseUtcIsoTimestamp(input.since) : undefined;
    if (input.since !== undefined && sinceMs === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Invalid 'since' timestamp '${input.since}'. Pass a valid UTC ISO-8601 instant (e.g. 2026-01-01T00:00:00.000Z).`,
      });
    }
    yield* assertConfinedTeamFile(scope.dir, scope.scratchpadPath);
    const current = yield* readScratchpadFile(scope.scratchpadPath).pipe(
      Effect.mapError((cause) => toStoreFailure("read", scope.scratchpadPath, cause)),
    );
    const { index } = yield* readScratchpadIndex(scope);
    const parsed = parseScratchpad(current.raw);
    const { candidates, queryRoot } = yield* loadEvaluatedScratchpadCandidates(
      parsed.entries,
      index,
      {
        root: input.root,
        scope: input.scope,
        kind: input.kind,
        verifiedOnly: input.verifiedOnly,
        includeStale: input.includeStale,
        excludeHypotheses: input.excludeHypotheses,
        author: input.author,
        sinceMs,
      },
    );

    const queryTokens = input.query !== undefined ? tokenizeQuery(input.query) : [];
    const targetFiles = input.files ?? [];
    const scored = candidates
      .map((candidate, idx) => {
        const wire = toWireScratchpadEntry(
          candidate.source,
          candidate.source.text,
          candidate.metadata,
        );
        const score = scoreScratchpadEntry({
          text: candidate.source.text,
          heading: candidate.heading,
          metadata: candidate.metadata,
          recencyRank: idx,
          totalCandidates: candidates.length,
          queryTokens,
          targetFiles,
          queryRoot,
        });
        return {
          entry: { ...wire, score } satisfies ScoredScratchpadEntry,
          originalIndex: candidate.originalIndex,
        };
      })
      .toSorted((left, right) => {
        if (right.entry.score !== left.entry.score) return right.entry.score - left.entry.score;
        const rightTs = right.entry.timestampMs ?? 0;
        const leftTs = left.entry.timestampMs ?? 0;
        if (rightTs !== leftTs) return rightTs - leftTs;
        return right.originalIndex - left.originalIndex;
      })
      .map((item) => item.entry);

    const packed = packScratchpadEntriesToBudget(
      scored,
      input.limit ?? DEFAULT_SCRATCHPAD_READ_LIMIT,
      input.maxBytes ?? DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
      "head",
    );

    return {
      ...scratchpadMetadata(scope.scratchpadPath, current.raw),
      exists: current.exists && current.raw.trim().length > 0,
      notes: packed.notes,
      truncated: packed.truncated,
      entries: packed.selected,
      totalMatched: scored.length,
    } satisfies QueryScratchpadRelevantResult;
  },
);

export const readTeamScratchpadNotes = Effect.fn("TeamScratchpadStore.readTeamScratchpadNotes")(
  function* (scope: TeamScratchpadScope, input: TeamScratchpadReadInput = {}) {
    if (input.limit !== undefined && input.tail !== undefined && input.limit !== input.tail) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass either 'limit' or 'tail', or pass identical values for both.",
      });
    }
    const sinceMs = input.since !== undefined ? parseUtcIsoTimestamp(input.since) : undefined;
    if (input.since !== undefined && sinceMs === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Invalid 'since' timestamp '${input.since}'. Pass a valid UTC ISO-8601 instant (e.g. 2026-01-01T00:00:00.000Z).`,
      });
    }
    if (input.author !== undefined && input.author.trim().length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass a non-empty 'author' filter or omit it.",
      });
    }

    const hasRelevanceQuery =
      (input.query !== undefined && input.query.trim().length > 0) ||
      (input.files !== undefined && input.files.length > 0);
    const hasStructuredFilters =
      hasRelevanceQuery ||
      input.root !== undefined ||
      input.scope !== undefined ||
      input.kind !== undefined ||
      input.verifiedOnly !== undefined ||
      input.includeStale !== undefined ||
      input.excludeHypotheses !== undefined;

    if (hasRelevanceQuery) {
      const relevant = yield* queryScratchpadRelevant(scope, {
        query: input.query,
        files: input.files,
        root: input.root,
        scope: input.scope,
        kind: input.kind,
        verifiedOnly: input.verifiedOnly,
        includeStale: input.includeStale,
        excludeHypotheses: input.excludeHypotheses,
        author: input.author,
        since: input.since,
        limit: input.limit ?? input.tail,
        maxBytes: input.maxBytes,
      });
      const readResult: TeamScratchpadReadResult = {
        path: relevant.path,
        byteLength: relevant.byteLength,
        revision: relevant.revision,
        exists: relevant.exists,
        notes: relevant.notes,
        truncated: relevant.truncated,
        checklist: [],
        entries: relevant.entries.map(({ score: _score, ...entry }) => entry),
      };
      return readResult;
    }

    yield* assertConfinedTeamFile(scope.dir, scope.scratchpadPath);
    const current = yield* readScratchpadFile(scope.scratchpadPath).pipe(
      Effect.mapError((cause) => toStoreFailure("read", scope.scratchpadPath, cause)),
    );
    const parsed = parseScratchpad(current.raw);
    const { index } = yield* readScratchpadIndex(scope);

    if (!hasStructuredFilters && index.entries.length === 0) {
      const bounded = readScratchpadNotes(current.raw, {
        limit: input.limit ?? input.tail ?? DEFAULT_SCRATCHPAD_READ_LIMIT,
        since: input.since,
        author: input.author,
        maxBytes: input.maxBytes ?? DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
      });

      const readResult: TeamScratchpadReadResult = {
        ...scratchpadMetadata(scope.scratchpadPath, current.raw),
        exists: current.exists && current.raw.trim().length > 0,
        notes: bounded.notes,
        truncated: bounded.truncated,
        checklist: formatChecklistItems(parsed.checklist),
      };
      return readResult;
    }

    const { candidates } = yield* loadEvaluatedScratchpadCandidates(parsed.entries, index, {
      root: input.root,
      scope: input.scope,
      kind: input.kind,
      verifiedOnly: input.verifiedOnly,
      includeStale: input.includeStale,
      excludeHypotheses: input.excludeHypotheses,
      author: input.author,
      sinceMs,
    });
    const wireEntries = candidates.map((candidate) =>
      toWireScratchpadEntry(candidate.source, candidate.source.text, candidate.metadata),
    );
    const packed = packScratchpadEntriesToBudget(
      wireEntries,
      input.limit ?? input.tail ?? DEFAULT_SCRATCHPAD_READ_LIMIT,
      input.maxBytes ?? DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
      "tail",
    );

    const readResult: TeamScratchpadReadResult = {
      ...scratchpadMetadata(scope.scratchpadPath, current.raw),
      exists: current.exists && current.raw.trim().length > 0,
      notes: packed.notes,
      truncated: packed.truncated,
      checklist: formatChecklistItems(parsed.checklist),
      entries: packed.selected,
    };
    return readResult;
  },
);

interface TeamScratchpadMutationInput {
  readonly action: "append" | "write" | "clear";
  readonly note?: string | undefined;
  readonly author?: string | undefined;
  readonly heading?: string | undefined;
  readonly expectedRevision?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly preserveVerbatim?: boolean | undefined;
  readonly id?: string | undefined;
  readonly kind?: ScratchpadEntryKind | undefined;
  readonly scope?: ScratchpadScope | undefined;
  readonly verified?: boolean | undefined;
  readonly confidence?: number | undefined;
  readonly root?: string | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly supersedesId?: string | undefined;
  readonly ttlMinutes?: number | undefined;
  readonly expiresAt?: string | undefined;
}

interface TeamScratchpadMutationResult {
  readonly path: string;
  readonly byteLength: number;
  readonly revision: string;
  readonly entryId?: string | undefined;
  readonly deduplicated?: boolean | undefined;
  readonly version?: number | undefined;
  readonly metadata?: ScratchpadEntryMetadata | undefined;
}

const hasStructuredScratchpadMetadataInput = (input: TeamScratchpadMutationInput): boolean =>
  input.id !== undefined ||
  input.kind !== undefined ||
  input.scope !== undefined ||
  input.verified !== undefined ||
  input.confidence !== undefined ||
  input.root !== undefined ||
  (input.files !== undefined && input.files.length > 0) ||
  (input.tags !== undefined && input.tags.length > 0) ||
  input.supersedesId !== undefined ||
  input.ttlMinutes !== undefined ||
  input.expiresAt !== undefined;

const defaultVerifiedForKind = (kind: ScratchpadEntryKind): boolean =>
  kind === "verified_fact" || kind === "checkpoint";

function sameOptionalCanonicalRoot(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return (
    normalizeProjectPathForComparison(canonicalizeTeamRootPath(a)) ===
    normalizeProjectPathForComparison(canonicalizeTeamRootPath(b))
  );
}

function extractBodyFromRenderedEntry(text: string): string {
  const trimmed = text.trim();
  const nl = trimmed.indexOf("\n");
  if (nl >= 0 && LEADING_HEADING_REGEX.test(trimmed.slice(0, nl).trim())) {
    return trimmed.slice(nl + 1).trim();
  }
  return trimmed;
}

function tryMergeDuplicateScratchpadEntry(input: {
  readonly index: TeamScratchpadIndexFile;
  readonly parsedCurrentEntries: ReadonlyArray<ScratchpadNoteEntry>;
  readonly note: string;
  readonly contentHash: string;
  readonly kind: ScratchpadEntryKind;
  readonly entryScope: ScratchpadScope;
  readonly verified: boolean;
  readonly explicitVerified: boolean | undefined;
  readonly confidence: number | undefined;
  readonly canonicalRoot: string | undefined;
  readonly normalizedFiles: ReadonlyArray<string> | undefined;
  readonly fileHashes: Record<string, string> | undefined;
  readonly normalizedTags: ReadonlyArray<string> | undefined;
  readonly supersedesId: string | undefined;
  readonly expiresAt: string | undefined;
  readonly requestedId: string | undefined;
  readonly timestamp: string;
  readonly nowMs: number;
}): { readonly entry: IndexedScratchpadEntry; readonly nextIndex: TeamScratchpadIndexFile } | null {
  const duplicateIdx = input.index.entries.findIndex((candidate) => {
    if (candidate.id === input.supersedesId) return false;
    if (candidate.supersededById !== undefined) return false;
    if (candidate.metadata.contentHash !== input.contentHash) return false;
    if (candidate.metadata.scope !== input.entryScope) return false;
    if (!sameOptionalCanonicalRoot(candidate.metadata.root, input.canonicalRoot)) return false;
    const expMs =
      candidate.metadata.expiresAt !== undefined
        ? parseUtcIsoTimestamp(candidate.metadata.expiresAt)
        : null;
    return expMs === null || expMs > input.nowMs;
  });

  if (duplicateIdx >= 0) {
    const existingEntry = input.index.entries[duplicateIdx]!;
    const mergedFiles = normalizeStringList(
      [...(existingEntry.metadata.files ?? []), ...(input.normalizedFiles ?? [])],
      200,
      1_000,
    );
    const mergedTags = normalizeStringList(
      [...(existingEntry.metadata.tags ?? []), ...(input.normalizedTags ?? [])],
      50,
      64,
    );
    const mergedFileHashes =
      existingEntry.metadata.fileHashes !== undefined || input.fileHashes !== undefined
        ? { ...existingEntry.metadata.fileHashes, ...input.fileHashes }
        : undefined;
    const nextKind = input.kind !== "note" ? input.kind : existingEntry.metadata.kind;
    const nextVerified =
      input.explicitVerified !== undefined
        ? existingEntry.metadata.verified || input.explicitVerified
        : existingEntry.metadata.verified || defaultVerifiedForKind(nextKind);
    const nextConfidence =
      input.confidence !== undefined
        ? Math.max(existingEntry.metadata.confidence ?? 0, input.confidence)
        : existingEntry.metadata.confidence;
    const { staleReason: _dropReason, ...baseMeta } = existingEntry.metadata;
    const updatedEntry: IndexedScratchpadEntry = {
      ...existingEntry,
      metadata: {
        ...baseMeta,
        kind: nextKind,
        verified: nextVerified,
        ...(nextConfidence !== undefined ? { confidence: nextConfidence } : {}),
        ...(mergedFiles !== undefined ? { files: mergedFiles } : {}),
        ...(mergedFileHashes !== undefined ? { fileHashes: mergedFileHashes } : {}),
        ...(mergedTags !== undefined ? { tags: mergedTags } : {}),
        version: existingEntry.metadata.version + 1,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        stale: false,
      },
      updatedAt: input.timestamp,
    };
    return {
      entry: updatedEntry,
      nextIndex: {
        ...input.index,
        entries: input.index.entries.map((entry, idx) =>
          idx === duplicateIdx ? updatedEntry : entry,
        ),
      },
    };
  }

  if (
    input.entryScope === "team" &&
    input.canonicalRoot === undefined &&
    input.supersedesId === undefined
  ) {
    const legacyMatch = input.parsedCurrentEntries.find(
      (entry) =>
        sha256Hex(
          normalizeNoteForDedup(
            extractBodyFromRenderedEntry(entry.text),
            extractScratchpadEntryHeading(entry.text),
          ),
        ) === input.contentHash,
    );
    if (legacyMatch !== undefined) {
      const entryId =
        input.requestedId ||
        generateScratchpadEntryId(input.index.entries, `${input.contentHash}:${input.timestamp}`);
      const metadata: ScratchpadEntryMetadata = {
        id: entryId,
        kind: input.kind,
        scope: input.entryScope,
        verified: input.verified,
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        ...(input.normalizedFiles !== undefined ? { files: input.normalizedFiles } : {}),
        ...(input.fileHashes !== undefined ? { fileHashes: input.fileHashes } : {}),
        ...(input.normalizedTags !== undefined ? { tags: input.normalizedTags } : {}),
        version: 2,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        contentHash: input.contentHash,
      };
      const indexedEntry: IndexedScratchpadEntry = {
        id: entryId,
        ...(legacyMatch.timestamp !== undefined ? { timestamp: legacyMatch.timestamp } : {}),
        ...(legacyMatch.timestampMs !== undefined ? { timestampMs: legacyMatch.timestampMs } : {}),
        ...(legacyMatch.author !== undefined ? { author: legacyMatch.author } : {}),
        text: legacyMatch.text,
        body: input.note,
        metadata,
        updatedAt: input.timestamp,
      };
      return {
        entry: indexedEntry,
        nextIndex: {
          ...input.index,
          entries: [...input.index.entries, indexedEntry],
        },
      };
    }
  }
  return null;
}

const scratchpadTooLarge = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Scratchpad notes and checklist must fit within 1 MiB of UTF-8.",
  });

function pruneOldScratchpadNotes(updated: ReturnType<typeof appendScratchpadNote>) {
  const overage = utf8ByteLength(updated.content) - MAX_TEAM_SCRATCHPAD_FILE_BYTES;
  if (overage <= 0) return updated.content;
  let start = 0;
  let removedBytes = 0;
  for (const [index, entry] of updated.entries.entries()) {
    if (removedBytes >= overage) {
      return serializeScratchpad({
        checklist: updated.checklist,
        notes: updated.rawNotes.slice(start),
      });
    }
    if (index === updated.entries.length - 1) break;
    const entryStart =
      entry.structured && updated.rawNotes.startsWith("<!-- ec-note:v1 ", start)
        ? updated.rawNotes.indexOf("\n", start) + 1
        : updated.rawNotes.indexOf(entry.text, start);
    if (entryStart < 0) break;
    let next = entryStart + entry.text.length;
    while (updated.rawNotes[next] === "\n" || updated.rawNotes[next] === " ") next += 1;
    removedBytes += utf8ByteLength(updated.rawNotes.slice(start, next));
    start = next;
  }
  return null;
}

export const mutateTeamScratchpad = Effect.fn("TeamScratchpadStore.mutateTeamScratchpad")(
  function* (scope: TeamScratchpadScope, input: TeamScratchpadMutationInput) {
    if (
      input.ttlMinutes !== undefined &&
      (!Number.isFinite(input.ttlMinutes) || input.ttlMinutes < 1 || input.ttlMinutes > 43_200)
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Scratchpad ttlMinutes must be between 1 and 43200.",
      });
    }
    if (input.expiresAt !== undefined && parseUtcIsoTimestamp(input.expiresAt) === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Invalid 'expiresAt' timestamp '${input.expiresAt}'. Pass a valid UTC ISO-8601 instant.`,
      });
    }
    if (
      input.confidence !== undefined &&
      (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Scratchpad 'confidence' must be between 0 and 1.",
      });
    }

    const toMutationResult = (result: TeamScratchpadMutationResult): TeamScratchpadMutationResult =>
      result;

    return yield* withTeamFileMutation(scope.dir, scope.scratchpadPath, (current) =>
      Effect.gen(function* () {
        const revisionError = checkScratchpadRevision({
          action: input.action,
          requireWhenPopulated: input.action === "write" || input.action === "clear",
          expectedRevision: input.expectedRevision,
          current,
        });
        if (revisionError !== null) {
          return yield* revisionError;
        }

        const sidecar = yield* readScratchpadIndex(scope);

        if (input.action === "clear") {
          const nextIndexRaw = encodeScratchpadIndexJson({
            ...sidecar.index,
            entries: [],
          });
          if (nextIndexRaw !== sidecar.raw) {
            yield* publishTeamFile(scope.dir, sidecar.indexPath, nextIndexRaw);
          }
          return {
            nextContent: "",
            result: toMutationResult(scratchpadMetadata(scope.scratchpadPath, "")),
          };
        }

        if (utf8ByteLength(input.note ?? "") > MAX_TEAM_SCRATCHPAD_FILE_BYTES) {
          return yield* scratchpadTooLarge();
        }
        if (input.action === "append") {
          const trimmedIdempotencyKey = input.idempotencyKey?.trim();
          const parsedCurrent = parseScratchpad(current.raw);
          if (
            trimmedIdempotencyKey &&
            parsedCurrent.entries.some((entry) => entry.idempotencyKey === trimmedIdempotencyKey)
          ) {
            const matchedIndexed = sidecar.index.entries.find(
              (entry) => entry.idempotencyKey === trimmedIdempotencyKey,
            );
            return {
              result: toMutationResult({
                ...scratchpadMetadata(scope.scratchpadPath, current.raw),
                ...(matchedIndexed !== undefined
                  ? {
                      entryId: matchedIndexed.id,
                      deduplicated: true,
                      version: matchedIndexed.metadata.version,
                      metadata: matchedIndexed.metadata,
                    }
                  : {}),
              }),
            };
          }

          const rawNote = input.note ?? "";
          if (rawNote.trim().length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Pass a non-empty 'note' when calling ec_scratchpad with action 'append'.",
            });
          }
          const stripped = truncateScratchpadRawLogs(stripPrivateThinkingBlocks(rawNote));
          const note = input.preserveVerbatim ? stripped : stripped.trim();
          if (note.trim().length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Pass a non-empty 'note' (note was empty after stripping private thinking blocks).",
            });
          }

          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const timestamp = DateTime.formatIso(now);
          const kind: ScratchpadEntryKind = input.kind ?? "note";
          const entryScope: ScratchpadScope = input.scope ?? "team";
          const verified = input.verified ?? defaultVerifiedForKind(kind);
          const canonicalRoot = canonicalizeOptionalTeamRoot(input.root);
          const normalizedFiles = normalizeStringList(input.files, 200, 1_000);
          const normalizedTags = normalizeStringList(input.tags, 50, 64);
          const supersedesId = input.supersedesId?.trim() || undefined;
          const expiresAt =
            input.expiresAt ??
            (input.ttlMinutes !== undefined
              ? DateTime.formatIso(DateTime.add(now, { minutes: Math.trunc(input.ttlMinutes) }))
              : undefined);
          const contentHash = sha256Hex(normalizeNoteForDedup(note, input.heading));
          const fileHashes = yield* computeEntryFileHashes(canonicalRoot, normalizedFiles);

          if (input.preserveVerbatim !== true) {
            const merged = tryMergeDuplicateScratchpadEntry({
              index: sidecar.index,
              parsedCurrentEntries: parsedCurrent.entries,
              note,
              contentHash,
              kind,
              entryScope,
              verified,
              explicitVerified: input.verified,
              confidence: input.confidence,
              canonicalRoot,
              normalizedFiles,
              fileHashes,
              normalizedTags,
              supersedesId,
              expiresAt,
              requestedId: input.id?.trim() || undefined,
              timestamp,
              nowMs,
            });
            if (merged !== null) {
              const nextIndexRaw = encodeScratchpadIndexJson(merged.nextIndex);
              if (nextIndexRaw !== sidecar.raw) {
                yield* publishTeamFile(scope.dir, sidecar.indexPath, nextIndexRaw);
              }
              return {
                result: toMutationResult({
                  ...scratchpadMetadata(scope.scratchpadPath, current.raw),
                  entryId: merged.entry.id,
                  deduplicated: true,
                  version: merged.entry.metadata.version,
                  metadata: merged.entry.metadata,
                }),
              };
            }
          }

          const updated = appendScratchpadNote(current.raw, {
            note,
            author: input.author,
            heading: input.heading,
            timestamp,
            idempotencyKey: trimmedIdempotencyKey,
            preserveVerbatim: input.preserveVerbatim,
          });
          const content = pruneOldScratchpadNotes(updated);
          if (content === null || utf8ByteLength(content) > MAX_TEAM_SCRATCHPAD_FILE_BYTES) {
            return yield* scratchpadTooLarge();
          }

          const shouldWriteSidecar =
            hasStructuredScratchpadMetadataInput(input) || sidecar.raw.trim().length > 0;
          if (!shouldWriteSidecar) {
            return {
              nextContent: content,
              result: toMutationResult(scratchpadMetadata(scope.scratchpadPath, content)),
            };
          }

          const supersededEntry =
            supersedesId !== undefined
              ? sidecar.index.entries.find((entry) => entry.id === supersedesId)
              : undefined;
          const entryId =
            input.id?.trim() ||
            generateScratchpadEntryId(sidecar.index.entries, `${contentHash}:${timestamp}`);
          const version = supersededEntry !== undefined ? supersededEntry.metadata.version + 1 : 1;
          const appendedRendered = updated.entries[updated.entries.length - 1];
          const metadata: ScratchpadEntryMetadata = {
            id: entryId,
            kind,
            scope: entryScope,
            verified,
            ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
            ...(canonicalRoot !== undefined ? { root: canonicalRoot } : {}),
            ...(normalizedFiles !== undefined ? { files: normalizedFiles } : {}),
            ...(fileHashes !== undefined ? { fileHashes } : {}),
            ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
            version,
            ...(supersedesId !== undefined ? { supersedesId } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            contentHash,
          };
          const newIndexedEntry: IndexedScratchpadEntry = {
            id: entryId,
            timestamp,
            timestampMs: nowMs,
            ...(input.author?.trim() ? { author: input.author.trim() } : {}),
            ...(input.heading?.trim() ? { heading: input.heading.trim() } : {}),
            text: appendedRendered?.text ?? note,
            body: note,
            ...(trimmedIdempotencyKey !== undefined
              ? { idempotencyKey: trimmedIdempotencyKey }
              : {}),
            metadata,
          };
          const updatedEntries = sidecar.index.entries.map((entry) =>
            supersedesId !== undefined && entry.id === supersedesId
              ? {
                  ...entry,
                  supersededById: entryId,
                  metadata: {
                    ...entry.metadata,
                    stale: true,
                    staleReason: `Superseded by ${entryId}`,
                  },
                }
              : entry,
          );
          const nextIndexRaw = encodeScratchpadIndexJson({
            ...sidecar.index,
            entries: [...updatedEntries, newIndexedEntry],
          });
          if (nextIndexRaw !== sidecar.raw) {
            yield* publishTeamFile(scope.dir, sidecar.indexPath, nextIndexRaw);
          }

          return {
            nextContent: content,
            result: toMutationResult({
              ...scratchpadMetadata(scope.scratchpadPath, content),
              entryId,
              deduplicated: false,
              version,
              metadata,
            }),
          };
        }

        const existing = parseScratchpad(current.raw);
        const nextNotes = truncateScratchpadRawLogs(stripPrivateThinkingBlocks(input.note ?? ""));
        const content = serializeScratchpad({
          checklist: existing.checklist,
          notes: nextNotes,
        });
        if (utf8ByteLength(content) > MAX_TEAM_SCRATCHPAD_FILE_BYTES) {
          return yield* scratchpadTooLarge();
        }
        const nextIndexRaw = encodeScratchpadIndexJson({
          ...sidecar.index,
          entries: [],
        });
        if (nextIndexRaw !== sidecar.raw) {
          yield* publishTeamFile(scope.dir, sidecar.indexPath, nextIndexRaw);
        }
        return {
          nextContent: content,
          result: toMutationResult(scratchpadMetadata(scope.scratchpadPath, content)),
        };
      }),
    );
  },
);

interface RecordAdaptiveStateInput {
  readonly adaptiveDecision?: AdaptiveExecutionDecision | undefined;
  readonly modeTransition?: ExecutionModeTransition | undefined;
  readonly modeTransitions?: ReadonlyArray<ExecutionModeTransition> | undefined;
  readonly telemetry?: ExecutionTelemetrySnapshot | undefined;
  readonly checkpoint?:
    | {
        readonly note: string;
        readonly heading?: string | undefined;
        readonly author?: string | undefined;
        readonly scope?: ScratchpadScope | undefined;
        readonly root?: string | undefined;
        readonly files?: ReadonlyArray<string> | undefined;
        readonly tags?: ReadonlyArray<string> | undefined;
        readonly idempotencyKey?: string | undefined;
      }
    | undefined;
}

export const recordAdaptiveStateToScratchpadStore = Effect.fn(
  "TeamScratchpadStore.recordAdaptiveStateToScratchpadStore",
)(function* (scope: TeamScratchpadScope, input: RecordAdaptiveStateInput) {
  return yield* withTeamFileMutation(scope.dir, scope.scratchpadPath, (current) =>
    Effect.gen(function* () {
      const sidecar = yield* readScratchpadIndex(scope);
      let nextContent: string | undefined;
      const nextEntries = [...sidecar.index.entries];
      let checkpointEntryId: string | undefined;

      if (input.checkpoint !== undefined) {
        const cleanedNote = stripPrivateThinkingBlocks(input.checkpoint.note).trim();
        if (cleanedNote.length > 0) {
          const trimmedKey = input.checkpoint.idempotencyKey?.trim();
          const alreadyRecorded =
            trimmedKey !== undefined &&
            parseScratchpad(current.raw).entries.some(
              (entry) => entry.idempotencyKey === trimmedKey,
            );
          if (!alreadyRecorded) {
            const now = yield* DateTime.now;
            const nowMs = DateTime.toEpochMillis(now);
            const timestamp = DateTime.formatIso(now);
            const updated = appendScratchpadNote(current.raw, {
              note: cleanedNote,
              author: input.checkpoint.author ?? "system",
              heading: input.checkpoint.heading ?? "Checkpoint",
              timestamp,
              idempotencyKey: trimmedKey,
            });
            const pruned = pruneOldScratchpadNotes(updated);
            if (pruned !== null && utf8ByteLength(pruned) <= MAX_TEAM_SCRATCHPAD_FILE_BYTES) {
              nextContent = pruned;
              const canonicalRoot = canonicalizeOptionalTeamRoot(input.checkpoint.root);
              const normalizedFiles = normalizeStringList(input.checkpoint.files, 200, 1_000);
              const normalizedTags = normalizeStringList(input.checkpoint.tags, 50, 64);
              const fileHashes = yield* computeEntryFileHashes(canonicalRoot, normalizedFiles);
              const contentHash = sha256Hex(normalizeNoteForDedup(cleanedNote));
              const entryId = generateScratchpadEntryId(
                nextEntries,
                `ckpt:${contentHash}:${timestamp}`,
              );
              checkpointEntryId = entryId;
              const rendered = updated.entries[updated.entries.length - 1];
              nextEntries.push({
                id: entryId,
                timestamp,
                timestampMs: nowMs,
                author: input.checkpoint.author ?? "system",
                heading: input.checkpoint.heading ?? "Checkpoint",
                text: rendered?.text ?? cleanedNote,
                body: cleanedNote,
                ...(trimmedKey !== undefined ? { idempotencyKey: trimmedKey } : {}),
                metadata: {
                  id: entryId,
                  kind: "checkpoint",
                  scope: input.checkpoint.scope ?? "task",
                  verified: true,
                  ...(canonicalRoot !== undefined ? { root: canonicalRoot } : {}),
                  ...(normalizedFiles !== undefined ? { files: normalizedFiles } : {}),
                  ...(fileHashes !== undefined ? { fileHashes } : {}),
                  ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
                  version: 1,
                  contentHash,
                },
              });
            }
          }
        }
      }

      const incomingTransitions: Array<ExecutionModeTransition> = [
        ...(input.modeTransitions ?? []),
        ...(input.modeTransition !== undefined ? [input.modeTransition] : []),
      ];
      const nextTransitions =
        incomingTransitions.length > 0
          ? [...(sidecar.index.modeTransitions ?? []), ...incomingTransitions].slice(
              -MAX_INDEXED_MODE_TRANSITIONS,
            )
          : sidecar.index.modeTransitions;

      const nextIndex: TeamScratchpadIndexFile = {
        version: 1,
        entries: nextEntries.slice(-MAX_INDEXED_SCRATCHPAD_ENTRIES),
        ...(input.adaptiveDecision !== undefined
          ? { adaptiveDecision: input.adaptiveDecision }
          : sidecar.index.adaptiveDecision !== undefined
            ? { adaptiveDecision: sidecar.index.adaptiveDecision }
            : {}),
        ...(nextTransitions !== undefined && nextTransitions.length > 0
          ? { modeTransitions: nextTransitions }
          : {}),
        ...(input.telemetry !== undefined
          ? { telemetry: input.telemetry }
          : sidecar.index.telemetry !== undefined
            ? { telemetry: sidecar.index.telemetry }
            : {}),
      };

      const nextIndexRaw = encodeScratchpadIndexJson(nextIndex);
      if (nextIndexRaw !== sidecar.raw) {
        yield* publishTeamFile(scope.dir, sidecar.indexPath, nextIndexRaw);
      }

      return {
        nextContent,
        result: {
          ...scratchpadMetadata(scope.scratchpadPath, nextContent ?? current.raw),
          ...(checkpointEntryId !== undefined ? { checkpointEntryId } : {}),
          adaptiveDecision: nextIndex.adaptiveDecision,
          modeTransitions: nextIndex.modeTransitions,
          telemetry: nextIndex.telemetry,
        },
      };
    }),
  );
});

const LEADING_HEADING_REGEX = /^#{1,4}\s+(?<heading>.+?)\s*$/u;
const LEADING_AUTHOR_BRACKET_REGEX = /^\[[^\]\r\n]{1,64}\]\s*(?<rest>[\s\S]*)$/u;

function extractScratchpadEntryHeading(text: string): string | undefined {
  const trimmed = text.trim();
  const lineBreak = trimmed.indexOf("\n");
  const firstLine = (lineBreak === -1 ? trimmed : trimmed.slice(0, lineBreak)).trim();
  const rawHeading = LEADING_HEADING_REGEX.exec(firstLine)?.groups?.heading?.trim();
  if (rawHeading === undefined || rawHeading.length === 0) return undefined;
  const bracketRest = LEADING_AUTHOR_BRACKET_REGEX.exec(rawHeading)?.groups?.rest?.trim();
  if (bracketRest !== undefined) {
    return bracketRest.length > 0 ? bracketRest : undefined;
  }
  return rawHeading;
}

function toWireScratchpadEntry(
  source: ScratchpadNoteEntry,
  text: string,
  metadata?: ScratchpadEntryMetadata | undefined,
): OrchestrationV2ScratchpadEntry {
  const heading = extractScratchpadEntryHeading(text);
  return {
    text,
    ...(source.timestamp !== undefined ? { timestamp: source.timestamp } : {}),
    ...(source.timestampMs !== undefined ? { timestampMs: source.timestampMs } : {}),
    ...(source.author !== undefined ? { author: source.author } : {}),
    ...(heading !== undefined ? { heading } : {}),
    structured: source.structured,
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function scratchpadPage(
  raw: string,
  input: Omit<OrchestrationV2GetThreadScratchpadInput, "threadId">,
  metadataByEntryIndex?: ReadonlyMap<number, ScratchpadEntryMetadata>,
) {
  const { entries, notes } = parseScratchpad(raw);
  const revision = scratchpadRevision(raw);
  const requestedBytes = input.maxBytes ?? DEFAULT_THREAD_SCRATCHPAD_WS_MAX_BYTES;
  const requestedLimit = input.limit ?? DEFAULT_THREAD_SCRATCHPAD_WS_LIMIT;
  const maxBytes = Math.min(
    MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
    Math.max(
      1,
      Math.trunc(
        Number.isNaN(requestedBytes) ? DEFAULT_THREAD_SCRATCHPAD_WS_MAX_BYTES : requestedBytes,
      ),
    ),
  );
  const limit = Math.min(
    MAX_THREAD_SCRATCHPAD_WS_LIMIT,
    Math.max(
      1,
      Math.trunc(
        Number.isNaN(requestedLimit) ? DEFAULT_THREAD_SCRATCHPAD_WS_LIMIT : requestedLimit,
      ),
    ),
  );
  let end = entries.length;
  let remaining = 0;
  if (input.cursor !== undefined) {
    const [cursorRevision, entryCount, offset, ...extra] = input.cursor.split(":");
    end = Number(entryCount);
    remaining = Number(offset);
    if (
      cursorRevision !== revision ||
      extra.length !== 0 ||
      !Number.isSafeInteger(end) ||
      end < 1 ||
      end > entries.length ||
      !Number.isSafeInteger(remaining) ||
      remaining < 0 ||
      remaining >= utf8ByteLength(entries[end - 1]!.text) ||
      (remaining > 0 && (Buffer.from(entries[end - 1]!.text)[remaining]! & 0xc0) === 0x80)
    ) {
      return {
        error: "The scratchpad cursor is invalid or the notes changed. Read the first page again.",
      };
    }
  }
  const page: Array<string> = [];
  const pageEntries: Array<OrchestrationV2ScratchpadEntry> = [];
  let available = maxBytes;
  while (end > 0 && page.length < limit) {
    const entryIndex = end - 1;
    const sourceEntry = entries[entryIndex]!;
    const entryMetadata = metadataByEntryIndex?.get(entryIndex);
    const entry = sourceEntry.text;
    const text =
      remaining === 0 ? entry : Buffer.from(entry).subarray(0, remaining).toString("utf8");
    const bytes = utf8ByteLength(text);
    if (bytes > available) {
      if (page.length === 0) {
        const tail = utf8TailSlice(text, available);
        if (tail === "") {
          return { error: "Increase maxBytes to fit the next UTF-8 character." };
        }
        page.push(tail);
        pageEntries.push(toWireScratchpadEntry(sourceEntry, tail, entryMetadata));
        remaining = bytes - utf8ByteLength(tail);
      }
      break;
    }
    page.push(text);
    pageEntries.push(toWireScratchpadEntry(sourceEntry, text, entryMetadata));
    end -= 1;
    remaining = 0;
    available -= bytes + 2;
  }
  return {
    notes: page.reverse().join("\n\n"),
    entries: pageEntries.reverse(),
    truncated: end > 0,
    totalBytes: utf8ByteLength(notes),
    nextCursor: end > 0 ? `${revision}:${end}:${remaining}` : null,
  };
}

const decodeReservationOption = Schema.decodeUnknownOption(OrchestrationV2FileReservation);
const decodeReceiptOption = Schema.decodeUnknownOption(CompletionReceiptSummary);

interface DecodedReservationsFile {
  readonly reservations: ReadonlyArray<OrchestrationV2FileReservation>;
  readonly enforcedIds: ReadonlySet<string>;
}

function decodeReservationsFile(raw: string): DecodedReservationsFile {
  if (raw.trim().length === 0) return { reservations: [], enforcedIds: new Set() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { reservations: [], enforcedIds: new Set() };
  }
  const candidates = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray((parsed as { readonly reservations?: unknown }).reservations)
      ? (parsed as { readonly reservations: ReadonlyArray<unknown> }).reservations
      : [];
  const decoded: Array<OrchestrationV2FileReservation> = [];
  for (const item of candidates) {
    const option = decodeReservationOption(item);
    if (Option.isSome(option)) decoded.push(option.value);
  }
  const enforcedIds = new Set<string>();
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as { readonly enforcedIds?: unknown }).enforcedIds)
  ) {
    const validIds = new Set(decoded.map((r) => r.id));
    for (const id of (parsed as { readonly enforcedIds: ReadonlyArray<unknown> }).enforcedIds) {
      if (typeof id === "string" && validIds.has(id)) {
        enforcedIds.add(id);
      }
    }
  }
  return { reservations: decoded, enforcedIds };
}

function encodeReservationsJson(
  reservations: ReadonlyArray<OrchestrationV2FileReservation>,
  enforcedIds?: ReadonlySet<string> | undefined,
): string {
  if (reservations.length === 0) return "";
  const activeIdSet = new Set(reservations.map((r) => r.id));
  const keptEnforcedIds =
    enforcedIds === undefined ? [] : [...enforcedIds].filter((id) => activeIdSet.has(id));
  return `${JSON.stringify(
    {
      version: 1,
      reservations,
      ...(keptEnforcedIds.length > 0 ? { enforcedIds: keptEnforcedIds } : {}),
    },
    null,
    2,
  )}\n`;
}

function decodeReceiptsJson(raw: string): ReadonlyArray<CompletionReceiptSummary> {
  if (raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const candidates = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray((parsed as { readonly receipts?: unknown }).receipts)
      ? (parsed as { readonly receipts: ReadonlyArray<unknown> }).receipts
      : [];
  const decoded: Array<CompletionReceiptSummary> = [];
  for (const item of candidates) {
    const option = decodeReceiptOption(item);
    if (Option.isSome(option)) decoded.push(option.value);
  }
  return decoded;
}

function encodeReceiptsJson(receipts: ReadonlyArray<CompletionReceiptSummary>): string {
  return receipts.length === 0 ? "" : `${JSON.stringify({ version: 1, receipts }, null, 2)}\n`;
}

function isReservationExpired(reservation: OrchestrationV2FileReservation, nowMs: number): boolean {
  if (reservation.expiresAt === null) return false;
  const expiresMs = Date.parse(reservation.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

function activeReservationsAt(
  reservations: ReadonlyArray<OrchestrationV2FileReservation>,
  nowMs: number,
): ReadonlyArray<OrchestrationV2FileReservation> {
  return reservations.filter(
    (reservation) => reservation.releasedAt === null && !isReservationExpired(reservation, nowMs),
  );
}

function normalizeReservationRoot(
  root: string,
): { readonly ok: true; readonly root: string } | { readonly ok: false; readonly message: string } {
  if (root.includes("\0")) {
    return { ok: false, message: "Reservation path must be an absolute workspace folder path." };
  }
  const canonical = canonicalizeTeamRootPath(root);
  if (canonical.length === 0 || !isAbsolutePath(canonical)) {
    return { ok: false, message: "Reservation path must be an absolute workspace folder path." };
  }
  return { ok: true, root: normalizeProjectPathForDispatch(canonical) };
}

function normalizeReservationFiles(
  normalizedRoot: string,
  files: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly files: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string } {
  if (files.length === 0) {
    return { ok: false, message: "Pass at least one file or folder path to reserve." };
  }
  const normalized: Array<string> = [];
  const seen = new Set<string>();
  for (const rawEntry of files) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0 || trimmed.startsWith("~") || trimmed.includes("\0")) {
      return { ok: false, message: "Reservation entries must be valid file or folder paths." };
    }
    let normalizedEntry: string;
    const sanitizedAbsCandidate = canonicalizeTeamRootPath(trimmed);
    if (isAbsolutePath(sanitizedAbsCandidate)) {
      const relative = toWorkspaceRelativePosixPath(normalizedRoot, sanitizedAbsCandidate);
      if (relative === undefined) {
        return {
          ok: false,
          message: `Reservation path '${trimmed}' escapes root '${normalizedRoot}'.`,
        };
      }
      normalizedEntry = relative === "" ? "." : relative;
    } else {
      const resolved = resolveWorkspaceFilePath(trimmed, normalizedRoot);
      const relative = toWorkspaceRelativePosixPath(normalizedRoot, resolved);
      if (relative === undefined) {
        return {
          ok: false,
          message: `Reservation path '${trimmed}' escapes root '${normalizedRoot}'.`,
        };
      }
      normalizedEntry = relative === "" ? "." : relative;
    }
    if (!seen.has(normalizedEntry)) {
      seen.add(normalizedEntry);
      normalized.push(normalizedEntry);
    }
  }
  return { ok: true, files: normalized };
}

function resolveReservationComparisonPath(root: string, entry: string): string {
  const canonicalRoot = canonicalizeTeamRootPath(root);
  const effectiveRoot = canonicalRoot.length > 0 ? canonicalRoot : root;
  const canonicalEntry = entry === "." ? "." : canonicalizeTeamRootPath(entry);
  const resolved =
    entry === "."
      ? effectiveRoot
      : isAbsolutePath(canonicalEntry)
        ? canonicalEntry
        : resolveWorkspaceFilePath(entry, effectiveRoot);
  return normalizeProjectPathForComparison(resolved);
}

function comparisonPathsOverlap(left: string, right: string): boolean {
  const sep = left.includes("\\") || right.includes("\\") ? "\\" : "/";
  const otherSep = sep === "\\" ? "/" : "\\";
  const a = left.replaceAll(otherSep, sep);
  const b = right.replaceAll(otherSep, sep);
  if (a === b) return true;
  const aPrefix = a.endsWith(sep) ? a : `${a}${sep}`;
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
}

export interface TeamReservationOverlap {
  readonly reservation: OrchestrationV2FileReservation;
  readonly overlappingPaths: ReadonlyArray<string>;
}

function computeReservationOverlaps(
  reservations: ReadonlyArray<OrchestrationV2FileReservation>,
  input: {
    readonly root: string;
    readonly files: ReadonlyArray<string>;
    readonly excludeOwnerThreadId?: ThreadId | undefined;
  },
): ReadonlyArray<TeamReservationOverlap> {
  const targetEntries = input.files.map((file) => ({
    label: file,
    comparison: resolveReservationComparisonPath(input.root, file),
  }));
  const overlaps: Array<TeamReservationOverlap> = [];
  for (const reservation of reservations) {
    if (reservation.releasedAt !== null) continue;
    if (
      input.excludeOwnerThreadId !== undefined &&
      reservation.ownerThreadId === input.excludeOwnerThreadId
    ) {
      continue;
    }
    const reservationComparisons = reservation.files.map((file) => ({
      label: file,
      comparison: resolveReservationComparisonPath(reservation.root, file),
    }));
    const matchedPaths: Array<string> = [];
    for (const target of targetEntries) {
      for (const candidate of reservationComparisons) {
        if (comparisonPathsOverlap(target.comparison, candidate.comparison)) {
          const display = target.label === "." ? candidate.label : target.label;
          if (!matchedPaths.includes(display)) matchedPaths.push(display);
        }
      }
    }
    if (matchedPaths.length > 0) {
      overlaps.push({ reservation, overlappingPaths: matchedPaths });
    }
  }
  return overlaps;
}

function generateReservationId(
  existing: ReadonlyArray<OrchestrationV2FileReservation>,
  ownerThreadId: ThreadId,
  root: string,
  files: ReadonlyArray<string>,
  nowMs: number,
): string {
  const usedIds = new Set(existing.map((reservation) => reservation.id));
  for (let salt = 0; salt < 64; salt += 1) {
    const candidate = `res_${scratchpadContentHash(
      `${ownerThreadId}:${root}:${files.join("\0")}:${nowMs}:${salt}`,
    )}`;
    if (!usedIds.has(candidate)) return candidate;
  }
  return `res_${nowMs.toString(36)}`;
}

export const listTeamReservations = Effect.fn("TeamScratchpadStore.listTeamReservations")(
  function* (scope: TeamScratchpadScope) {
    yield* assertConfinedTeamFile(scope.dir, scope.reservationsPath);
    const current = yield* readScratchpadFile(scope.reservationsPath).pipe(
      Effect.mapError((cause) => toStoreFailure("read", scope.reservationsPath, cause)),
    );
    if (!current.exists || current.raw.trim().length === 0) return [];
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const decoded = decodeReservationsFile(current.raw);
    const active = activeReservationsAt(decoded.reservations, nowMs);
    if (active.length === decoded.reservations.length) return active;

    return yield* withTeamFileMutation(scope.dir, scope.reservationsPath, (authoritative) =>
      Effect.gen(function* () {
        const checkMs = DateTime.toEpochMillis(yield* DateTime.now);
        const authoritativeDecoded = decodeReservationsFile(authoritative.raw);
        const authoritativeActive = activeReservationsAt(
          authoritativeDecoded.reservations,
          checkMs,
        );
        return {
          nextContent:
            authoritativeActive.length === authoritativeDecoded.reservations.length &&
            authoritativeDecoded.reservations.length > 0
              ? undefined
              : encodeReservationsJson(authoritativeActive, authoritativeDecoded.enforcedIds),
          result: authoritativeActive,
        };
      }),
    );
  },
);

export const findOverlappingTeamReservations = Effect.fn(
  "TeamScratchpadStore.findOverlappingTeamReservations",
)(function* (
  scope: TeamScratchpadScope,
  input: {
    readonly root: string;
    readonly files: ReadonlyArray<string>;
    readonly excludeOwnerThreadId?: ThreadId | undefined;
  },
) {
  const rootCheck = normalizeReservationRoot(input.root);
  if (!rootCheck.ok) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: rootCheck.message,
    });
  }
  const filesCheck = normalizeReservationFiles(rootCheck.root, input.files);
  if (!filesCheck.ok) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: filesCheck.message,
    });
  }
  const active = yield* listTeamReservations(scope);
  return computeReservationOverlaps(active, {
    root: rootCheck.root,
    files: filesCheck.files,
    excludeOwnerThreadId: input.excludeOwnerThreadId,
  });
});

interface ReserveTeamFilesInput {
  readonly ownerThreadId: ThreadId;
  readonly ownerLabel?: string | undefined;
  readonly checklistItemId?: string | undefined;
  readonly reservationId?: string | undefined;
  readonly root: string;
  readonly files: ReadonlyArray<string>;
  readonly mode?: OrchestrationV2FileReservationMode | ReservationConflictMode | undefined;
  readonly conflictMode?: ReservationConflictMode | undefined;
  readonly ignoreOwnerThreadIds?: ReadonlySet<ThreadId> | undefined;
  readonly ttlMinutes?: number | undefined;
}

function formatReservationConflictMessage(
  blockingConflicts: ReadonlyArray<TeamReservationOverlap>,
): string {
  const conflictSummary = blockingConflicts
    .map(
      (conflict) =>
        `${conflict.reservation.ownerLabel ?? conflict.reservation.ownerThreadId} (${conflict.reservation.id}: ${conflict.overlappingPaths.join(", ")})`,
    )
    .join("; ");
  const payload = JSON.stringify({
    error: "reservation_conflict",
    mode: "enforce",
    conflicts: blockingConflicts.map((conflict) => ({
      reservationId: conflict.reservation.id,
      ownerThreadId: conflict.reservation.ownerThreadId,
      ...(conflict.reservation.ownerLabel !== undefined
        ? { ownerLabel: conflict.reservation.ownerLabel }
        : {}),
      ...(conflict.reservation.checklistItemId !== undefined
        ? { checklistItemId: conflict.reservation.checklistItemId }
        : {}),
      root: conflict.reservation.root,
      overlappingPaths: conflict.overlappingPaths,
      mode: conflict.reservation.mode,
    })),
  });
  return `File reservation conflict (mode='enforce'): overlapping active reservation held by ${conflictSummary}. Release or narrow the conflicting reservation before reserving these files. ${payload}`;
}

export const reserveTeamFiles = Effect.fn("TeamScratchpadStore.reserveTeamFiles")(function* (
  scope: TeamScratchpadScope,
  input: ReserveTeamFilesInput,
) {
  const rootCheck = normalizeReservationRoot(input.root);
  if (!rootCheck.ok) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: rootCheck.message,
    });
  }
  const filesCheck = normalizeReservationFiles(rootCheck.root, input.files);
  if (!filesCheck.ok) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: filesCheck.message,
    });
  }
  if (
    input.ttlMinutes !== undefined &&
    (!Number.isFinite(input.ttlMinutes) || input.ttlMinutes < 1 || input.ttlMinutes > 1_440)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Reservation ttlMinutes must be between 1 and 1440.",
    });
  }

  return yield* withTeamFileMutation(scope.dir, scope.reservationsPath, (current) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const nowIso = DateTime.formatIso(now);
      const expiresAt =
        input.ttlMinutes === undefined
          ? null
          : DateTime.formatIso(DateTime.add(now, { minutes: Math.trunc(input.ttlMinutes) }));
      const decodedFile = decodeReservationsFile(current.raw);
      const active = activeReservationsAt(decodedFile.reservations, nowMs);
      const requestedId = input.reservationId?.trim();

      let existing: OrchestrationV2FileReservation | undefined;
      if (requestedId !== undefined && requestedId.length > 0) {
        existing = active.find((candidate) => candidate.id === requestedId);
        if (existing !== undefined && existing.ownerThreadId !== input.ownerThreadId) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Reservation '${existing.id}' is owned by thread ${existing.ownerThreadId}.`,
          });
        }
      } else {
        existing = active.find(
          (candidate) =>
            candidate.ownerThreadId === input.ownerThreadId &&
            normalizeProjectPathForComparison(canonicalizeTeamRootPath(candidate.root)) ===
              normalizeProjectPathForComparison(rootCheck.root) &&
            candidate.files.length === filesCheck.files.length &&
            candidate.files.every((file) => filesCheck.files.includes(file)),
        );
      }

      const id =
        existing?.id ??
        (requestedId !== undefined && requestedId.length > 0
          ? requestedId
          : generateReservationId(
              active,
              input.ownerThreadId,
              rootCheck.root,
              filesCheck.files,
              nowMs,
            ));

      const requestedEnforce = input.mode === "enforce" || input.conflictMode === "enforce";
      const wireMode: OrchestrationV2FileReservationMode =
        input.mode === "enforce" ? "block" : (input.mode ?? "warn");

      const allOverlaps = computeReservationOverlaps(active, {
        root: rootCheck.root,
        files: filesCheck.files,
        excludeOwnerThreadId: input.ownerThreadId,
      });
      const candidateOverlaps =
        input.ignoreOwnerThreadIds === undefined
          ? allOverlaps
          : allOverlaps.filter(
              (overlap) => !input.ignoreOwnerThreadIds!.has(overlap.reservation.ownerThreadId),
            );
      const blockingConflicts = requestedEnforce
        ? candidateOverlaps
        : candidateOverlaps.filter((overlap) =>
            decodedFile.enforcedIds.has(overlap.reservation.id),
          );

      if (blockingConflicts.length > 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: formatReservationConflictMessage(blockingConflicts),
        });
      }

      const trimmedOwnerLabel = input.ownerLabel?.trim();
      const trimmedChecklistItemId = input.checklistItemId?.trim();
      const reservation: OrchestrationV2FileReservation = {
        id,
        teamThreadId: scope.teamThreadId,
        ownerThreadId: input.ownerThreadId,
        ...(trimmedOwnerLabel
          ? { ownerLabel: trimmedOwnerLabel }
          : existing?.ownerLabel !== undefined
            ? { ownerLabel: existing.ownerLabel }
            : {}),
        ...(trimmedChecklistItemId
          ? { checklistItemId: trimmedChecklistItemId }
          : existing?.checklistItemId !== undefined
            ? { checklistItemId: existing.checklistItemId }
            : {}),
        root: rootCheck.root,
        files: [...filesCheck.files],
        mode: wireMode,
        createdAt: existing?.createdAt ?? nowIso,
        expiresAt,
        releasedAt: null,
      };

      const nextActive = [...active.filter((candidate) => candidate.id !== id), reservation];
      const nextEnforcedIds = new Set(decodedFile.enforcedIds);
      if (requestedEnforce) nextEnforcedIds.add(id);
      else nextEnforcedIds.delete(id);

      const overlaps = computeReservationOverlaps(nextActive, {
        root: rootCheck.root,
        files: filesCheck.files,
        excludeOwnerThreadId: input.ownerThreadId,
      });
      return {
        nextContent: encodeReservationsJson(nextActive, nextEnforcedIds),
        result: {
          reservation,
          overlaps,
        },
      };
    }),
  );
});

interface ReleaseTeamReservationInput {
  readonly callerThreadId: ThreadId;
  readonly allowAnyOwner?: boolean | undefined;
  readonly reservationId?: string | undefined;
  readonly root?: string | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
}

export const releaseTeamReservation = Effect.fn("TeamScratchpadStore.releaseTeamReservation")(
  function* (scope: TeamScratchpadScope, input: ReleaseTeamReservationInput) {
    const requestedId = input.reservationId?.trim();
    const hasReservationId = requestedId !== undefined && requestedId.length > 0;
    const hasFiles =
      input.root !== undefined && input.files !== undefined && input.files.length > 0;
    if (!hasReservationId && !hasFiles) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass 'reservationId' or both 'path' and 'files' to release a reservation.",
      });
    }

    const normalizedScope = hasFiles
      ? (() => {
          const rootCheck = normalizeReservationRoot(input.root!);
          if (!rootCheck.ok) return rootCheck;
          const filesCheck = normalizeReservationFiles(rootCheck.root, input.files!);
          if (!filesCheck.ok) return filesCheck;
          return { ok: true as const, root: rootCheck.root, files: filesCheck.files };
        })()
      : null;
    if (normalizedScope !== null && !normalizedScope.ok) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: normalizedScope.message,
      });
    }

    return yield* withTeamFileMutation(scope.dir, scope.reservationsPath, (current) =>
      Effect.gen(function* () {
        if (!current.exists || current.raw.trim().length === 0) {
          return {
            result: {
              released: false,
              reservation: null as OrchestrationV2FileReservation | null,
            },
          };
        }
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const nowIso = DateTime.formatIso(now);
        const decodedFile = decodeReservationsFile(current.raw);
        const decoded = decodedFile.reservations;
        const enforcedIds = decodedFile.enforcedIds;
        const active = activeReservationsAt(decoded, nowMs);
        const canReleaseAny =
          input.allowAnyOwner === true || input.callerThreadId === scope.teamThreadId;

        if (hasReservationId) {
          const target = active.find((candidate) => candidate.id === requestedId);
          if (target === undefined) {
            return {
              nextContent:
                active.length === decoded.length
                  ? undefined
                  : encodeReservationsJson(active, enforcedIds),
              result: {
                released: false,
                reservation: null as OrchestrationV2FileReservation | null,
              },
            };
          }
          if (!canReleaseAny && target.ownerThreadId !== input.callerThreadId) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: `Only the owning thread (${target.ownerThreadId}) or team orchestrator can release reservation '${target.id}'.`,
            });
          }
          const nextActive = active.filter((candidate) => candidate.id !== target.id);
          return {
            nextContent: encodeReservationsJson(nextActive, enforcedIds),
            result: {
              released: true,
              reservation: { ...target, releasedAt: nowIso },
            },
          };
        }

        const targetComparisons = normalizedScope!.files.map((file) =>
          resolveReservationComparisonPath(normalizedScope!.root, file),
        );
        let released = false;
        let firstReleased: OrchestrationV2FileReservation | null = null;
        const nextActive: Array<OrchestrationV2FileReservation> = [];
        for (const candidate of active) {
          if (!canReleaseAny && candidate.ownerThreadId !== input.callerThreadId) {
            nextActive.push(candidate);
            continue;
          }
          const remainingFiles = candidate.files.filter((file) => {
            const candidateComp = resolveReservationComparisonPath(candidate.root, file);
            return !targetComparisons.some((targetComp) =>
              comparisonPathsOverlap(targetComp, candidateComp),
            );
          });
          if (remainingFiles.length === candidate.files.length) {
            nextActive.push(candidate);
            continue;
          }
          released = true;
          if (remainingFiles.length === 0) {
            firstReleased ??= { ...candidate, releasedAt: nowIso };
          } else {
            const narrowed: OrchestrationV2FileReservation = {
              ...candidate,
              files: remainingFiles,
            };
            firstReleased ??= narrowed;
            nextActive.push(narrowed);
          }
        }
        return {
          nextContent:
            !released && active.length === decoded.length
              ? undefined
              : encodeReservationsJson(nextActive, enforcedIds),
          result: {
            released,
            reservation: firstReleased,
          },
        };
      }),
    );
  },
);

export const releaseTeamThreadReservation = Effect.fn(
  "TeamScratchpadStore.releaseTeamThreadReservation",
)(function* (input: OrchestrationV2ReleaseReservationInput) {
  const teamThreadId = yield* resolveTeamThreadId(input.threadId);
  if (teamThreadId === null) {
    return {
      released: false,
      reservation: null,
    } satisfies OrchestrationV2ReleaseReservationOutput;
  }
  const scope = yield* teamScratchpadScope(teamThreadId);
  const outcome = yield* releaseTeamReservation(scope, {
    callerThreadId: input.threadId,
    allowAnyOwner: true,
    reservationId: input.reservationId,
  });
  return {
    released: outcome.released,
    reservation: outcome.reservation,
  } satisfies OrchestrationV2ReleaseReservationOutput;
});

export const releaseTeamReservationsByOwner = Effect.fn(
  "TeamScratchpadStore.releaseTeamReservationsByOwner",
)(function* (scope: TeamScratchpadScope, ownerThreadId: ThreadId) {
  yield* assertConfinedTeamFile(scope.dir, scope.reservationsPath);
  const precheck = yield* readScratchpadFile(scope.reservationsPath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", scope.reservationsPath, cause)),
  );
  if (!precheck.exists || precheck.raw.trim().length === 0) {
    return { releasedCount: 0 };
  }
  return yield* withTeamFileMutation(scope.dir, scope.reservationsPath, (current) =>
    Effect.gen(function* () {
      if (!current.exists || current.raw.trim().length === 0) {
        return { result: { releasedCount: 0 } };
      }
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const decodedFile = decodeReservationsFile(current.raw);
      const decoded = decodedFile.reservations;
      const active = activeReservationsAt(decoded, nowMs);
      const kept = active.filter((candidate) => candidate.ownerThreadId !== ownerThreadId);
      const releasedCount = active.length - kept.length;
      if (releasedCount === 0 && active.length === decoded.length) {
        return { result: { releasedCount: 0 } };
      }
      return {
        nextContent: encodeReservationsJson(kept, decodedFile.enforcedIds),
        result: { releasedCount },
      };
    }),
  );
});

export const transferTeamReservationsByOwner = Effect.fn(
  "TeamScratchpadStore.transferTeamReservationsByOwner",
)(function* (
  scope: TeamScratchpadScope,
  input: {
    readonly fromOwnerThreadId: ThreadId;
    readonly toOwnerThreadId: ThreadId;
    readonly checklistItemId?: string | undefined;
  },
) {
  if (input.fromOwnerThreadId === input.toOwnerThreadId) {
    return {
      transferredCount: 0,
      reservations: [] as ReadonlyArray<OrchestrationV2FileReservation>,
    };
  }
  yield* assertConfinedTeamFile(scope.dir, scope.reservationsPath);
  const precheck = yield* readScratchpadFile(scope.reservationsPath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", scope.reservationsPath, cause)),
  );
  if (!precheck.exists || precheck.raw.trim().length === 0) {
    return {
      transferredCount: 0,
      reservations: [] as ReadonlyArray<OrchestrationV2FileReservation>,
    };
  }
  const trimmedChecklistItemId = input.checklistItemId?.trim() || undefined;
  return yield* withTeamFileMutation(scope.dir, scope.reservationsPath, (current) =>
    Effect.gen(function* () {
      if (!current.exists || current.raw.trim().length === 0) {
        return {
          result: {
            transferredCount: 0,
            reservations: [] as ReadonlyArray<OrchestrationV2FileReservation>,
          },
        };
      }
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const decodedFile = decodeReservationsFile(current.raw);
      const decoded = decodedFile.reservations;
      const active = activeReservationsAt(decoded, nowMs);
      const transferred: Array<OrchestrationV2FileReservation> = [];
      const nextActive = active.map((candidate) => {
        if (candidate.ownerThreadId !== input.fromOwnerThreadId) {
          return candidate;
        }
        const reassigned: OrchestrationV2FileReservation = {
          ...candidate,
          ownerThreadId: input.toOwnerThreadId,
          ...(candidate.checklistItemId === undefined && trimmedChecklistItemId !== undefined
            ? { checklistItemId: trimmedChecklistItemId }
            : {}),
        };
        transferred.push(reassigned);
        return reassigned;
      });
      if (transferred.length === 0 && active.length === decoded.length) {
        return {
          result: {
            transferredCount: 0,
            reservations: [] as ReadonlyArray<OrchestrationV2FileReservation>,
          },
        };
      }
      return {
        nextContent: encodeReservationsJson(nextActive, decodedFile.enforcedIds),
        result: {
          transferredCount: transferred.length,
          reservations: transferred as ReadonlyArray<OrchestrationV2FileReservation>,
        },
      };
    }),
  );
});

export const listTeamCompletionReceipts = Effect.fn(
  "TeamScratchpadStore.listTeamCompletionReceipts",
)(function* (scope: TeamScratchpadScope) {
  yield* assertConfinedTeamFile(scope.dir, scope.receiptsPath);
  const current = yield* readScratchpadFile(scope.receiptsPath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", scope.receiptsPath, cause)),
  );
  if (!current.exists || current.raw.trim().length === 0) return [];
  return decodeReceiptsJson(current.raw);
});

export const recordTeamCompletionReceipt = Effect.fn(
  "TeamScratchpadStore.recordTeamCompletionReceipt",
)(function* (scope: TeamScratchpadScope, receipt: CompletionReceiptSummary) {
  const canonicalRoot = canonicalizeTeamRootPath(receipt.root);
  const normalizedReceipt: CompletionReceiptSummary =
    canonicalRoot.length > 0 && canonicalRoot !== receipt.root
      ? { ...receipt, root: TrimmedNonEmptyString.make(canonicalRoot) }
      : receipt;
  return yield* withTeamFileMutation(scope.dir, scope.receiptsPath, (current) =>
    Effect.sync(() => {
      const existing = decodeReceiptsJson(current.raw);
      const next = [
        normalizedReceipt,
        ...existing.filter(
          (candidate) =>
            candidate.taskId !== normalizedReceipt.taskId && candidate.id !== normalizedReceipt.id,
        ),
      ].slice(0, MAX_TEAM_RECEIPTS);
      return {
        nextContent: encodeReceiptsJson(next),
        result: normalizedReceipt,
      };
    }),
  );
});

export interface TeamDelegatedTaskContext {
  readonly taskId: NodeId;
  readonly childThreadId: ThreadId | null;
  readonly commandId?: string | undefined;
  readonly claimToken?: string | undefined;
  readonly registrationState?: "intent" | "bound" | undefined;
  readonly resumedFromTaskId?: NodeId | undefined;
  // Null marks ordinary implementation. An absent key leaves legacy causality unknown.
  readonly fixForReviewTaskId?: NodeId | null | undefined;
  readonly checklistItemId?: string | undefined;
  readonly ownerRole?: string | undefined;
  readonly baseSha: string | null;
  readonly reviewDiffFingerprint?: string | undefined;
  readonly root?: string | undefined;
  readonly handoffTaskIds?: ReadonlyArray<NodeId> | undefined;
  readonly recordToScratchpad?:
    | {
        readonly heading: string;
        readonly author?: string | undefined;
      }
    | undefined;
  readonly checklistSettledKey?: string | undefined;
  readonly scratchpadRecordedKey?: string | undefined;
}

const TeamDelegatedTaskContextSchema = Schema.Struct({
  taskId: Schema.String,
  childThreadId: Schema.NullOr(Schema.String),
  commandId: Schema.optionalKey(Schema.String),
  claimToken: Schema.optionalKey(Schema.String),
  registrationState: Schema.optionalKey(Schema.Literals(["intent", "bound"])),
  resumedFromTaskId: Schema.optionalKey(Schema.String),
  fixForReviewTaskId: Schema.optionalKey(Schema.NullOr(NodeId)),
  checklistItemId: Schema.optionalKey(Schema.String),
  ownerRole: Schema.optionalKey(Schema.String),
  baseSha: Schema.NullOr(Schema.String),
  reviewDiffFingerprint: Schema.optionalKey(Schema.String),
  root: Schema.optionalKey(Schema.String),
  handoffTaskIds: Schema.optionalKey(Schema.Array(Schema.String)),
  recordToScratchpad: Schema.optionalKey(
    Schema.Struct({ heading: Schema.String, author: Schema.optionalKey(Schema.String) }),
  ),
  checklistSettledKey: Schema.optionalKey(Schema.String),
  scratchpadRecordedKey: Schema.optionalKey(Schema.String),
});
const decodeDelegatedTaskContextOption = Schema.decodeUnknownOption(TeamDelegatedTaskContextSchema);

function decodeDelegatedTasksJson(
  raw: string,
  strict = false,
): ReadonlyArray<TeamDelegatedTaskContext> {
  if (!strict && raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (strict) throw error;
    return [];
  }
  const candidates = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray((parsed as { readonly tasks?: unknown }).tasks)
      ? (parsed as { readonly tasks: ReadonlyArray<unknown> }).tasks
      : undefined;
  if (candidates === undefined) {
    if (strict) throw new Error("Expected a delegated task history array.");
    return [];
  }
  const decoded: Array<TeamDelegatedTaskContext> = [];
  for (const [index, item] of candidates.entries()) {
    const option = decodeDelegatedTaskContextOption(item);
    if (Option.isSome(option)) {
      decoded.push(option.value as TeamDelegatedTaskContext);
    } else if (strict) {
      throw new Error(`Invalid delegated task history record at index ${index}.`);
    }
  }
  return decoded;
}

function encodeDelegatedTasksJson(tasks: ReadonlyArray<TeamDelegatedTaskContext>): string {
  return tasks.length === 0 ? "" : `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
}

function isUnsettledDelegatedTaskContext(entry: TeamDelegatedTaskContext): boolean {
  if (entry.registrationState === "intent") return true;
  if (entry.checklistItemId === undefined && entry.recordToScratchpad === undefined) {
    return false;
  }
  if (
    entry.checklistItemId !== undefined &&
    (entry.checklistSettledKey === undefined ||
      entry.checklistSettledKey.endsWith(":pending_receipt"))
  ) {
    return true;
  }
  return entry.scratchpadRecordedKey === undefined;
}

function pruneDelegatedTaskContexts(
  entries: ReadonlyArray<TeamDelegatedTaskContext>,
): ReadonlyArray<TeamDelegatedTaskContext> {
  let settledCount = 0;
  return entries.filter((candidate) => {
    if (isUnsettledDelegatedTaskContext(candidate)) return true;
    settledCount += 1;
    return settledCount <= MAX_TEAM_DELEGATED_TASKS;
  });
}

export const recordTeamDelegatedTaskContext = Effect.fn(
  "TeamScratchpadStore.recordTeamDelegatedTaskContext",
)(function* (scope: TeamScratchpadScope, rawEntry: TeamDelegatedTaskContext) {
  const entry: TeamDelegatedTaskContext =
    rawEntry.root !== undefined
      ? { ...rawEntry, root: canonicalizeOptionalTeamRoot(rawEntry.root) }
      : rawEntry;
  const path = yield* Path.Path;
  const filePath = path.join(scope.dir, TEAM_DELEGATED_TASKS_FILE_NAME);
  return yield* withTeamFileMutation(scope.dir, filePath, (current) =>
    Effect.sync(() => {
      const existing = decodeDelegatedTasksJson(current.raw);
      const next = pruneDelegatedTaskContexts([
        entry,
        ...existing.filter(
          (candidate) =>
            candidate.taskId !== entry.taskId &&
            (entry.commandId === undefined || candidate.commandId !== entry.commandId),
        ),
      ]);
      return {
        nextContent: encodeDelegatedTasksJson(next),
        result: entry,
      };
    }),
  );
});

export const removeUncommittedTeamDelegatedTaskIntent = Effect.fn(
  "TeamScratchpadStore.removeUncommittedTeamDelegatedTaskIntent",
)(function* (
  scope: TeamScratchpadScope,
  input: { readonly taskId: NodeId; readonly commandId: string },
) {
  const path = yield* Path.Path;
  const filePath = path.join(scope.dir, TEAM_DELEGATED_TASKS_FILE_NAME);
  return yield* withTeamFileMutation(scope.dir, filePath, (current) =>
    Effect.sync(() => {
      const existing = decodeDelegatedTasksJson(current.raw);
      const next = existing.filter(
        (candidate) =>
          !(
            candidate.registrationState === "intent" &&
            (candidate.taskId === input.taskId || candidate.commandId === input.commandId)
          ),
      );
      if (next.length === existing.length) {
        return { result: undefined };
      }
      return {
        nextContent: encodeDelegatedTasksJson(next),
        result: undefined,
      };
    }),
  );
});

export const readTeamDelegatedTaskBudgetHistory = Effect.fn(
  "TeamScratchpadStore.readTeamDelegatedTaskBudgetHistory",
)(function* (scope: TeamScratchpadScope) {
  const path = yield* Path.Path;
  const filePath = path.join(scope.dir, TEAM_DELEGATED_TASKS_FILE_NAME);
  yield* assertConfinedTeamFile(scope.dir, filePath);
  const current = yield* readScratchpadFile(filePath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", filePath, cause)),
  );
  if (!current.exists) return [];
  return yield* Effect.try({
    try: () => decodeDelegatedTasksJson(current.raw, true),
    catch: (cause) => toStoreFailure("decode", filePath, cause),
  });
});

export const readTeamDelegatedTaskContext = Effect.fn(
  "TeamScratchpadStore.readTeamDelegatedTaskContext",
)(function* (scope: TeamScratchpadScope, taskId: NodeId, commandId?: string) {
  const path = yield* Path.Path;
  const filePath = path.join(scope.dir, TEAM_DELEGATED_TASKS_FILE_NAME);
  yield* assertConfinedTeamFile(scope.dir, filePath);
  const current = yield* readScratchpadFile(filePath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", filePath, cause)),
  );
  if (!current.exists || current.raw.trim().length === 0) return undefined;
  return decodeDelegatedTasksJson(current.raw).find(
    (candidate) =>
      candidate.taskId === taskId || (commandId !== undefined && candidate.commandId === commandId),
  );
});

export const findTeamDelegatedTaskContextByChildThread = Effect.fn(
  "TeamScratchpadStore.findTeamDelegatedTaskContextByChildThread",
)(function* (scope: TeamScratchpadScope, childThreadId: ThreadId) {
  const path = yield* Path.Path;
  const filePath = path.join(scope.dir, TEAM_DELEGATED_TASKS_FILE_NAME);
  yield* assertConfinedTeamFile(scope.dir, filePath);
  const current = yield* readScratchpadFile(filePath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", filePath, cause)),
  );
  if (!current.exists || current.raw.trim().length === 0) return undefined;
  const matches = decodeDelegatedTasksJson(current.raw).filter(
    (candidate) => candidate.childThreadId === childThreadId,
  );
  return matches.find((candidate) => isUnsettledDelegatedTaskContext(candidate)) ?? matches[0];
});

export const findTeamDelegatedTaskContextByResumedFrom = Effect.fn(
  "TeamScratchpadStore.findTeamDelegatedTaskContextByResumedFrom",
)(function* (
  scope: TeamScratchpadScope,
  resumedFromTaskId: NodeId,
  exclude?: { readonly taskId?: NodeId | undefined; readonly commandId?: string | undefined },
) {
  const path = yield* Path.Path;
  const filePath = path.join(scope.dir, TEAM_DELEGATED_TASKS_FILE_NAME);
  yield* assertConfinedTeamFile(scope.dir, filePath);
  const current = yield* readScratchpadFile(filePath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", filePath, cause)),
  );
  if (!current.exists || current.raw.trim().length === 0) return undefined;
  return decodeDelegatedTasksJson(current.raw).find(
    (candidate) =>
      candidate.resumedFromTaskId === resumedFromTaskId &&
      (exclude?.taskId === undefined || candidate.taskId !== exclude.taskId) &&
      (exclude?.commandId === undefined || candidate.commandId !== exclude.commandId),
  );
});

const delegatedTaskLocks = Effect.runSync(KeyedLock.make<string>());

export const withTeamDelegatedTaskRegistration = <A, E, R>(
  scope: TeamScratchpadScope,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => delegatedTaskLocks.withLock(`${scope.dir}:register`, effect);

export function delegatedTaskTerminalStatus(status: string) {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    default:
      return undefined;
  }
}

export function hasDelegatedFinalSummary(summary: string | null | undefined): summary is string {
  const report = summary?.replace(
    /^Requested model [^\n]+; the provider reported running [^\n]+\.\n\n/,
    "",
  );
  return (
    Boolean(report?.trim()) &&
    report?.startsWith("Child task completed without an assistant result.") === false
  );
}

function boundedTaskNote(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const suffix = `\n[... truncated from ${bytes.length} to ${maxBytes} UTF-8 bytes ...]`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    return new TextDecoder().decode(bytes.subarray(0, Math.max(0, maxBytes)), { stream: true });
  }
  const prefix = new TextDecoder().decode(bytes.subarray(0, maxBytes - suffixBytes), {
    stream: true,
  });
  return `${prefix}${suffix}`;
}

const IMPLEMENTATION_OWNER_ROLES = new Set([
  "implementation",
  "coder",
  "implementer",
  "debugger",
  "test-engineer",
  "performance-specialist",
  "integration-specialist",
]);

function isImplementationOwnerRole(role: string | null | undefined): boolean {
  const normalized = role?.trim().toLowerCase();
  return normalized !== undefined && IMPLEMENTATION_OWNER_ROLES.has(normalized);
}

function isReviewOwnerRole(role: string | null | undefined): boolean {
  const normalized = role?.trim().toLowerCase();
  return (
    normalized === "review" ||
    normalized === "reviewer" ||
    normalized === "security-reviewer" ||
    normalized === "audit"
  );
}

export const settleTeamDelegatedTask = Effect.fn("TeamScratchpadStore.settleTeamDelegatedTask")(
  function* (
    scope: TeamScratchpadScope,
    input: {
      readonly taskId: NodeId;
      readonly terminalRunId: RunId | null | undefined;
      readonly terminalStatus: NonNullable<ReturnType<typeof delegatedTaskTerminalStatus>>;
      readonly verbatimSummary?: string | null | undefined;
      readonly receiptFinalized?: boolean | undefined;
    },
  ) {
    const { taskId, terminalRunId, terminalStatus, verbatimSummary, receiptFinalized } = input;
    yield* delegatedTaskLocks.withLock(
      `${scope.dir}:settle:${taskId}`,
      Effect.gen(function* () {
        let context = yield* withTeamDelegatedTaskRegistration(
          scope,
          readTeamDelegatedTaskContext(scope, taskId),
        );
        if (context === undefined) return;
        const { checklistItemId, recordToScratchpad, ownerRole, claimToken } = context;
        if (checklistItemId === undefined && recordToScratchpad === undefined) return;
        const settlementKey = `${taskId}:${terminalRunId ?? "none"}:${terminalStatus}`;
        const pendingReceiptKey = `${settlementKey}:pending_receipt`;
        const completed = terminalStatus === "completed";
        if (checklistItemId !== undefined && context.checklistSettledKey !== settlementKey) {
          const checklistBefore = yield* readTeamChecklist(scope);
          const currentItem = checklistBefore.items.find((item) => item.id === checklistItemId);
          const blockedByDistillation =
            completed && currentItem !== undefined && isLessonDistillationPending(currentItem);
          const persistedReceipt = yield* listTeamCompletionReceipts(scope).pipe(
            Effect.map((receipts) => receipts.find((candidate) => candidate.taskId === taskId)),
            Effect.catchCause(() => Effect.undefined),
          );
          const receiptReady =
            receiptFinalized === false
              ? false
              : receiptFinalized === true ||
                persistedReceipt !== undefined ||
                context.childThreadId === null;
          let nextChecklistSettledKey: string | undefined = settlementKey;
          if (currentItem !== undefined && currentItem.circuitBreakerTripped !== true) {
            if (isReviewOwnerRole(ownerRole)) {
              if (completed && (!verbatimSummary?.trim() || !receiptReady)) {
                nextChecklistSettledKey = undefined;
              } else {
                const verdict = parseReviewVerdict(verbatimSummary);
                const reviewPassed =
                  completed && verdict === "pass" && persistedReceipt?.status !== "failed";
                if (reviewPassed && !blockedByDistillation) {
                  const nowIso = DateTime.formatIso(yield* DateTime.now);
                  const verifierRole = ownerRole?.trim().toLowerCase();
                  const reviewEvidence: VerificationEvidence = {
                    kind: "independent_review",
                    passed: true,
                    summary: `Independent review ${taskId} passed.`,
                    ...(persistedReceipt !== undefined ? { receiptId: persistedReceipt.id } : {}),
                    verifierRole:
                      verifierRole && verifierRole.length > 0
                        ? verifierRole.slice(0, 64)
                        : "reviewer",
                    recordedAt: nowIso,
                  };
                  yield* mutateTeamChecklist(
                    scope,
                    {
                      action: "update_item",
                      id: checklistItemId,
                      status: "completed",
                      claim: null,
                      verificationEvidence: [reviewEvidence],
                    },
                    (item) =>
                      item.circuitBreakerTripped !== true &&
                      !isLessonDistillationPending(item) &&
                      item.status !== "blocked" &&
                      item.status !== "failed" &&
                      item.status !== "completed",
                  );
                }
              }
            } else if (isImplementationOwnerRole(ownerRole)) {
              if (completed && context.checklistSettledKey === pendingReceiptKey) {
                if (!receiptReady) {
                  nextChecklistSettledKey = pendingReceiptKey;
                } else if (persistedReceipt !== undefined) {
                  const nowIso = DateTime.formatIso(yield* DateTime.now);
                  yield* mutateTeamChecklist(
                    scope,
                    {
                      action: "update_item",
                      id: checklistItemId,
                      verificationEvidence: [
                        receiptToVerificationEvidence(persistedReceipt, nowIso),
                      ],
                    },
                    (item) =>
                      item.circuitBreakerTripped !== true &&
                      !(item.verificationEvidence ?? []).some(
                        (entry) =>
                          entry.kind === "completion_receipt" &&
                          entry.receiptId === persistedReceipt.id,
                      ),
                  );
                }
              } else {
                const targetStatus: ChecklistItemStatus =
                  !completed || blockedByDistillation ? "pending" : "in_progress";
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                const receiptEvidence =
                  completed && persistedReceipt !== undefined
                    ? [receiptToVerificationEvidence(persistedReceipt, nowIso)]
                    : undefined;
                yield* mutateTeamChecklist(
                  scope,
                  {
                    action: "update_item",
                    id: checklistItemId,
                    status: targetStatus,
                    claim: null,
                    ...(receiptEvidence !== undefined
                      ? { verificationEvidence: receiptEvidence }
                      : {}),
                  },
                  (item) => {
                    if (item.circuitBreakerTripped === true) return false;
                    return claimToken !== undefined
                      ? item.status === "in_progress" && item.claim === claimToken
                      : item.claim === undefined && item.status === "in_progress";
                  },
                );
                if (completed && !receiptReady) {
                  nextChecklistSettledKey = pendingReceiptKey;
                }
              }
            } else {
              const targetStatus: ChecklistItemStatus =
                completed && !blockedByDistillation ? "completed" : "pending";
              yield* mutateTeamChecklist(
                scope,
                {
                  action: "update_item",
                  id: checklistItemId,
                  status: targetStatus,
                  claim: null,
                },
                (item) => {
                  if (item.circuitBreakerTripped === true) return false;
                  if (targetStatus === "completed" && isLessonDistillationPending(item)) {
                    return false;
                  }
                  return claimToken !== undefined
                    ? item.status === "in_progress" && item.claim === claimToken
                    : item.claim === undefined &&
                        (targetStatus === "completed"
                          ? item.status !== "completed"
                          : item.status === "in_progress");
                },
              );
            }
          }
          if (
            nextChecklistSettledKey !== undefined &&
            nextChecklistSettledKey !== context.checklistSettledKey
          ) {
            context = yield* recordTeamDelegatedTaskContext(scope, {
              ...context,
              checklistSettledKey: nextChecklistSettledKey,
            });
          }
        }
        if (context.scratchpadRecordedKey === settlementKey) return;
        const summary = verbatimSummary ?? "";
        if (completed && (recordToScratchpad === undefined || !hasDelegatedFinalSummary(summary))) {
          yield* recordTeamDelegatedTaskContext(scope, {
            ...context,
            scratchpadRecordedKey: settlementKey,
          });
          return;
        }
        const failureDetails = [
          `taskId: ${taskId}`,
          ...(checklistItemId === undefined ? [] : [`checklistItemId: ${checklistItemId}`]),
          `status: ${terminalStatus}`,
          "",
          summary,
        ].join("\n");
        const heading = completed
          ? recordToScratchpad?.heading
          : recordToScratchpad === undefined
            ? `Task ${terminalStatus} (${checklistItemId ?? taskId})`
            : `${recordToScratchpad.heading} [${terminalStatus}]`;
        yield* Effect.uninterruptible(
          mutateTeamScratchpad(scope, {
            action: "append",
            heading,
            author: recordToScratchpad?.author ?? ownerRole ?? (completed ? "teammate" : "system"),
            note: completed
              ? boundedTaskNote(summary, 65_536)
              : boundedTaskNote(failureDetails, 8_192),
            idempotencyKey: settlementKey,
            preserveVerbatim: true,
          }).pipe(
            Effect.andThen(
              recordTeamDelegatedTaskContext(scope, {
                ...context,
                scratchpadRecordedKey: settlementKey,
              }),
            ),
          ),
        );
      }),
    );
  },
  Effect.mapError((error) =>
    error._tag === "ScratchpadValidationError"
      ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message })
      : error,
  ),
);

export const readTeamScratchpad = Effect.fn("TeamScratchpadStore.readTeamScratchpad")(function* (
  threadId: ThreadId,
  input: Omit<OrchestrationV2GetThreadScratchpadInput, "threadId"> = {},
) {
  const teamThreadId = yield* resolveTeamThreadId(threadId);
  if (teamThreadId === null) {
    return {
      teamThreadId: threadId,
      exists: false,
      notes: "",
      checklist: [],
      entries: [],
      reservations: [],
      receipts: [],
      truncated: false,
      totalBytes: 0,
      nextCursor: null,
    } satisfies OrchestrationV2ThreadScratchpad;
  }
  const scope = yield* teamScratchpadScope(teamThreadId);
  const scratchpad = yield* readScratchpadFile(scope.scratchpadPath);
  const checklistFile = yield* readScratchpadFile(scope.checklistPath);
  const checklistSidecar = yield* readChecklistSidecar(scope);
  const { index: scratchpadIndex } = yield* readScratchpadIndex(scope);
  let metadataByEntryIndex: Map<number, ScratchpadEntryMetadata> | undefined;
  if (scratchpadIndex.entries.length > 0 && scratchpad.raw.trim().length > 0) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const parsedEntries = parseScratchpad(scratchpad.raw).entries;
    const indexedLookup = createIndexedScratchpadLookup(scratchpadIndex.entries);
    const fileHashCache = new Map<string, WorkspaceFileHashCacheEntry>();
    metadataByEntryIndex = new Map();
    for (let i = 0; i < parsedEntries.length; i += 1) {
      const indexed = findMatchingIndexedEntry(parsedEntries[i]!, indexedLookup);
      if (indexed === undefined) continue;
      const staleness = yield* evaluateMetadataStaleness(
        indexed.metadata,
        indexed.supersededById,
        nowMs,
        fileHashCache,
      );
      metadataByEntryIndex.set(i, staleness.metadata);
    }
  }
  const page = scratchpadPage(scratchpad.raw, input, metadataByEntryIndex);
  if ("error" in page && page.error !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: page.error,
    });
  }
  const checklist = mergeChecklistWithSidecar(
    parseScratchpad(checklistFile.raw).checklist,
    checklistSidecar.meta,
  );
  const reservations = yield* listTeamReservations(scope);
  const receipts = yield* listTeamCompletionReceipts(scope);
  const hasAdaptiveState =
    scratchpadIndex.adaptiveDecision !== undefined ||
    (scratchpadIndex.modeTransitions !== undefined && scratchpadIndex.modeTransitions.length > 0) ||
    scratchpadIndex.telemetry !== undefined;
  return {
    teamThreadId,
    exists:
      page.totalBytes > 0 ||
      checklist.length > 0 ||
      reservations.length > 0 ||
      receipts.length > 0 ||
      hasAdaptiveState,
    notes: page.notes,
    entries: [...page.entries],
    reservations: [...reservations],
    receipts: [...receipts],
    truncated: page.truncated,
    totalBytes: page.totalBytes,
    nextCursor: page.nextCursor,
    checklist: formatChecklistItems(checklist),
    ...(scratchpadIndex.adaptiveDecision !== undefined
      ? { adaptiveDecision: scratchpadIndex.adaptiveDecision }
      : {}),
    ...(scratchpadIndex.modeTransitions !== undefined && scratchpadIndex.modeTransitions.length > 0
      ? { modeTransitions: [...scratchpadIndex.modeTransitions] }
      : {}),
    ...(scratchpadIndex.telemetry !== undefined ? { telemetry: scratchpadIndex.telemetry } : {}),
  } satisfies OrchestrationV2ThreadScratchpad;
});

export const readFullTeamScratchpad = Effect.fn("TeamScratchpadStore.readFullTeamScratchpad")(
  function* (threadId: ThreadId) {
    const teamThreadId = yield* resolveTeamThreadId(threadId);
    if (teamThreadId === null) return { exists: false, checklist: [], notes: "" };

    const scope = yield* teamScratchpadScope(teamThreadId);
    yield* assertConfinedTeamFile(scope.dir, scope.scratchpadPath);
    yield* assertConfinedTeamFile(scope.dir, scope.checklistPath);
    const scratchpad = yield* readScratchpadFile(scope.scratchpadPath);
    const checklistFile = yield* readScratchpadFile(scope.checklistPath);
    const checklistSidecar = yield* readChecklistSidecar(scope);
    const { notes } = parseScratchpad(scratchpad.raw);
    const checklist = formatChecklistItems(
      mergeChecklistWithSidecar(
        parseScratchpad(checklistFile.raw).checklist,
        checklistSidecar.meta,
      ),
    );
    return { exists: scratchpad.exists || checklistFile.exists, checklist, notes };
  },
);
