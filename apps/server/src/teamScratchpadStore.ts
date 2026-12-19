// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto digest is effectful; sync SHA-256 hashing keeps content/file hash helpers simple and deterministic.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem lacks bigint lstat/fstat identities and O_NOFOLLOW open flags for confined checkpoint verification.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem lacks bigint lstat/fstat identities and O_NOFOLLOW open flags for confined checkpoint verification.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous POSIX/Windows path confinement verification needs node:path.
import * as NodePath from "node:path";

import {
  AdaptiveExecutionDecision,
  type CandidateReviewEvidence,
  CheckoutEvidence,
  type ChecklistItemStatus,
  CompletionReceiptSummary,
  ExecutionModeTransition,
  ExecutionTelemetrySnapshot,
  LessonDistillationStatus,
  MAX_VERIFICATION_EVIDENCE_PER_ITEM,
  NodeId,
  OrchestrationV2ChecklistCapExtension,
  OrchestrationV2FileReservation,
  type OrchestrationV2FileReservationMode,
  type OrchestrationV2GetThreadScratchpadInput,
  type ChecklistCapAllowance,
  ChecklistCapRequest,
  type DecideChecklistCapExtensionInput,
  type OrchestrationV2ReleaseReservationInput,
  type OrchestrationV2ReleaseReservationOutput,
  type OrchestrationV2ScratchpadEntry,
  type OrchestrationV2ThreadScratchpad,
  type OrchestrationV2ThreadScratchpadItem,
  type OrchestrationV2ThreadShell,
  type ReservationConflictMode,
  type RunId,
  type ScratchpadEntryKind,
  ScratchpadEntryMetadata,
  type ScratchpadScope,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
  VerificationEvidence as ContractVerificationEvidence,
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
  MAX_LINEAGE_DEPTH,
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
import { deriveCompletionReceiptStatus } from "./mcp/completionReceiptStatus.ts";
import {
  DelegatedTaskExistingWorktree,
  DelegatedTaskGitBaseline,
  readConfinedRegularFileUtf8,
} from "./mcp/delegatedTaskReceiptGitState.ts";
import { sanitizeWinPath } from "./mcp/McpArgumentSanitizer.ts";
import { isIndependentReviewerRole } from "./mcp/delegatedTaskModes.ts";
import { checklistDelegationHeadroom, parseReviewVerdict } from "./mcp/reviewDelegationRetryCap.ts";
import { unavailable } from "./mcp/threadAccess.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import { captureCheckoutRevision, captureDirtyFingerprints } from "./review/checkoutRevision.ts";
import { GitVcsDriver } from "./vcs/GitVcsDriver.ts";
import {
  candidateReplayChecksPassed,
  candidatePolicyHash,
  candidateStoreFailure,
  prepareCandidateAttempt,
  readIndexedCandidateReceipt,
  sameCandidateInput,
  sealCandidateObjects,
  type CandidateAttempt,
  type CandidateItemBinding,
} from "./review/candidateReceiptStore.ts";
import { isSafeWorkspaceRelativePath } from "./review/forbiddenDiffPatterns.ts";
import { toWorkspaceRelativePosixPath } from "./review/verificationDiagnostics.ts";

export const TEAM_SCRATCHPAD_ROOT_DIR = "scratchpads";
export const TEAM_CHECKLIST_FILE_NAME = "checklist.md";
export const TEAM_RESERVATIONS_FILE_NAME = "reservations.json";
export const TEAM_RECEIPTS_FILE_NAME = "receipts.json";
const TEAM_DELEGATED_TASKS_FILE_NAME = "delegated-tasks.json";
const TEAM_SCRATCHPAD_INDEX_FILE_NAME = "scratchpad-index.json";
const TEAM_CHECKLIST_META_FILE_NAME = "checklist-meta.json";
export const MAX_TEAM_RECEIPTS = 200;
const MAX_TEAM_DELEGATED_TASKS = 400;
const MAX_INDEXED_SCRATCHPAD_ENTRIES = 1000;
const MAX_INDEXED_MODE_TRANSITIONS = 100;
const MAX_SCRATCHPAD_INDEX_BYTES = 1024 * 1024;
const MAX_HASHABLE_FILE_BYTES = 10_485_760;
const MAX_HASHED_FILES_PER_ENTRY = 100;

const TEAM_DIR_SLUG_MAX = 48;
const LOCKED_RENAME_RETRIES = 40;
const LOCKED_RENAME_RETRY_DELAY = "200 millis";

interface FileLockState {
  readonly held: boolean;
  readonly waiters: ReadonlyArray<Deferred.Deferred<void>>;
}

// Shared across all invocation layers in the owning server process, keyed by canonical file path.
const sharedFileLocks = Ref.makeUnsafe<ReadonlyMap<string, FileLockState>>(new Map());
const MAX_CHECKLIST_WRITE_GENERATIONS = 4_096;
let nextChecklistWriteGeneration = 0;
const checklistWriteGenerations = new Map<string, number>();

function getOrInitChecklistWriteGeneration(lockKey: string): number {
  const existing = checklistWriteGenerations.get(lockKey);
  if (existing !== undefined) {
    checklistWriteGenerations.delete(lockKey);
    checklistWriteGenerations.set(lockKey, existing);
    return existing;
  }
  const initial = ++nextChecklistWriteGeneration;
  checklistWriteGenerations.set(lockKey, initial);
  while (checklistWriteGenerations.size > MAX_CHECKLIST_WRITE_GENERATIONS) {
    const oldestKey = checklistWriteGenerations.keys().next().value;
    if (oldestKey === undefined) break;
    checklistWriteGenerations.delete(oldestKey);
  }
  return initial;
}

function bumpChecklistWriteGeneration(lockKey: string): number {
  const next = ++nextChecklistWriteGeneration;
  checklistWriteGenerations.delete(lockKey);
  checklistWriteGenerations.set(lockKey, next);
  while (checklistWriteGenerations.size > MAX_CHECKLIST_WRITE_GENERATIONS) {
    const oldestKey = checklistWriteGenerations.keys().next().value;
    if (oldestKey === undefined) break;
    checklistWriteGenerations.delete(oldestKey);
  }
  return next;
}

const resolveChecklistGenerationLockKey = Effect.fn(
  "TeamScratchpadStore.resolveChecklistGenerationLockKey",
)(function* (filePath: string) {
  const path = yield* Path.Path;
  const baseName = path.basename(filePath);
  const checklistPath =
    baseName === TEAM_CHECKLIST_FILE_NAME
      ? filePath
      : baseName === TEAM_CHECKLIST_META_FILE_NAME
        ? path.join(path.dirname(filePath), TEAM_CHECKLIST_FILE_NAME)
        : undefined;
  if (checklistPath === undefined) return undefined;
  return yield* resolveCanonicalLockKey(checklistPath);
});

const withChecklistGenerationInvalidation = <A, E, R>(
  checklistGenerationKey: string | undefined,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  checklistGenerationKey === undefined
    ? effect
    : Effect.sync(() => {
        bumpChecklistWriteGeneration(checklistGenerationKey);
      }).pipe(
        Effect.andThen(effect),
        Effect.ensuring(
          Effect.sync(() => {
            bumpChecklistWriteGeneration(checklistGenerationKey);
          }),
        ),
      );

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

const assertTeamPathNotSymlink = Effect.fn("TeamScratchpadStore.assertTeamPathNotSymlink")(
  function* (resolvedPath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const linkTarget = yield* fileSystem.readLink(resolvedPath).pipe(
      Effect.asSome,
      Effect.catch(() => Effect.succeedNone),
    );
    if (Option.isSome(linkTarget)) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Team scratchpad path '${resolvedPath}' must not be a symbolic link.`,
      });
    }
  },
);

export const assertConfinedTeamFile = Effect.fn("TeamScratchpadStore.assertConfinedTeamFile")(
  function* (scopeDir: string, filePath: string) {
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
    yield* assertTeamPathNotSymlink(resolvedDir);
    yield* assertTeamPathNotSymlink(resolvedFile);
  },
);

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
 * rename (with temp cleanup on error/interruption). Empty scratchpad documents
 * are removed unless the caller explicitly keeps empty files.
 */
const publishTeamFile = Effect.fn("TeamScratchpadStore.publishTeamFile")(function* <
  E = never,
  R = never,
>(
  scopeDir: string,
  filePath: string,
  content: string,
  options?: { readonly keepEmpty?: boolean; readonly beforeRename?: Effect.Effect<void, E, R> },
) {
  yield* assertConfinedTeamFile(scopeDir, filePath);
  const checklistGenerationKey = yield* resolveChecklistGenerationLockKey(filePath);
  if (options?.keepEmpty !== true && content.trim().length === 0) {
    yield* withChecklistGenerationInvalidation(
      checklistGenerationKey,
      removeScratchpadFileStrict(filePath),
    );
    return;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetDir = path.dirname(filePath);
  yield* fileSystem
    .makeDirectory(targetDir, { recursive: true })
    .pipe(Effect.mapError((cause) => toStoreFailure("prepare directory for", filePath, cause)));
  yield* assertConfinedTeamFile(scopeDir, filePath);
  if (path.resolve(targetDir) !== path.resolve(scopeDir)) {
    yield* assertTeamPathNotSymlink(path.resolve(targetDir));
  }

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
      yield* assertConfinedTeamFile(scopeDir, filePath);
      yield* withChecklistGenerationInvalidation(
        checklistGenerationKey,
        (options?.beforeRename ?? Effect.void).pipe(
          Effect.andThen(
            renameWithWindowsRetry(tempPath, filePath).pipe(
              Effect.mapError((cause) => toStoreFailure("publish", filePath, cause)),
            ),
          ),
        ),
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
    lockKey: string,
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
      const outcome = yield* mutate(current, lockKey);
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
>()("ScratchpadValidationError", {
  message: Schema.String,
  reason: Schema.optionalKey(Schema.Literal("verification_evidence")),
}) {}

const verificationEvidenceRejection = (message: string) =>
  new ScratchpadValidationError({ message, reason: "verification_evidence" });

export interface TeamScratchpadChecklistItem extends Omit<ChecklistItem, "owner" | "status"> {
  readonly status: ChecklistItemStatus;
  readonly owner?: string;
  readonly candidateReview?: CandidateReviewEvidence;
  readonly checkoutEvidence?: CheckoutEvidence;
  readonly parentId?: string;
  readonly discoveredFromId?: string;
  readonly blockedReason?: string;
  readonly failureReason?: string;
  readonly verificationEvidence?: ReadonlyArray<VerificationEvidence>;
  readonly capRequest?: ChecklistCapRequest;
  readonly capExtensions?: ReadonlyArray<OrchestrationV2ChecklistCapExtension>;
  readonly capExtensionLimit?: number;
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

const ChecklistCandidateSource = Schema.Struct({
  itemRoot: Schema.String,
  root: Schema.String,
  directoryId: Schema.String,
});
const decodeChecklistCandidateSource = Schema.decodeUnknownOption(ChecklistCandidateSource);
const CandidateStoreDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const VerificationEvidence = Schema.Struct({
  ...ContractVerificationEvidence.fields,
  candidateReceiptId: Schema.optionalKey(CandidateStoreDigest),
});
type VerificationEvidence = typeof VerificationEvidence.Type;
const CandidateSourceAdoption = Schema.Struct({
  actorThreadId: Schema.String,
  evidenceDigest: CandidateStoreDigest,
  evidenceReference: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  recordedAt: Schema.String,
});
const CandidateReviewReceipts = {
  targetReceiptId: Schema.optionalKey(CandidateStoreDigest),
  replayReceiptId: Schema.optionalKey(CandidateStoreDigest),
};
const CANDIDATE_REVIEW_FORMAT_VERSION = 1;
const CandidateReviewBinding = Schema.Struct({
  settlementKey: Schema.String,
  formatVersion: Schema.optionalKey(Schema.Int),
  verdict: Schema.Literals(["pending", "pass", "fail", "rejected", "unknown", "conflicting"]),
  approvalRevoked: Schema.optionalKey(Schema.Literal(true)),
  // Kept only to round-trip bindings captured before exact reports.
  namesTarget: Schema.optionalKey(Schema.Boolean),
  ...CandidateReviewReceipts,
});
const CandidateReviewOutcome = Schema.Struct({
  settlementKey: Schema.String,
  taskId: Schema.String,
  outcome: Schema.Literals(["pass", "fail", "cancelled", "rejected"]),
  ...CandidateReviewReceipts,
});
const CandidateIndex = Schema.Struct({
  selectedReceiptId: Schema.NullOr(CandidateStoreDigest),
  attempts: Schema.Array(
    Schema.Struct({
      attemptId: Schema.String,
      receiptId: CandidateStoreDigest,
      reviewerTaskId: Schema.optionalKey(Schema.String),
      targetReceiptId: Schema.optionalKey(CandidateStoreDigest),
      approvalRevoked: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  priorEvidence: Schema.Array(VerificationEvidence),
  reviewOutcomes: Schema.Array(CandidateReviewOutcome),
  reviewBindings: Schema.optionalKey(Schema.Array(CandidateReviewBinding)),
});
type CandidateIndex = typeof CandidateIndex.Type;
const decodeCandidateIndex = Schema.decodeUnknownOption(CandidateIndex);
const decodeCandidateSourceAdoption = Schema.decodeUnknownOption(CandidateSourceAdoption);

interface ChecklistReassignmentRecord {
  readonly previousOwner?: string | undefined;
  readonly newOwner?: string | undefined;
  readonly previousStatus: ChecklistItemStatus;
  readonly reason?: string | undefined;
  readonly reassignedAt: string;
}

const CapDecisionStatus = Schema.Literals(["approved", "declined"]);
const CapDecisionReceipts = Schema.Record(
  Schema.String,
  Schema.Union([
    CapDecisionStatus,
    Schema.Struct({
      ...ChecklistCapRequest.fields,
      status: Schema.Literals(["approved", "declined", "self_granted"]),
      continueLead: Schema.optionalKey(Schema.Literals([true, "delivered"])),
      continuationDeliveryId: Schema.optionalKey(Schema.String),
    }),
  ]),
);
const decodeCapDecisionReceipts = Schema.decodeUnknownOption(CapDecisionReceipts);
type CapDecisionReceipt = (typeof CapDecisionReceipts.Type)[string];

function pendingCapContinuation(receipt: CapDecisionReceipt | undefined) {
  return typeof receipt === "object" &&
    receipt.status === "approved" &&
    receipt.continueLead === true
    ? receipt
    : undefined;
}

const CheckoutAttemptState = Schema.Struct({
  token: Schema.NonEmptyString,
  policy: Schema.NonEmptyString,
  implementationKey: Schema.optionalKey(Schema.String),
  evidence: Schema.optionalKey(CheckoutEvidence),
});
type CheckoutAttemptState = typeof CheckoutAttemptState.Type;
const decodeCheckoutAttemptState = Schema.decodeUnknownOption(CheckoutAttemptState);

interface ChecklistItemSidecarMeta {
  readonly checkoutAttempt?: CheckoutAttemptState;
  readonly checkoutPinned?: true;
  readonly initialDirtyFiles?: ReadonlyArray<string>;
  readonly capDecisionReceipts?: typeof CapDecisionReceipts.Type;
  readonly status?: "blocked" | "failed" | undefined;
  readonly parentId?: string | undefined;
  readonly discoveredFromId?: string | undefined;
  readonly blockedReason?: string | undefined;
  readonly failureReason?: string | undefined;
  readonly verificationEvidence?: ReadonlyArray<VerificationEvidence> | undefined;
  readonly reassignmentHistory?: ReadonlyArray<ChecklistReassignmentRecord> | undefined;
  readonly candidateSource?: typeof ChecklistCandidateSource.Type;
  readonly candidateSourceAdoption?: typeof CandidateSourceAdoption.Type;
  readonly candidateIndex?: CandidateIndex;
  readonly capRequest?: ChecklistCapRequest;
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

export function reachedChecklistCapExtensionLimit(
  grantCount: number,
  limit = MAX_ITEM_CAP_EXTENSIONS,
): number | undefined {
  return grantCount >= limit ? limit : undefined;
}

function approvedChecklistCapExtensionLimit(entry: ChecklistItemSidecarMeta | undefined) {
  let limit = MAX_ITEM_CAP_EXTENSIONS;
  for (const receipt of Object.values(entry?.capDecisionReceipts ?? {})) {
    if (typeof receipt !== "string" && receipt.status === "approved") {
      limit = Math.max(limit, receipt.allowance?.extensions.proposedLimit ?? limit);
    }
  }
  return limit;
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

function didChangeCandidatePolicy(
  previous: TeamScratchpadChecklistItem,
  next: TeamScratchpadChecklistItem,
): boolean {
  const previousFiles = previous.files ?? [];
  const nextFiles = next.files ?? [];
  return (
    previous.text !== next.text ||
    previous.root !== next.root ||
    previous.baseSha !== next.baseSha ||
    previous.verifyCmd !== next.verifyCmd ||
    (previous.acceptanceCriteria ?? "") !== (next.acceptanceCriteria ?? "") ||
    previousFiles.length !== nextFiles.length ||
    previousFiles.some((file, index) => file !== nextFiles[index])
  );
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

const decodeCapRequest = Schema.decodeUnknownOption(ChecklistCapRequest);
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
    const candidateSource = decodeChecklistCandidateSource(record.candidateSource);
    const candidateSourceAdoption = decodeCandidateSourceAdoption(record.candidateSourceAdoption);
    const candidateIndex = decodeCandidateIndex(record.candidateIndex);
    if (
      strict &&
      ((record.candidateIndex !== undefined && Option.isNone(candidateIndex)) ||
        (record.candidateSourceAdoption !== undefined && Option.isNone(candidateSourceAdoption)))
    ) {
      throw new Error(`Invalid candidate authority metadata for checklist item ${id}.`);
    }
    if (strict && Option.isSome(candidateIndex)) {
      const { attempts, selectedReceiptId } = candidateIndex.value;
      if (
        new Set(attempts.map(({ attemptId }) => attemptId)).size !== attempts.length ||
        new Set(attempts.map(({ receiptId }) => receiptId)).size !== attempts.length ||
        (selectedReceiptId !== null &&
          !attempts.some(({ receiptId }) => receiptId === selectedReceiptId))
      )
        throw new Error(`Invalid candidate attempt index for checklist item ${id}.`);
    }
    if (strict && record.candidateSource !== undefined && Option.isNone(candidateSource)) {
      throw new Error(`Invalid candidate source metadata for checklist item ${id}.`);
    }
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
    const receipts = decodeCapDecisionReceipts(record.capDecisionReceipts);
    const request = decodeCapRequest(record.capRequest);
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
      ((record.capDecisionReceipts !== undefined && Option.isNone(receipts)) ||
        (record.capRequest !== undefined && Option.isNone(request)) ||
        (record.capExtensions !== undefined &&
          (!Array.isArray(record.capExtensions) ||
            record.capExtensions.length !== capExtensions.length)) ||
        (record.status !== undefined && status === undefined) ||
        (record.circuitBreakerTripped !== undefined && circuitBreakerTripped === undefined))
    ) {
      throw new Error(`Invalid delegation metadata for checklist item ${id}.`);
    }
    const checkoutAttempt = decodeCheckoutAttemptState(record.checkoutAttempt);
    if (strict && record.checkoutAttempt !== undefined && Option.isNone(checkoutAttempt)) {
      throw new Error(`Invalid checkout attempt metadata for checklist item ${id}.`);
    }
    if (strict && record.checkoutPinned !== undefined && record.checkoutPinned !== true) {
      throw new Error(`Invalid checkout pin metadata for checklist item ${id}.`);
    }
    const initialDirtyFiles = record.initialDirtyFiles;
    const validBaseline =
      Array.isArray(initialDirtyFiles) &&
      initialDirtyFiles.every((key) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key));
    if (strict && initialDirtyFiles !== undefined && !validBaseline) {
      throw new Error(`Invalid checkout baseline for checklist item ${id}.`);
    }
    const entry: ChecklistItemSidecarMeta = {
      ...(validBaseline ? { initialDirtyFiles } : {}),
      ...(record.checkoutPinned === true ? { checkoutPinned: true } : {}),
      ...(Option.isSome(checkoutAttempt) ? { checkoutAttempt: checkoutAttempt.value } : {}),
      ...(Option.isSome(candidateSource) ? { candidateSource: candidateSource.value } : {}),
      ...(Option.isSome(candidateSourceAdoption)
        ? { candidateSourceAdoption: candidateSourceAdoption.value }
        : {}),
      ...(Option.isSome(candidateIndex) ? { candidateIndex: candidateIndex.value } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(Option.isSome(receipts) ? { capDecisionReceipts: receipts.value } : {}),
      ...(Option.isSome(request) ? { capRequest: request.value } : {}),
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
      ...(entry.checkoutAttempt !== undefined ? { checkoutAttempt: entry.checkoutAttempt } : {}),
      ...(entry.checkoutPinned === true ? { checkoutPinned: true } : {}),
      ...(entry.initialDirtyFiles ? { initialDirtyFiles: entry.initialDirtyFiles } : {}),
      ...(entry.candidateSource !== undefined ? { candidateSource: entry.candidateSource } : {}),
      ...(entry.candidateSourceAdoption !== undefined
        ? { candidateSourceAdoption: entry.candidateSourceAdoption }
        : {}),
      ...(entry.candidateIndex !== undefined ? { candidateIndex: entry.candidateIndex } : {}),
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      ...(entry.capDecisionReceipts !== undefined
        ? { capDecisionReceipts: entry.capDecisionReceipts }
        : {}),
      ...(entry.capRequest !== undefined ? { capRequest: entry.capRequest } : {}),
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

function clearTrippedChecklistClaim(item: ChecklistItem): ChecklistItem {
  if (item.status === "pending" && item.claim === undefined) return item;
  const { claim: _released, ...unclaimed } = item;
  return { ...unclaimed, status: "pending" };
}

const mergeChecklistWithSidecar = (
  items: ReadonlyArray<ChecklistItem>,
  sidecar: ReadonlyMap<string, ChecklistItemSidecarMeta>,
  state: "persisted" | "proposed" = "persisted",
): ReadonlyArray<TeamScratchpadChecklistItem> =>
  items.map((entry) => {
    const meta = sidecar.get(entry.id);
    // The sidecar commits the claim release before its Markdown projection is written.
    const { owner, status, ...item } =
      state === "persisted" && meta?.circuitBreakerTripped === true
        ? clearTrippedChecklistClaim(entry)
        : entry;
    const capExtensionLimit = approvedChecklistCapExtensionLimit(meta);
    const capRequest = meta?.capRequest;
    const continuation =
      capRequest === undefined
        ? undefined
        : pendingCapContinuation(meta?.capDecisionReceipts?.[capRequest.requestId]);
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
      ...(capRequest === undefined
        ? {}
        : {
            capRequest:
              continuation === undefined
                ? capRequest
                : { ...capRequest, continuationPending: true },
          }),
      ...(meta?.capExtensions !== undefined ? { capExtensions: meta.capExtensions } : {}),
      ...(capExtensionLimit !== MAX_ITEM_CAP_EXTENSIONS ? { capExtensionLimit } : {}),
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

export const CHECKLIST_PARTIAL_REVISION_SUFFIX = ":partial";

export function normalizeChecklistExpectedRevision(
  expectedRevision: string | undefined,
): string | undefined {
  if (expectedRevision === undefined) return undefined;
  const trimmed = expectedRevision.trim();
  return trimmed.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX)
    ? trimmed.slice(0, -CHECKLIST_PARTIAL_REVISION_SUFFIX.length)
    : trimmed;
}

const formatChecklistRevisionError = (
  summary: string,
  metadata: {
    readonly error: "revision_conflict" | "expected_revision_required";
    readonly currentRevision: string;
    readonly expectedRevision?: string;
  },
  items: ReadonlyArray<TeamScratchpadChecklistItem>,
  maxBytes = 8_192,
): OrchestratorMcpFailure => {
  const effectiveMaxBytes = Math.max(512, Math.min(8_192, maxBytes));
  const messageFor = (payload: object) => `${summary} ${JSON.stringify(payload)}`;
  const jsonStringBytes = (value: string) => utf8ByteLength(JSON.stringify(value));
  const wireBytes = (message: string) =>
    utf8ByteLength(
      JSON.stringify(new OrchestratorMcpFailure({ code: "invalid_request", message })),
    );
  let message = messageFor({ ...metadata, items });
  if (wireBytes(message) > effectiveMaxBytes) {
    const partialRevision = metadata.currentRevision.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX)
      ? metadata.currentRevision
      : `${metadata.currentRevision}${CHECKLIST_PARTIAL_REVISION_SUFFIX}`;
    const payload = {
      ...metadata,
      currentRevision: partialRevision,
      items: [] as TeamScratchpadChecklistItem[],
      truncated: true,
      totalItems: items.length,
      omittedItemCount: items.length,
      note: 'Use ec_checklist(action="read", offset=..., limit=...) to reconcile all items before retrying.',
    };
    if (
      wireBytes(messageFor(payload)) > effectiveMaxBytes &&
      metadata.expectedRevision !== undefined
    ) {
      payload.expectedRevision = `${metadata.expectedRevision.slice(0, 64)}...`;
    }
    let bytes = wireBytes(messageFor(payload));
    for (const { id, text, status, owner } of items) {
      const slim = { id, text, status, ...(owner === undefined ? {} : { owner }) };
      const addedBytes =
        jsonStringBytes(JSON.stringify(slim)) - 2 + (payload.items.length > 0 ? 1 : 0);
      if (bytes + addedBytes > effectiveMaxBytes) break;
      bytes += addedBytes;
      payload.items.push(slim);
      payload.omittedItemCount--;
    }
    message = messageFor(payload);
  }
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
};

const formatAmbiguousChecklistSelectorMessage = (
  selector: string,
  matchingIds: ReadonlyArray<string>,
  maxBytes = 8_192,
): string => {
  const effectiveMaxBytes = Math.max(512, Math.min(8_192, maxBytes));
  const wireBytes = (message: string) =>
    utf8ByteLength(
      JSON.stringify(new OrchestratorMcpFailure({ code: "invalid_request", message })),
    );
  const fullMessage = `Ambiguous checklist selector '${selector}' matched multiple items (${matchingIds.join(", ")}). Pass an exact 'id' instead.`;
  if (wireBytes(fullMessage) <= effectiveMaxBytes) return fullMessage;

  let displaySelector = selector;
  if (displaySelector.length > 128) {
    let end = 128;
    if (
      displaySelector.charCodeAt(end - 1) >= 0xd800 &&
      displaySelector.charCodeAt(end - 1) <= 0xdbff
    ) {
      end -= 1;
    }
    displaySelector = `${displaySelector.slice(0, end)}...[truncated]`;
  }
  const renderSample = (sample: ReadonlyArray<string>, omitted: number) =>
    sample.length > 0
      ? `Ambiguous checklist selector '${displaySelector}' matched ${matchingIds.length} items (${sample.join(", ")}, and ${omitted} more omitted). Pass an exact 'id' or call ec_checklist(action="read") to inspect item ids.`
      : `Ambiguous checklist selector '${displaySelector}' matched ${matchingIds.length} items (${matchingIds.length} omitted). Pass an exact 'id' or call ec_checklist(action="read") to inspect item ids.`;

  let lo = 0;
  let hi = matchingIds.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (
      wireBytes(renderSample(matchingIds.slice(0, mid), matchingIds.length - mid)) <=
      effectiveMaxBytes
    ) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return renderSample(matchingIds.slice(0, lo), matchingIds.length - lo);
};

const checkChecklistRevision = (input: {
  readonly action: string;
  readonly requireWhenPopulated: boolean;
  readonly expectedRevision?: string | undefined;
  readonly current: AuthoritativeScratchpadFile;
  readonly currentRevision?: string | undefined;
  readonly currentItems: ReadonlyArray<ChecklistItem | TeamScratchpadChecklistItem>;
  readonly maxErrorBytes?: number | undefined;
}): OrchestratorMcpFailure | null => {
  const populated = input.current.exists && input.current.raw.trim().length > 0;
  const currentRevision = input.currentRevision ?? input.current.revision;
  if (input.expectedRevision !== undefined) {
    const expected = input.expectedRevision.trim();
    const isPartial = expected.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX);
    if (isPartial && (input.action === "set" || input.action === "clear")) {
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "A partial checklist snapshot cannot authorize a replacement until every item of this revision has been read in full. Reconcile remaining items and details at this revision and retry, or pass the partial token to an item-scoped mutation.",
      });
    }
    const expectedRevision = normalizeChecklistExpectedRevision(expected)!;
    if (expectedRevision !== currentRevision) {
      return formatChecklistRevisionError(
        "Checklist revision conflict. Reconcile with the current items and retry with the current revision.",
        { error: "revision_conflict", expectedRevision: expected, currentRevision },
        formatChecklistItems(input.currentItems),
        input.maxErrorBytes,
      );
    }
    return null;
  }
  if (input.requireWhenPopulated && populated) {
    return formatChecklistRevisionError(
      `Action '${input.action}' on a populated checklist requires 'expectedRevision'. Reconcile with the current items and retry with the current revision.`,
      { error: "expected_revision_required", currentRevision },
      formatChecklistItems(input.currentItems),
      input.maxErrorBytes,
    );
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
  const read = readScratchpadFile(metaPath);
  const { raw, exists } = yield* options?.strict
    ? read.pipe(Effect.mapError((cause) => toStoreFailure("read", metaPath, cause)))
    : read.pipe(Effect.orElseSucceed(() => ({ raw: "", exists: false })));
  const meta = yield* Effect.try({
    try: () => decodeChecklistMetaJson(raw, options?.strict),
    catch: (cause) => toStoreFailure("decode", metaPath, cause),
  });
  return { metaPath, raw, exists, meta };
});

const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:\//;
const WINDOWS_UNC_ROOT_RE = /^\/\/[^/]+\/[^/]+/;

function normalizeChecklistItemRoot(
  rawRoot: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if (rawRoot === undefined) return undefined;
  const trimmed = rawRoot.trim();
  if (trimmed.length === 0) return undefined;
  const slashes = trimmed.replace(/\\/g, "/");
  let prefix = "";
  let prefixNeedsSlash = false;
  let rest = slashes;
  let caseInsensitive = platform === "win32";
  if (WINDOWS_DRIVE_ROOT_RE.test(slashes)) {
    prefix = slashes.slice(0, 3);
    rest = slashes.slice(3);
    caseInsensitive = true;
  } else {
    const uncMatch = WINDOWS_UNC_ROOT_RE.exec(slashes);
    if (uncMatch !== null) {
      prefix = uncMatch[0];
      prefixNeedsSlash = true;
      rest = slashes.slice(prefix.length);
      caseInsensitive = true;
    } else if (slashes.startsWith("/")) {
      prefix = "/";
      rest = slashes.slice(1);
      caseInsensitive = false;
    }
  }
  const parts: Array<string> = [];
  for (const segment of rest.split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (prefix.length === 0) {
        parts.push("..");
      }
      continue;
    }
    parts.push(segment);
  }
  const collapsed =
    prefix.length === 0
      ? parts.length === 0
        ? "."
        : parts.join("/")
      : parts.length === 0
        ? prefix
        : prefixNeedsSlash
          ? `${prefix}/${parts.join("/")}`
          : `${prefix}${parts.join("/")}`;
  return caseInsensitive ? collapsed.toLowerCase() : collapsed;
}

export function computeSiblingExemptFiles(
  item: TeamScratchpadChecklistItem,
  items: ReadonlyArray<TeamScratchpadChecklistItem>,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const root = normalizeChecklistItemRoot(item.root, platform);
  return canonicalExemptFiles(
    items
      .filter(
        (sibling) =>
          sibling.id !== item.id &&
          sibling.status === "completed" &&
          normalizeChecklistItemRoot(sibling.root, platform) === root,
      )
      .flatMap((sibling) => sibling.files ?? []),
  );
}

const canonicalExemptFiles = (files: ReadonlyArray<string>) =>
  [...new Set(files.filter((file) => file.trim().length > 0))].sort();

export const checkoutPolicy = (
  item: TeamScratchpadChecklistItem,
  destination: string,
  exemptFiles: ReadonlyArray<string> = [],
) =>
  sha256Hex(
    JSON.stringify([
      item.id,
      item.root,
      item.baseSha,
      item.verifyCmd,
      item.text,
      item.acceptanceCriteria,
      item.files,
      destination,
      canonicalExemptFiles(exemptFiles),
    ]),
  );

export const resolveTeamCheckoutDestination = Effect.fn(
  "TeamScratchpadStore.resolveTeamCheckoutDestination",
)(function* (scope: TeamScratchpadScope) {
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  if (Option.isNone(threads)) return undefined;
  const lead = yield* threads.value
    .getThreadShell(scope.teamThreadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (
    lead == null ||
    lead.deletedAt != null ||
    lead.lineage.relationshipToParent === "subagent" ||
    lead.delegatedFrom != null
  )
    return undefined;
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const root =
    lead.worktreePath ??
    (Option.isSome(projects)
      ? Option.getOrUndefined(
          yield* projects.value.get(lead.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
        )?.workspaceRoot
      : undefined);
  if (root === undefined) return undefined;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => undefined));
});

const refreshCheckoutEvidence = Effect.fn("TeamScratchpadStore.refreshCheckoutEvidence")(function* (
  items: ReadonlyArray<TeamScratchpadChecklistItem>,
  meta: ReadonlyMap<string, ChecklistItemSidecarMeta>,
  scope: TeamScratchpadScope,
  allItems = items,
) {
  if (!items.some(({ id }) => meta.get(id)?.checkoutAttempt?.evidence !== undefined)) return items;
  const hostPlatform = yield* HostProcess.Platform;
  const itemIds = items.map(({ id }) => id);
  const keysBefore = yield* Effect.result(readLatestImplementationKeys(scope, itemIds));
  const git = yield* Effect.serviceOption(GitVcsDriver);
  const rootBefore = yield* resolveTeamCheckoutDestination(scope);
  const revision =
    rootBefore !== undefined &&
    Option.isSome(git) &&
    items.some(({ id }) => meta.get(id)?.checkoutAttempt?.evidence?.root === rootBefore)
      ? yield* captureCheckoutRevision(git.value.execute, rootBefore)
      : null;
  const rootAfter = yield* resolveTeamCheckoutDestination(scope);
  const keysAfter = yield* Effect.result(readLatestImplementationKeys(scope, itemIds));
  return items.map((item) => {
    const attempt = meta.get(item.id)?.checkoutAttempt;
    const evidence = attempt?.evidence;
    if (attempt === undefined || evidence === undefined) return item;
    const freshness: CheckoutEvidence["freshness"] =
      rootBefore !== rootAfter || (rootAfter !== undefined && rootAfter !== evidence.root)
        ? "stale"
        : Result.isFailure(keysBefore) || Result.isFailure(keysAfter)
          ? "unknown"
          : (keysBefore.success.get(item.id) ?? "") !== (keysAfter.success.get(item.id) ?? "") ||
              (keysAfter.success.get(item.id) ?? "") !== (attempt.implementationKey ?? "") ||
              attempt.policy !==
                checkoutPolicy(
                  item,
                  evidence.root,
                  computeSiblingExemptFiles(item, allItems, hostPlatform),
                ) ||
              (revision !== null &&
                (revision.headSha !== evidence.headSha || revision.digest !== evidence.digest))
            ? "stale"
            : revision === null
              ? "unknown"
              : evidence.freshness;
    return { ...item, checkoutEvidence: { ...evidence, freshness } };
  });
});

type CheckoutAttemptBinding = { readonly root: string; readonly policy: string };

export type CheckoutAttemptFence = CheckoutAttemptBinding & {
  readonly token: string;
  readonly evidence?: CheckoutEvidence;
  readonly revalidateEvidence?: (evidence: CheckoutEvidence) => Effect.Effect<CheckoutEvidence>;
};

const publishCheckoutEvidence = Effect.fn("TeamScratchpadStore.publishCheckoutEvidence")(function* (
  scope: TeamScratchpadScope,
  metaPath: string,
  meta: Map<string, ChecklistItemSidecarMeta>,
  itemId: string,
  fence?: CheckoutAttemptFence,
) {
  let evidence = fence?.evidence;
  const item = meta.get(itemId);
  const attempt = item?.checkoutAttempt;
  const revalidate = fence?.revalidateEvidence;
  if (evidence === undefined || attempt === undefined || revalidate === undefined) {
    yield* publishTeamFile(scope.dir, metaPath, encodeChecklistMetaJson(meta));
    return evidence;
  }

  const publish = (value: CheckoutEvidence) => {
    meta.set(itemId, { ...item, checkoutAttempt: { ...attempt, evidence: value } });
    return publishTeamFile(scope.dir, metaPath, encodeChecklistMetaJson(meta));
  };
  if (evidence.freshness === "current") evidence = yield* revalidate(evidence);
  yield* publish(evidence);
  if (evidence.freshness === "current") {
    evidence = yield* revalidate(evidence);
    if (evidence.freshness !== "current") yield* publish(evidence);
  }
  return evidence;
});

function matchesCheckoutAttempt(
  item: TeamScratchpadChecklistItem | undefined,
  attempt: CheckoutAttemptState | undefined,
  fence: CheckoutAttemptFence,
  implementationKey: string,
  exemptFiles: ReadonlyArray<string>,
): boolean {
  return (
    item !== undefined &&
    attempt?.token === fence.token &&
    attempt.evidence === undefined &&
    attempt.policy === fence.policy &&
    checkoutPolicy(item, fence.root, exemptFiles) === fence.policy &&
    (attempt.implementationKey ?? "") === implementationKey &&
    (fence.evidence === undefined ||
      (fence.evidence.root === fence.root && fence.evidence.baseSha === item.baseSha))
  );
}

// Checkout writers hold the checklist lock first. Receipt writers never take it.
const withChecklistReceiptLock = <A, E, R>(
  scope: TeamScratchpadScope,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(resolveCanonicalLockKey(scope.receiptsPath), (key) =>
    withFileMutationLock(key, effect),
  );

const withCheckoutAttempt = Effect.fn("TeamScratchpadStore.withCheckoutAttempt")(function* <A>(
  scope: TeamScratchpadScope,
  itemId: string,
  update: (
    item: TeamScratchpadChecklistItem | undefined,
    previous: ChecklistItemSidecarMeta | undefined,
    implementationKey: string,
    exemptFiles: ReadonlyArray<string>,
  ) => { readonly result: A; readonly next?: ChecklistItemSidecarMeta },
  fence?: CheckoutAttemptFence,
) {
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    withChecklistReceiptLock(
      scope,
      Effect.gen(function* () {
        const sidecar = yield* readChecklistSidecar(scope, { strict: true });
        const allItems = mergeChecklistWithSidecar(
          parseScratchpad(current.raw).checklist,
          sidecar.meta,
        );
        const item = allItems.find(({ id }) => id === itemId);
        const hostPlatform = yield* HostProcess.Platform;
        const exemptFiles =
          item === undefined ? [] : computeSiblingExemptFiles(item, allItems, hostPlatform);
        const keys = yield* readLatestImplementationKeys(scope, [itemId]);
        const { result, next } = update(
          item,
          sidecar.meta.get(itemId),
          keys.get(itemId) ?? "",
          exemptFiles,
        );
        let checkoutEvidence: CheckoutEvidence | undefined;
        if (next !== undefined) {
          const meta = new Map(sidecar.meta);
          meta.set(itemId, next);
          checkoutEvidence = yield* publishCheckoutEvidence(
            scope,
            sidecar.metaPath,
            meta,
            itemId,
            fence,
          );
        }
        return { result: { value: result, checkoutEvidence } };
      }),
    ),
  );
});

export const startCheckoutEvidence = Effect.fn("TeamScratchpadStore.startCheckoutEvidence")(
  function* (scope: TeamScratchpadScope, itemId: string, binding: CheckoutAttemptBinding) {
    const { value: token } = yield* withCheckoutAttempt(
      scope,
      itemId,
      (item, previous, implementationKey, exemptFiles) => {
        if (
          item === undefined ||
          checkoutPolicy(item, binding.root, exemptFiles) !== binding.policy
        ) {
          return { result: undefined };
        }
        const token = NodeCrypto.randomUUID();
        return {
          result: token,
          next: {
            ...previous,
            checkoutAttempt: { token, policy: binding.policy, implementationKey },
          },
        };
      },
    );
    if (token === undefined) return yield* supersededCheckoutFailure();
    return token;
  },
);

const supersededCheckoutFailure = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Checkout verification was superseded or its policy changed.",
  });

export const isCheckoutAttemptActive = Effect.fn("TeamScratchpadStore.isCheckoutAttemptActive")(
  function* (scope: TeamScratchpadScope, itemId: string, fence: CheckoutAttemptFence) {
    const { value } = yield* withCheckoutAttempt(
      scope,
      itemId,
      (item, previous, implementationKey, exemptFiles) => ({
        result: matchesCheckoutAttempt(
          item,
          previous?.checkoutAttempt,
          fence,
          implementationKey,
          exemptFiles,
        ),
      }),
    );
    return value;
  },
);

export const recordCheckoutEvidenceWithResult = Effect.fn(
  "TeamScratchpadStore.recordCheckoutEvidence",
)(function* (
  scope: TeamScratchpadScope,
  itemId: string,
  fence: CheckoutAttemptFence & { readonly evidence: CheckoutEvidence },
) {
  const { checkoutEvidence } = yield* withCheckoutAttempt(
    scope,
    itemId,
    (item, previous, implementationKey, exemptFiles) => {
      const attempt = previous?.checkoutAttempt;
      if (
        attempt === undefined ||
        !matchesCheckoutAttempt(item, attempt, fence, implementationKey, exemptFiles)
      ) {
        return { result: false };
      }
      return {
        result: true,
        next: { ...previous, checkoutAttempt: { ...attempt, evidence: fence.evidence } },
      };
    },
    fence,
  );
  if (checkoutEvidence === undefined) return yield* supersededCheckoutFailure();
  return checkoutEvidence;
});

export const recordCheckoutEvidence = (
  ...args: Parameters<typeof recordCheckoutEvidenceWithResult>
) => recordCheckoutEvidenceWithResult(...args).pipe(Effect.asVoid);

export const cancelCheckoutEvidence = Effect.fn("TeamScratchpadStore.cancelCheckoutEvidence")(
  function* (scope: TeamScratchpadScope, itemId: string, token: string) {
    yield* withTeamFileMutation(scope.dir, scope.checklistPath, () =>
      Effect.gen(function* () {
        const sidecar = yield* readChecklistSidecar(scope, { strict: true });
        const previous = sidecar.meta.get(itemId);
        if (previous?.checkoutAttempt?.token === token) {
          const { checkoutAttempt: _attempt, ...next } = previous;
          const meta = new Map(sidecar.meta);
          meta.set(itemId, next);
          yield* publishTeamFile(scope.dir, sidecar.metaPath, encodeChecklistMetaJson(meta));
        }
        return { result: undefined };
      }),
    );
  },
);

const readCandidateReviewEvidence = Effect.fn("TeamScratchpadStore.readCandidateReviewEvidence")(
  function* (
    scope: TeamScratchpadScope,
    item: TeamScratchpadChecklistItem,
    meta: ChecklistItemSidecarMeta | undefined,
  ): Effect.fn.Return<
    CandidateReviewEvidence | undefined,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const index = meta?.candidateIndex;
    const targetReceiptId = index?.selectedReceiptId;
    if (meta === undefined || index === undefined || targetReceiptId == null) return undefined;
    const review = index.reviewOutcomes.findLast(
      (entry) => entry.targetReceiptId === targetReceiptId,
    );
    const replayReceiptId = review?.replayReceiptId;
    const target = yield* Effect.result(
      readIndexedCandidateReceipt(scope, item.id, targetReceiptId),
    );
    if (Result.isFailure(target)) return { targetReceiptId, status: "stale" };
    const { commit, tree } = target.success.receipt;
    const evidence = {
      targetReceiptId,
      commit,
      tree,
      ...(replayReceiptId === undefined ? {} : { replayReceiptId }),
    };
    if (review?.outcome !== "pass") {
      const policy = yield* Effect.result(
        validateCurrentCandidatePolicy(scope, item, meta.candidateSource, target.success.manifest),
      );
      if (Result.isFailure(policy) || review?.outcome === "rejected") {
        return { ...evidence, status: "stale" };
      }
      return { ...evidence, status: review === undefined ? "pending" : "failed" };
    }
    const passed =
      replayReceiptId !== undefined &&
      (yield* validateApprovedCandidateReview(
        scope,
        item,
        meta,
        {
          settlementKey: review.settlementKey,
          taskId: review.taskId,
          targetReceiptId,
          replayReceiptId,
        },
        target.success,
      ));
    return { ...evidence, status: passed ? "passed" : "stale" };
  },
);

const projectChecklistEvidence = Effect.fn("TeamScratchpadStore.projectChecklistEvidence")(
  function* (
    scope: TeamScratchpadScope,
    items: ReadonlyArray<TeamScratchpadChecklistItem>,
    meta: ReadonlyMap<string, ChecklistItemSidecarMeta>,
  ) {
    const refreshed = yield* refreshCheckoutEvidence(items, meta, scope);
    return yield* Effect.forEach(refreshed, (item) =>
      readCandidateReviewEvidence(scope, item, meta.get(item.id)).pipe(
        Effect.map((candidateReview) =>
          candidateReview === undefined ? item : { ...item, candidateReview },
        ),
      ),
    );
  },
);

const readTeamChecklistUnlocked = Effect.fn("TeamScratchpadStore.readTeamChecklistUnlocked")(
  function* (
    scope: TeamScratchpadScope,
    options?: {
      readonly strict?: boolean;
      readonly candidateItemId?: string;
      readonly projectEvidence?: boolean;
      readonly baselineItemId?: string;
    },
  ) {
    yield* assertConfinedTeamFile(scope.dir, scope.checklistPath);
    const current = yield* readScratchpadFile(scope.checklistPath).pipe(
      Effect.mapError((cause) => toStoreFailure("read", scope.checklistPath, cause)),
    );
    const sidecar = yield* readChecklistSidecar(scope, options);
    const parsed = parseScratchpad(current.raw);
    const items = mergeChecklistWithSidecar(parsed.checklist, sidecar.meta);
    const merged =
      options?.projectEvidence === false
        ? items
        : yield* projectChecklistEvidence(scope, items, sidecar.meta);
    const candidateMeta =
      options?.candidateItemId === undefined
        ? undefined
        : sidecar.meta.get(options.candidateItemId);
    const { candidateSource, candidateSourceAdoption, candidateIndex } = candidateMeta ?? {};
    const initialDirtyFiles =
      options?.baselineItemId === undefined
        ? undefined
        : sidecar.meta.get(options.baselineItemId)?.initialDirtyFiles;
    return {
      ...buildChecklistResult(scope.checklistPath, current.raw, merged, sidecar.raw),
      ...(initialDirtyFiles ? { initialDirtyFiles } : {}),
      ...(candidateSource !== undefined ? { candidateSource } : {}),
      ...(candidateSourceAdoption !== undefined ? { candidateSourceAdoption } : {}),
      ...(options?.candidateItemId === undefined
        ? {}
        : { candidateReceiptRequired: candidateIndex?.selectedReceiptId != null }),
    };
  },
);

const withChecklistSnapshot = Effect.fn("TeamScratchpadStore.withChecklistSnapshot")(function* <
  A,
  E,
  R,
>(scope: TeamScratchpadScope, read: Effect.Effect<A, E, R>) {
  const lockKey = yield* resolveCanonicalLockKey(scope.checklistPath);
  return yield* withFileMutationLock(lockKey, read);
});

export const readTeamChecklist = Effect.fn("TeamScratchpadStore.readTeamChecklist")(
  (scope: TeamScratchpadScope, options?: Parameters<typeof readTeamChecklistUnlocked>[1]) =>
    withChecklistSnapshot(scope, readTeamChecklistUnlocked(scope, options)),
);

export const readTeamChecklistWithGeneration = Effect.fn(
  "TeamScratchpadStore.readTeamChecklistWithGeneration",
)(function* (
  scope: TeamScratchpadScope,
  options?: { readonly strict?: boolean; readonly candidateItemId?: string },
) {
  const lockKey = yield* resolveCanonicalLockKey(scope.checklistPath);
  return yield* withFileMutationLock(
    lockKey,
    Effect.gen(function* () {
      const checklist = yield* readTeamChecklistUnlocked(scope, options);
      const writeGeneration = getOrInitChecklistWriteGeneration(lockKey);
      return { checklist, writeGeneration };
    }),
  );
});

export type ChecklistPartialRevisionAuthorization = "authorized" | "conflict" | "unreconciled";

export interface ChecklistPartialRevisionAuthorizationContext {
  readonly expectedRevision: string;
  readonly normalizedExpectedRevision: string;
  readonly currentRevision: string;
  readonly writeGeneration: number;
}

export interface MutateTeamChecklistOptions {
  readonly authorizePartialRevision?: (
    context: ChecklistPartialRevisionAuthorizationContext,
  ) => ChecklistPartialRevisionAuthorization;
  readonly maxErrorBytes?: number | undefined;
}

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
  readonly onlyCompleted?: boolean | undefined;
  readonly expectedRevision?: string | undefined;
  readonly authorizedCandidateRoots?: ReadonlyMap<string, string> | undefined;
}

const buildItemsWithStableIds = (
  inputs: ReadonlyArray<TeamChecklistItemInput>,
  allocateId: () => string,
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
      id = allocateId();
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

function evidenceIdentity(entry: VerificationEvidence): string {
  return JSON.stringify(
    Object.entries(entry)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

// Candidate evidence is host-owned; callers may only echo entries that are already persisted.
function hasForgedCandidateEvidence(
  previous: ChecklistItemSidecarMeta | undefined,
  incoming: ReadonlyArray<VerificationEvidence> | undefined,
): boolean {
  const supplied = (incoming ?? []).filter((entry) => entry.candidateReceiptId !== undefined);
  if (supplied.length === 0) return false;
  const persisted = new Set(
    [
      ...(previous?.verificationEvidence ?? []),
      ...(previous?.candidateIndex?.priorEvidence ?? []),
    ].map(evidenceIdentity),
  );
  return supplied.some((entry) => !persisted.has(evidenceIdentity(entry)));
}

const FORGED_CANDIDATE_EVIDENCE_MESSAGE =
  "Checklist verificationEvidence cannot supply candidateReceiptId; candidate evidence is recorded by the host.";

function mergeVerificationEvidence(
  existing: ReadonlyArray<VerificationEvidence> | undefined,
  incoming: ReadonlyArray<VerificationEvidence> | undefined,
): ReadonlyArray<VerificationEvidence> | undefined {
  if (incoming === undefined || incoming.length === 0) return existing;
  const combined: Array<VerificationEvidence> = [...(existing ?? [])];
  for (const item of incoming) {
    const duplicate = combined.some((candidate) => {
      if (item.candidateReceiptId !== undefined || candidate.candidateReceiptId !== undefined) {
        return (
          candidate.kind === item.kind && candidate.candidateReceiptId === item.candidateReceiptId
        );
      }
      return (
        (item.receiptId !== undefined && candidate.receiptId === item.receiptId) ||
        (candidate.kind === item.kind &&
          candidate.passed === item.passed &&
          candidate.summary === item.summary &&
          candidate.command === item.command &&
          candidate.recordedAt === item.recordedAt)
      );
    });
    if (!duplicate) {
      combined.push(item);
    }
  }
  return combined.slice(-MAX_VERIFICATION_EVIDENCE_PER_ITEM);
}

function archiveChecklistEvidence(
  index: CandidateIndex | undefined,
  ...batches: ReadonlyArray<ReadonlyArray<VerificationEvidence> | undefined>
): CandidateIndex | undefined {
  const priorEvidence = [...(index?.priorEvidence ?? [])];
  const candidateReceipts = new Set(index?.attempts.map(({ receiptId }) => receiptId));
  const identity = (entry: VerificationEvidence) => {
    const legacyCandidateReceiptId =
      entry.kind === "diff_verified" &&
      entry.receiptId !== undefined &&
      candidateReceipts.has(entry.receiptId) &&
      /^Candidate verification (?:passed|failed|cancelled)\.$/u.test(entry.summary)
        ? entry.receiptId
        : undefined;
    const candidateReceiptId = entry.candidateReceiptId ?? legacyCandidateReceiptId;
    return candidateReceiptId === undefined
      ? JSON.stringify([
          entry.kind,
          entry.passed,
          entry.summary,
          entry.recordedAt,
          entry.command,
          entry.receiptId,
          entry.verifierRole,
        ])
      : JSON.stringify([entry.kind, candidateReceiptId]);
  };
  const seen = new Set(priorEvidence.map(identity));
  for (const batch of batches) {
    for (const entry of batch ?? []) {
      const key = identity(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      priorEvidence.push(entry);
    }
  }
  if (priorEvidence.length === (index?.priorEvidence.length ?? 0)) return index;
  return { ...(index ?? emptyCandidateIndex()), priorEvidence };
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

  let candidateIndex = previous?.candidateIndex;
  let verificationEvidence = previous?.verificationEvidence;
  if (patch.verificationEvidence !== undefined) {
    if (patch.verificationEvidence.length > MAX_VERIFICATION_EVIDENCE_PER_ITEM) {
      return {
        ok: false,
        code: "invalid_request",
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
    candidateIndex = archiveChecklistEvidence(candidateIndex, verificationEvidence, decoded);
    verificationEvidence = mergeVerificationEvidence(verificationEvidence, decoded);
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
    ...(previous?.checkoutPinned === true ? { checkoutPinned: true } : {}),
    ...(previous?.checkoutAttempt !== undefined
      ? { checkoutAttempt: previous.checkoutAttempt }
      : {}),
    ...(candidateIndex !== undefined ? { candidateIndex } : {}),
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
    ...(previous?.capDecisionReceipts !== undefined
      ? { capDecisionReceipts: previous.capDecisionReceipts }
      : {}),
    ...(previous?.capRequest !== undefined ? { capRequest: previous.capRequest } : {}),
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

function deriveVerifiedReceiptStatus(
  receipt: CompletionReceiptSummary,
): CompletionReceiptSummary["status"] {
  if (receipt.status !== "passed") return receipt.status;
  const { finalEditEpoch, files, checks } = receipt;
  if (
    finalEditEpoch !== undefined &&
    checks.some(({ editEpoch }) => editEpoch !== undefined && editEpoch > finalEditEpoch)
  ) {
    return "failed";
  }
  return deriveCompletionReceiptStatus({
    terminalStatus: "completed",
    fileCount: files.length,
    recorded: checks.map((check) => ({
      check,
      editEpoch:
        files.length === 0
          ? (check.editEpoch ?? finalEditEpoch ?? 0)
          : finalEditEpoch === undefined
            ? -1
            : (check.editEpoch ?? -1),
    })),
    finalEditEpoch: finalEditEpoch ?? 0,
  });
}

type VerifiedReceipt = {
  readonly receipt: CompletionReceiptSummary;
  readonly status: CompletionReceiptSummary["status"];
  readonly role: string | null | undefined;
};

function receiptToVerificationEvidence(
  receipt: CompletionReceiptSummary,
  fallbackIso: string,
  status = deriveVerifiedReceiptStatus(receipt),
): VerificationEvidence {
  const checkSummary =
    receipt.checks.length > 0
      ? receipt.checks.map((c) => `${c.source}:exit=${c.exitCode}`).join(", ")
      : `${receipt.files.length} files`;
  const summary = `Completion receipt ${receipt.id} (${status}): ${checkSummary}`.slice(0, 1_000);
  const verifierRole = receipt.ownerRole?.trim();
  const recordedAt =
    parseUtcIsoTimestamp(receipt.completedAt) !== null ? receipt.completedAt : fallbackIso;
  return {
    kind: "completion_receipt",
    passed: status === "passed",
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
  readonly verifiedReceiptsById: ReadonlyMap<string, VerifiedReceipt>;
  readonly receiptHistoryUnreadable: boolean;
  readonly taskHistoryUnreadable: boolean;
  readonly latestImplementationByItem: ReadonlyMap<
    string,
    { readonly receiptId: string; readonly passed: boolean }
  >;
  readonly hasEditedImplementationByItem: ReadonlySet<string>;
  readonly checkoutPinnedItemIds: ReadonlySet<string>;
  readonly verifiedCandidateReview?:
    | { readonly itemId: string; readonly candidateReceiptId: string }
    | undefined;
  readonly reason?: string | undefined;
}): string | ScratchpadValidationError | null {
  const {
    nextItems,
    previousItems,
    action,
    requireEvidence,
    explicitEvidenceItemIds,
    verifiedReceiptsById,
    latestImplementationByItem,
    receiptHistoryUnreadable,
    taskHistoryUnreadable,
    reason,
  } = input;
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
        const implementation = latestImplementationByItem.get(item.id);
        const implPassed = implementation?.passed === true;
        const checkoutReady =
          item.checkoutEvidence?.freshness === "current" &&
          item.checkoutEvidence.outcome === "passed";
        const acceptedCandidate = input.verifiedCandidateReview?.itemId === item.id;
        if (
          !acceptedCandidate &&
          input.checkoutPinnedItemIds.has(item.id) &&
          (input.hasEditedImplementationByItem.has(item.id) ||
            receiptHistoryUnreadable ||
            taskHistoryUnreadable) &&
          !checkoutReady
        ) {
          return verificationEvidenceRejection(
            `Cannot complete checklist item '${item.id}' without current integrated checkout verification. Run ec_verify_diff from the lead checkout with only checklistItemId '${item.id}'. Resolve any failures and retry completion after a current pass.`,
          );
        }
        if (
          !acceptedCandidate &&
          !checkoutReady &&
          (receiptHistoryUnreadable || taskHistoryUnreadable)
        ) {
          return verificationEvidenceRejection(
            `Cannot complete checklist item '${item.id}' without passing verificationEvidence because authoritative completion receipt or task history could not be read.`,
          );
        }
        if (!acceptedCandidate && !checkoutReady && implementation !== undefined && !implPassed) {
          return verificationEvidenceRejection(
            `Cannot complete checklist item '${item.id}' because its latest implementation receipt did not pass verification.`,
          );
        }
        const hasPassingEvidence =
          checkoutReady ||
          implPassed ||
          evidence.some((entry) => {
            const verified =
              entry.receiptId === undefined ? undefined : verifiedReceiptsById.get(entry.receiptId);
            const receiptPassed =
              verified?.receipt.checklistItemId === item.id && verified.status === "passed";
            if (entry.kind === "completion_receipt") {
              return (
                entry.receiptId !== undefined &&
                (implementation === undefined || entry.receiptId === implementation.receiptId) &&
                receiptPassed
              );
            }
            if (entry.candidateReceiptId !== undefined) {
              return (
                entry.passed &&
                entry.kind === "independent_review" &&
                input.verifiedCandidateReview?.itemId === item.id &&
                input.verifiedCandidateReview.candidateReceiptId === entry.candidateReceiptId
              );
            }
            if (entry.receiptId !== undefined) {
              return (
                entry.passed &&
                receiptPassed &&
                (entry.kind === "independent_review"
                  ? isReviewOwnerRole(verified?.role) &&
                    (implementation === undefined || implPassed)
                  : !isReviewOwnerRole(verified?.role) &&
                    (implementation === undefined || entry.receiptId === implementation.receiptId))
              );
            }
            return entry.passed && (implementation === undefined || implPassed);
          });
        if (requireEvidence && !hasPassingEvidence) {
          return verificationEvidenceRejection(
            `Cannot complete checklist item '${item.id}' without passing verificationEvidence (or a passing CompletionReceipt).`,
          );
        }
        if (explicitEvidenceItemIds.has(item.id) && evidence.length > 0 && !hasPassingEvidence) {
          return verificationEvidenceRejection(
            `Cannot complete checklist item '${item.id}' because all provided verificationEvidence failed.`,
          );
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

export const readChecklistSourceDirectory = Effect.fn(
  "TeamScratchpadStore.readChecklistSourceDirectory",
)(
  function* (configuredRoot: string) {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(configuredRoot);
    const info = yield* fs.lstat(root);
    if (info.type !== "Directory" || Option.isNone(info.ino) || info.ino.value === 0n) {
      return undefined;
    }
    return { root, directoryId: `${info.dev}:${info.ino.value}` };
  },
  Effect.orElseSucceed(() => undefined),
);

const canonicalizeOptionalTeamRoot = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const canonical = canonicalizeTeamRootPath(raw);
  return canonical.length > 0 ? canonical : raw;
};

function toPersistedReceiptTaskBinding(
  task: TeamDelegatedTaskContext,
): PersistedReceiptTaskBinding {
  const { checklistItemId, childThreadId, ownerRole, fixForReviewTaskId } = task;
  return {
    ...(checklistItemId === undefined ? {} : { checklistItemId }),
    childThreadId,
    ...(ownerRole === undefined ? {} : { ownerRole }),
    ...(fixForReviewTaskId === undefined ? {} : { fixForReviewTaskId }),
    requiresWorktreePatch: requiresWorktreeReceiptPatch(task),
  };
}

function resolveEffectiveReceiptTask(
  taskId: NodeId,
  tasksById: ReadonlyMap<NodeId, TeamDelegatedTaskContext>,
  taskBindingsByTaskId: ReadonlyMap<NodeId, PersistedReceiptTaskBinding>,
): PersistedReceiptTaskBinding | undefined {
  const task = tasksById.get(taskId);
  return task === undefined
    ? taskBindingsByTaskId.get(taskId)
    : toPersistedReceiptTaskBinding(task);
}

function resolveReceiptTask(
  record: TeamCompletionReceiptRecord,
  task: PersistedReceiptTaskBinding | undefined,
) {
  return {
    ownerRole: task?.ownerRole ?? record.taskOwnerRole,
    fixForReviewTaskId:
      task?.fixForReviewTaskId !== undefined
        ? task.fixForReviewTaskId
        : record.taskFixForReviewTaskId,
  };
}

function isImplementationReceipt(
  ownerRole: string | null | undefined,
  task?: {
    readonly ownerRole?: string | undefined;
    readonly fixForReviewTaskId?: NodeId | null | undefined;
  },
): boolean {
  const persistedRole = task?.ownerRole?.trim() || ownerRole?.trim();
  return persistedRole
    ? isImplementationOwnerRole(persistedRole)
    : task?.fixForReviewTaskId !== undefined;
}

function latestImplementationRecords(
  records: ReadonlyArray<TeamCompletionReceiptRecord>,
  getTask: (taskId: NodeId) => PersistedReceiptTaskBinding | undefined,
  itemIds: ReadonlySet<string>,
) {
  const latest = new Map<string, TeamCompletionReceiptRecord>();
  for (const record of records) {
    const { checklistItemId, taskId, ownerRole } = record.receipt;
    if (
      checklistItemId === undefined ||
      !itemIds.has(checklistItemId) ||
      !isImplementationReceipt(ownerRole, resolveReceiptTask(record, getTask(taskId)))
    )
      continue;
    const previous = latest.get(checklistItemId);
    if (
      previous === undefined ||
      isLaterReceipt(record.receipt, previous.receipt, record.sequence, previous.sequence)
    ) {
      latest.set(checklistItemId, record);
    }
  }
  return latest;
}

function computeImplementationReceiptKey(
  record: TeamCompletionReceiptRecord,
  task: PersistedReceiptTaskBinding | undefined,
) {
  const { ownerRole, fixForReviewTaskId } = resolveReceiptTask(record, task);
  return hashReceiptFields(record, [
    ownerRole ?? record.receipt.ownerRole ?? null,
    fixForReviewTaskId ?? null,
    record.terminalKey ?? null,
  ]);
}

function computeReceiptContentKey(record: TeamCompletionReceiptRecord) {
  return hashReceiptFields(record, [record.receipt.ownerRole ?? null]);
}

function hashReceiptFields(
  record: TeamCompletionReceiptRecord,
  classificationFields: ReadonlyArray<string | null>,
) {
  const { receipt } = record;
  return sha256Hex(
    JSON.stringify([
      receipt.id,
      receipt.taskId,
      receipt.childThreadId,
      receipt.checklistItemId ?? null,
      ...classificationFields,
      receipt.baseSha,
      receipt.headSha,
      receipt.root,
      receipt.files,
      record.exactFiles ?? null,
      receipt.additions,
      receipt.deletions,
      receipt.status,
      deriveVerifiedReceiptStatus(receipt),
      receipt.finalEditEpoch ?? null,
      receipt.checks.map((check) => [
        check.source,
        check.editEpoch ?? null,
        check.exitCode,
        check.durationMs ?? null,
        check.errorCount,
        check.warningCount,
        check.summary ?? null,
      ]),
      receipt.completedAt,
      record.patchFile ?? null,
      record.patchSha256 ?? null,
    ]),
  );
}

const receiptTimestamp = (receipt: { readonly completedAt: string }) =>
  parseUtcIsoTimestamp(receipt.completedAt) ?? -Infinity;

function isLaterReceipt(
  incoming: { readonly completedAt: string },
  previous: { readonly completedAt: string },
  incomingSequence = 0,
  previousSequence = 0,
): boolean {
  const incomingTime = receiptTimestamp(incoming);
  const previousTime = receiptTimestamp(previous);
  return (
    incomingTime > previousTime ||
    (incomingTime === previousTime && incomingSequence > previousSequence)
  );
}

function resolveAuthoritativeImplementation(
  itemId: string,
  records: ReadonlyArray<TeamCompletionReceiptRecord>,
  liveLatest: ReadonlyMap<string, TeamCompletionReceiptRecord>,
  saved: PersistedLatestImplementation | undefined,
  getTask: (taskId: NodeId) => PersistedReceiptTaskBinding | undefined,
): TeamCompletionReceiptRecord | PersistedLatestImplementation | undefined {
  const live = liveLatest.get(itemId);
  if (saved === undefined) return live;
  if (live !== undefined && isLaterReceipt(live.receipt, saved, live.sequence, saved.sequence)) {
    return live;
  }
  return (
    records.find(
      (record) =>
        record.receipt.id === saved.receiptId &&
        record.receipt.taskId === saved.taskId &&
        record.sequence === saved.sequence &&
        record.receipt.checklistItemId === itemId &&
        isImplementationReceipt(
          record.receipt.ownerRole,
          resolveReceiptTask(record, getTask(record.receipt.taskId)),
        ),
    ) ?? saved
  );
}

const readLatestImplementationKeys = Effect.fn("TeamScratchpadStore.readLatestImplementationKeys")(
  function* (scope: TeamScratchpadScope, itemIds: ReadonlyArray<string>) {
    const [{ records, latestImplementationByItem: persisted, taskBindingsByTaskId }, tasks] =
      yield* Effect.all([
        readTeamCompletionReceiptFile(scope, { strict: true }),
        readTeamDelegatedTaskBudgetHistory(scope),
      ]);
    const tasksById = new Map(tasks.map((task) => [task.taskId, task]));
    const getTask = (taskId: NodeId) =>
      resolveEffectiveReceiptTask(taskId, tasksById, taskBindingsByTaskId);
    const latest = latestImplementationRecords(records, getTask, new Set(itemIds));
    return new Map(
      itemIds.map((id) => {
        const record = resolveAuthoritativeImplementation(
          id,
          records,
          latest,
          persisted.get(id),
          getTask,
        );
        return [
          id,
          record !== undefined && "receipt" in record
            ? computeImplementationReceiptKey(record, getTask(record.receipt.taskId))
            : (record?.implementationKey ?? ""),
        ];
      }),
    );
  },
);

function matchesReceiptTask(
  task: PersistedReceiptTaskBinding | undefined,
  checklistItemId: string | undefined,
  childThreadId: ThreadId | null | undefined,
  hasSavedPatch: boolean,
): boolean {
  return (
    task === undefined ||
    (task.checklistItemId === checklistItemId &&
      (task.childThreadId == null || task.childThreadId === childThreadId) &&
      (!task.requiresWorktreePatch || hasSavedPatch))
  );
}

const linkMatchingCompletionReceipts = Effect.fn(
  "TeamScratchpadStore.linkMatchingCompletionReceipts",
)(function* (
  scope: TeamScratchpadScope,
  newlyCompletedIds: ReadonlyArray<string>,
  nextSidecar: Map<string, ChecklistItemSidecarMeta>,
) {
  const verifiedReceiptsById = new Map<string, VerifiedReceipt>();
  const result = {
    linkedAny: false,
    verifiedReceiptsById,
    hasEditedImplementationByItem: new Set<string>(),
    latestImplementationByItem: new Map<
      string,
      { readonly receiptId: string; readonly passed: boolean }
    >(),
    receiptHistoryUnreadable: false,
    taskHistoryUnreadable: false,
  };
  if (newlyCompletedIds.length === 0) return result;
  const [receiptFile, tasks] = yield* Effect.all([
    Effect.result(readTeamCompletionReceiptFile(scope, { strict: true })),
    Effect.result(readTeamDelegatedTaskBudgetHistory(scope)),
  ]);
  result.receiptHistoryUnreadable = Result.isFailure(receiptFile);
  result.taskHistoryUnreadable = Result.isFailure(tasks);
  if (Result.isFailure(receiptFile)) return result;

  const {
    records,
    editedImplementationItemIds,
    latestImplementationByItem: persistedLatest,
    taskBindingsByTaskId,
  } = receiptFile.success;
  const receiptIdCounts = new Map<string, number>();
  for (const { receipt } of records) {
    receiptIdCounts.set(receipt.id, (receiptIdCounts.get(receipt.id) ?? 0) + 1);
  }
  const completedIds = new Set(newlyCompletedIds);
  for (const id of editedImplementationItemIds) {
    if (completedIds.has(id)) result.hasEditedImplementationByItem.add(id);
  }
  const tasksById = new Map(
    Result.isSuccess(tasks) ? tasks.success.map((task) => [task.taskId, task] as const) : [],
  );
  const getTask = (taskId: NodeId) =>
    resolveEffectiveReceiptTask(taskId, tasksById, taskBindingsByTaskId);
  const liveLatest = latestImplementationRecords(records, getTask, completedIds);
  const referencedReceiptIds = new Set<string>();
  for (const id of completedIds) {
    for (const entry of nextSidecar.get(id)?.verificationEvidence ?? []) {
      if (entry.receiptId !== undefined) referencedReceiptIds.add(entry.receiptId);
    }
  }
  for (const record of records) {
    const { receipt } = record;
    const { id, taskId, checklistItemId, ownerRole } = receipt;
    const task = getTask(taskId);
    const receiptTask = resolveReceiptTask(record, task);
    if (
      checklistItemId !== undefined &&
      completedIds.has(checklistItemId) &&
      receipt.files.length > 0 &&
      isImplementationReceipt(ownerRole, receiptTask)
    ) {
      result.hasEditedImplementationByItem.add(checklistItemId);
    }
    if (
      !referencedReceiptIds.has(id) &&
      (checklistItemId === undefined || !completedIds.has(checklistItemId))
    )
      continue;
    if (receiptIdCounts.get(id) !== 1 || Result.isFailure(tasks)) continue;
    const saved = checklistItemId === undefined ? undefined : persistedLatest.get(checklistItemId);
    if (
      record.taskMatchValid === false ||
      !matchesReceiptTask(
        task,
        checklistItemId,
        receipt.childThreadId,
        hasSavedReceiptPatch(record),
      ) ||
      (saved?.receiptId === id && saved.verified === false)
    ) {
      continue;
    }
    if (record.patchFile !== undefined) {
      if (Result.isFailure(yield* Effect.result(readVerifiedReceiptPatch(scope, record)))) continue;
    }
    const status = deriveVerifiedReceiptStatus(receipt);
    verifiedReceiptsById.set(id, {
      receipt,
      status,
      role: receiptTask.ownerRole ?? ownerRole,
    });
  }

  const nowIso = DateTime.formatIso(yield* DateTime.now);
  let linkedAny = false;
  for (const completedId of completedIds) {
    const saved = persistedLatest.get(completedId);
    const authoritative = resolveAuthoritativeImplementation(
      completedId,
      records,
      liveLatest,
      saved,
      getTask,
    );
    if (saved?.hasEdits) result.hasEditedImplementationByItem.add(completedId);
    if (authoritative !== undefined && "receipt" in authoritative) {
      const verified = verifiedReceiptsById.get(authoritative.receipt.id);
      result.latestImplementationByItem.set(completedId, {
        receiptId: authoritative.receipt.id,
        passed: verified?.receipt.checklistItemId === completedId && verified.status === "passed",
      });
    } else if (authoritative !== undefined) {
      result.latestImplementationByItem.set(completedId, {
        receiptId: authoritative.receiptId,
        passed:
          Result.isSuccess(tasks) &&
          authoritative.verified === true &&
          authoritative.status === "passed" &&
          matchesReceiptTask(
            getTask(authoritative.taskId),
            completedId,
            authoritative.childThreadId,
            authoritative.hasSavedPatch === true,
          ) &&
          (authoritative.patchFile === undefined
            ? authoritative.patchSha256 === undefined
            : Result.isSuccess(
                yield* Effect.result(
                  readVerifiedReceiptPatch(scope, {
                    ...authoritative,
                    receipt: { id: authoritative.receiptId },
                  }),
                ),
              )),
      });
    }
    const prevMeta = nextSidecar.get(completedId);
    let reconciled = false;
    const existing = prevMeta?.verificationEvidence?.map((entry) => {
      if (entry.kind !== "completion_receipt" || entry.receiptId === undefined) return entry;
      const verified = verifiedReceiptsById.get(entry.receiptId);
      if (verified?.receipt.checklistItemId !== completedId) return entry;
      reconciled = true;
      return receiptToVerificationEvidence(verified.receipt, nowIso, verified.status);
    });
    const matching = [...verifiedReceiptsById.values()].filter(
      ({ receipt }) => receipt.checklistItemId === completedId,
    );
    if (!reconciled && matching.length === 0) continue;
    const incoming = matching.map(({ receipt, status }) =>
      receiptToVerificationEvidence(receipt, nowIso, status),
    );
    const candidateIndex = archiveChecklistEvidence(
      prevMeta?.candidateIndex,
      prevMeta?.verificationEvidence,
      existing,
      incoming,
    );
    const mergedEvidence = mergeVerificationEvidence(existing, incoming);
    if (mergedEvidence !== undefined && mergedEvidence.length > 0) {
      nextSidecar.set(completedId, {
        ...prevMeta,
        ...(candidateIndex !== undefined ? { candidateIndex } : {}),
        verificationEvidence: mergedEvidence,
      });
      linkedAny = true;
    }
  }
  return { ...result, linkedAny };
});

export interface ChecklistCapExtensionInput {
  readonly checklistItemId?: string | undefined;
  readonly reason?: string | undefined;
  readonly reviewIncrement?: number | undefined;
  readonly fixIncrement?: number | undefined;
  readonly expectedRevision?: string | undefined;
}

const invalidCapRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

function capStateDigest(
  content: string,
  meta: ReadonlyMap<string, ChecklistItemSidecarMeta>,
  request: ChecklistCapRequest,
) {
  const normalized = new Map(meta);
  normalized.set(request.checklistItemId, {
    ...normalized.get(request.checklistItemId),
    capRequest: { ...request, stateDigest: "" },
  });
  // Confirming delivery changes no allowance and must not stale another item's proposal.
  for (const [id, entry] of normalized) {
    const receipts = entry.capDecisionReceipts;
    if (receipts === undefined) continue;
    let normalizedReceipts: Record<string, CapDecisionReceipt> | undefined;
    for (const [requestId, receipt] of Object.entries(receipts)) {
      if (typeof receipt !== "object" || receipt.continueLead !== "delivered") continue;
      normalizedReceipts ??= { ...receipts };
      normalizedReceipts[requestId] = { ...receipt, continueLead: true };
    }
    if (normalizedReceipts !== undefined)
      normalized.set(id, { ...entry, capDecisionReceipts: normalizedReceipts });
  }
  return NodeCrypto.createHash("sha256")
    .update(content)
    .update("\0")
    .update(encodeChecklistMetaJson(normalized))
    .digest("hex");
}

function proposedChecklistCapExtensionLimit(
  used: number,
  limit: number,
  grant: OrchestrationV2ChecklistCapExtension,
) {
  if (used < limit) return limit;
  if (
    used === limit &&
    Number.isSafeInteger(limit + 1) &&
    grant.fixIncrement === 1 &&
    grant.reviewIncrement === 0
  ) {
    return limit + 1;
  }
  return undefined;
}

function expireChangedCapRequests(content: string, meta: Map<string, ChecklistItemSidecarMeta>) {
  const expired = [...meta].filter(
    ([, entry]) =>
      entry.capRequest?.status === "pending" &&
      entry.capRequest.stateDigest !== capStateDigest(content, meta, entry.capRequest),
  );
  for (const [id, entry] of expired) {
    meta.set(id, { ...entry, capRequest: { ...entry.capRequest!, status: "stale" } });
  }
}

type ChecklistCapSlotUsage = {
  readonly reviews: Omit<NonNullable<ChecklistCapAllowance["reviews"]>, "proposedLimit">;
  readonly fixes: Omit<NonNullable<ChecklistCapAllowance["fixes"]>, "proposedLimit">;
};

type ReadChecklistCapSlotUsage = (
  item: TeamScratchpadChecklistItem,
) => Effect.Effect<ChecklistCapSlotUsage, OrchestratorMcpFailure>;

function matchesCapSlotUsage(
  allowance: ChecklistCapAllowance | undefined,
  usage: ChecklistCapSlotUsage | undefined,
  limit: "limit" | "proposedLimit",
  grant?: OrchestrationV2ChecklistCapExtension,
) {
  return (["reviews", "fixes"] as const).every((kind) => {
    if (grant?.[kind === "reviews" ? "reviewIncrement" : "fixIncrement"] === 0) return true;
    const snapshot = allowance?.[kind];
    // A revisionless grant replay needs a snapshot for each slot it extended.
    if (snapshot === undefined) return grant === undefined;
    return (
      usage !== undefined &&
      snapshot.used === usage[kind].used &&
      snapshot[limit] === usage[kind].limit
    );
  });
}

const staleChecklistCapRequest = Effect.fn("TeamScratchpadStore.staleChecklistCapRequest")(
  function* (
    scope: TeamScratchpadScope,
    metaPath: string,
    meta: Map<string, ChecklistItemSidecarMeta>,
    request: ChecklistCapRequest,
  ) {
    const id = request.checklistItemId;
    meta.set(id, { ...meta.get(id), capRequest: { ...request, status: "stale" } });
    yield* publishTeamFile(scope.dir, metaPath, encodeChecklistMetaJson(meta));
    return yield* invalidCapRequest(
      "Checklist cap request is stale because delegation usage changed. Read the checklist and submit a new proposal if needed.",
    );
  },
);

export const requestChecklistCapExtension = Effect.fn(
  "TeamScratchpadStore.requestChecklistCapExtension",
)(function* (
  scope: TeamScratchpadScope,
  input: ChecklistCapExtensionInput,
  verifyProgress:
    | false
    | ((
        item: TeamScratchpadChecklistItem,
        grant: OrchestrationV2ChecklistCapExtension,
      ) => Effect.Effect<boolean, OrchestratorMcpFailure>),
  readSlotUsage?: ReadChecklistCapSlotUsage,
  allowFullAccessApproval?: Effect.Effect<boolean, OrchestratorMcpFailure>,
) {
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const items = parseScratchpad(current.raw).checklist;
      const id = input.checklistItemId?.trim();
      const item = items.find((candidate) => candidate.id === id);
      if (!id || !item)
        return yield* invalidCapRequest("Pass an existing checklistItemId for 'extend_cap'.");
      const meta = new Map(sidecar.meta);
      const entry = meta.get(id);
      const grants = entry?.capExtensions ?? [];
      const headroom = checklistDelegationHeadroom({ capExtensions: grants });
      const reason = input.reason?.trim();
      const prior = entry?.capRequest;
      const revision = checklistRevision(current.raw, sidecar.raw);
      const expectedRevision = normalizeChecklistExpectedRevision(input.expectedRevision);
      const matchesGrant = (candidate: Pick<ChecklistCapRequest, "grant" | "allowance">) => {
        const used = candidate.allowance?.extensions.used;
        const defaults = checklistDelegationHeadroom({
          capExtensions: used === undefined ? [] : grants.slice(0, used),
        });
        const { grant } = candidate;
        // Completed legacy proposals may have used the old +8/+6 defaults.
        return (
          grant.reason === reason &&
          (grant.reviewIncrement === (input.reviewIncrement ?? defaults.review) ||
            (input.reviewIncrement === undefined && grant.reviewIncrement === 8)) &&
          (grant.fixIncrement === (input.fixIncrement ?? defaults.fix) ||
            (input.fixIncrement === undefined && grant.fixIncrement === 6))
        );
      };
      const result = (extension: "awaiting_user" | "granted", raw: string) => ({
        extension,
        ...buildChecklistResult(
          scope.checklistPath,
          current.raw,
          mergeChecklistWithSidecar(items, meta),
          raw,
        ),
      });
      const readUsage = () =>
        readSlotUsage?.(mergeChecklistWithSidecar([item], meta)[0]!) ?? Effect.undefined;
      if (
        expectedRevision !== undefined &&
        ((prior?.status === "self_granted" &&
          prior.originRevision === expectedRevision &&
          matchesGrant(prior)) ||
          Object.values(entry?.capDecisionReceipts ?? {}).some(
            (receipt) =>
              typeof receipt !== "string" &&
              (receipt.status === "approved" || receipt.status === "self_granted") &&
              receipt.originRevision === expectedRevision &&
              matchesGrant(receipt),
          ))
      ) {
        return { result: result("granted", sidecar.raw) };
      }
      const priorStateMatches =
        prior?.status === "pending" &&
        prior.stateDigest === capStateDigest(current.raw, meta, prior);
      if (
        prior?.status === "pending" &&
        priorStateMatches &&
        (expectedRevision === prior.originRevision || (expectedRevision ?? revision) === revision)
      ) {
        if (!matchesCapSlotUsage(prior.allowance, yield* readUsage(), "limit")) {
          return yield* staleChecklistCapRequest(scope, sidecar.metaPath, meta, prior);
        }
        if (matchesGrant(prior)) {
          if (
            prior.grant.reviewIncrement > headroom.review ||
            prior.grant.fixIncrement > headroom.fix
          ) {
            return yield* invalidCapRequest(
              "Checklist cap request exceeds the total delegation ceilings.",
            );
          }
          return { result: result("awaiting_user", sidecar.raw) };
        }
      }
      const latestGrant = grants.at(-1);
      if (
        expectedRevision === undefined &&
        prior?.status === "self_granted" &&
        grants.length === 1 &&
        latestGrant?.recordedAt === prior.grant.recordedAt &&
        matchesGrant({ ...prior, grant: latestGrant }) &&
        matchesGrant(prior) &&
        matchesCapSlotUsage(prior.allowance, yield* readUsage(), "proposedLimit", prior.grant)
      ) {
        return { result: result("granted", sidecar.raw) };
      }
      if (expectedRevision !== undefined && expectedRevision !== revision)
        return yield* invalidCapRequest(
          "Checklist revision changed. Read the checklist and retry.",
        );
      if (prior?.status === "pending" && priorStateMatches) {
        return yield* invalidCapRequest(
          "A different cap request is awaiting a decision on this item.",
        );
      }
      const limit = approvedChecklistCapExtensionLimit(entry);
      // Without an origin revision, only replay the latest approval while its slot usage is unchanged.
      const approvedAllowance =
        expectedRevision === undefined && prior?.status === "approved" && matchesGrant(prior)
          ? prior.allowance
          : undefined;
      const retryUsage = approvedAllowance === undefined ? undefined : yield* readUsage();
      if (
        retryUsage !== undefined &&
        approvedAllowance !== undefined &&
        grants.length === approvedAllowance.extensions.used + 1 &&
        matchesCapSlotUsage(approvedAllowance, retryUsage, "proposedLimit", prior?.grant)
      ) {
        return { result: result("granted", sidecar.raw) };
      }
      if (
        prior !== undefined &&
        pendingCapContinuation(entry?.capDecisionReceipts?.[prior.requestId]) !== undefined
      ) {
        return yield* invalidCapRequest(
          "The previous cap was approved, but the lead continuation is pending. Retry it in Mission Control before requesting another extension for this item.",
        );
      }
      const reviewIncrement = input.reviewIncrement ?? headroom.review;
      const fixIncrement = input.fixIncrement ?? headroom.fix;
      const grant = decodeCapExtension({
        recordedAt: DateTime.formatIso(yield* DateTime.now),
        reason,
        reviewIncrement,
        fixIncrement,
      });
      if (reviewIncrement > headroom.review || fixIncrement > headroom.fix) {
        return yield* invalidCapRequest(
          `Checklist item '${id}' cannot exceed the total delegation ceilings. Remaining rounds: ${headroom.review} reviews and ${headroom.fix} fixes.`,
        );
      }
      if (Option.isNone(grant)) {
        return yield* invalidCapRequest(
          "'extend_cap' requires a non-blank reason and non-negative integer increments with at least one positive round.",
        );
      }
      const proposedLimit = proposedChecklistCapExtensionLimit(grants.length, limit, grant.value);
      if (proposedLimit === undefined)
        return yield* invalidCapRequest(
          `Checklist item '${id}' has reached the maximum of ${limit} cap extensions. Above that ceiling, Mission Control can only approve one fix and zero reviews per request. Split or revise the item if more is needed.`,
        );
      const usage = retryUsage ?? (yield* readUsage());
      const fullAccessGrant = yield* allowFullAccessApproval ?? Effect.succeed(false);
      const selfGrant =
        !fullAccessGrant &&
        verifyProgress !== false &&
        grants.length === 0 &&
        prior === undefined &&
        !entry?.circuitBreakerTripped &&
        (entry?.consecutiveSameRootErrorCount ?? 0) < 2 &&
        (yield* verifyProgress(mergeChecklistWithSidecar([item], meta)[0]!, grant.value));
      const status = fullAccessGrant ? "approved" : selfGrant ? "self_granted" : "pending";
      const request = {
        requestId: NodeCrypto.randomUUID(),
        threadId: scope.teamThreadId,
        checklistItemId: id,
        originRevision: revision,
        stateDigest: "",
        grant: grant.value,
        allowance: {
          extensions: { used: grants.length, limit, proposedLimit },
          ...(usage !== undefined
            ? {
                reviews: {
                  ...usage.reviews,
                  proposedLimit: usage.reviews.limit + grant.value.reviewIncrement,
                },
                fixes: {
                  ...usage.fixes,
                  proposedLimit: usage.fixes.limit + grant.value.fixIncrement,
                },
              }
            : {}),
        },
        status,
      } satisfies ChecklistCapRequest;
      const legacySelfGrant =
        prior?.status === "self_granted" &&
        entry?.capDecisionReceipts?.[prior.requestId] === undefined
          ? prior
          : undefined;
      meta.set(id, {
        ...entry,
        capRequest: request,
        ...(status !== "pending" ? { capExtensions: [...grants, grant.value] } : {}),
        ...(legacySelfGrant !== undefined || status !== "pending"
          ? {
              capDecisionReceipts: {
                ...entry?.capDecisionReceipts,
                ...(legacySelfGrant !== undefined
                  ? { [legacySelfGrant.requestId]: { ...legacySelfGrant, status: "self_granted" } }
                  : {}),
                ...(status !== "pending" ? { [request.requestId]: { ...request, status } } : {}),
              },
            }
          : {}),
      });
      // A new proposal supersedes other pending decisions bound to the previous checklist revision.
      for (const [otherId, other] of meta) {
        if (otherId !== id && other.capRequest?.status === "pending")
          meta.set(otherId, { ...other, capRequest: { ...other.capRequest, status: "stale" } });
      }
      meta.set(id, {
        ...meta.get(id),
        capRequest: { ...request, stateDigest: capStateDigest(current.raw, meta, request) },
      });
      const raw = encodeChecklistMetaJson(meta);
      yield* publishTeamFile(scope.dir, sidecar.metaPath, raw);
      return { result: result(status === "pending" ? "awaiting_user" : "granted", raw) };
    }),
  );
});

export const decideChecklistCapExtension = Effect.fn(
  "TeamScratchpadStore.decideChecklistCapExtension",
)(function* (input: DecideChecklistCapExtensionInput, readSlotUsage?: ReadChecklistCapSlotUsage) {
  const scope = yield* teamScratchpadScope(input.threadId);
  const decide = withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const meta = new Map(sidecar.meta);
      const entry = meta.get(input.checklistItemId);
      const status = input.decision === "approve" ? "approved" : "declined";
      const item = parseScratchpad(current.raw).checklist.find(
        (candidate) => candidate.id === input.checklistItemId,
      );
      if (item === undefined) {
        return yield* invalidCapRequest("Checklist cap request no longer exists.");
      }
      const receipt = entry?.capDecisionReceipts?.[input.requestId];
      if ((typeof receipt === "string" ? receipt : receipt?.status) === status) {
        const pending = pendingCapContinuation(receipt);
        return {
          result:
            pending?.threadId === input.threadId &&
            pending.checklistItemId === input.checklistItemId &&
            pending.requestId === input.requestId
              ? pending
              : undefined,
        };
      }
      const request = entry?.capRequest;
      if (
        !entry ||
        !request ||
        request.requestId !== input.requestId ||
        request.threadId !== input.threadId ||
        request.checklistItemId !== input.checklistItemId
      ) {
        return yield* invalidCapRequest("Checklist cap request no longer exists.");
      }

      if (
        request.status !== "pending" ||
        request.stateDigest !== capStateDigest(current.raw, meta, request)
      )
        return yield* invalidCapRequest("Checklist cap request is stale or already decided.");
      const grants = entry.capExtensions ?? [];
      if (status === "approved") {
        const headroom = checklistDelegationHeadroom(entry);
        if (
          request.grant.reviewIncrement > headroom.review ||
          request.grant.fixIncrement > headroom.fix
        ) {
          return yield* invalidCapRequest(
            "Checklist cap request exceeds the total delegation ceilings.",
          );
        }
        const limit = approvedChecklistCapExtensionLimit(entry);
        const proposedLimit = proposedChecklistCapExtensionLimit(
          grants.length,
          limit,
          request.grant,
        );
        const allowance = request.allowance?.extensions;
        if (
          proposedLimit === undefined ||
          (allowance === undefined
            ? proposedLimit !== limit
            : allowance.used !== grants.length ||
              allowance.limit !== limit ||
              allowance.proposedLimit !== proposedLimit)
        ) {
          return yield* invalidCapRequest("Checklist cap extension allowance changed.");
        }
        if (request.allowance?.reviews !== undefined || request.allowance?.fixes !== undefined) {
          if (readSlotUsage === undefined) {
            return yield* invalidCapRequest("Unable to verify current checklist delegation usage.");
          }
          const usage = yield* readSlotUsage(mergeChecklistWithSidecar([item], meta)[0]!);
          if (!matchesCapSlotUsage(request.allowance, usage, "limit")) {
            return yield* staleChecklistCapRequest(scope, sidecar.metaPath, meta, request);
          }
        }
      }
      const settled = { ...request, status } as const;
      const decisionReceipt: Exclude<CapDecisionReceipt, string> = {
        ...settled,
        ...(status === "approved" ? { continueLead: true } : {}),
      };
      meta.set(input.checklistItemId, {
        ...entry,
        capRequest: settled,
        capDecisionReceipts: { ...entry.capDecisionReceipts, [input.requestId]: decisionReceipt },
        ...(status === "approved" ? { capExtensions: [...grants, request.grant] } : {}),
      });
      yield* publishTeamFile(scope.dir, sidecar.metaPath, encodeChecklistMetaJson(meta));
      return { result: status === "approved" ? decisionReceipt : undefined };
    }),
  );
  return yield* withTeamDelegatedTaskRegistration(scope, decide);
});

type CapContinuationIdentity = Pick<
  NonNullable<ReturnType<typeof pendingCapContinuation>>,
  "checklistItemId" | "requestId" | "continuationDeliveryId"
>;

const updateChecklistCapContinuation = Effect.fn(
  "TeamScratchpadStore.updateChecklistCapContinuation",
)(function* (
  scope: TeamScratchpadScope,
  request: CapContinuationIdentity,
  action: "confirm" | "replace_delivery",
) {
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, () =>
    Effect.gen(function* () {
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const meta = new Map(sidecar.meta);
      const { checklistItemId, requestId } = request;
      const entry = meta.get(checklistItemId);
      const pending = pendingCapContinuation(entry?.capDecisionReceipts?.[requestId]);
      if (
        pending?.threadId !== scope.teamThreadId ||
        pending.checklistItemId !== checklistItemId ||
        pending.requestId !== requestId
      ) {
        return { result: undefined };
      }
      // Concurrent retries must share the identity that replaced the colliding one.
      if (pending.continuationDeliveryId !== request.continuationDeliveryId) {
        return { result: pending };
      }
      const updated =
        action === "confirm"
          ? { ...pending, continueLead: "delivered" as const }
          : { ...pending, continuationDeliveryId: NodeCrypto.randomUUID() };
      meta.set(checklistItemId, {
        ...entry,
        capDecisionReceipts: { ...entry?.capDecisionReceipts, [requestId]: updated },
      });
      yield* publishTeamFile(scope.dir, sidecar.metaPath, encodeChecklistMetaJson(meta));
      return { result: pendingCapContinuation(updated) };
    }),
  );
});

export const confirmChecklistCapContinuation = (
  scope: TeamScratchpadScope,
  request: CapContinuationIdentity,
) => updateChecklistCapContinuation(scope, request, "confirm").pipe(Effect.asVoid);

export const replaceChecklistCapContinuationDelivery = (
  scope: TeamScratchpadScope,
  request: CapContinuationIdentity,
) => updateChecklistCapContinuation(scope, request, "replace_delivery");

interface CandidateSettlement {
  readonly context: TeamDelegatedTaskContext;
  readonly settlementKey: string;
  readonly completedSettlementKey: string;
  readonly terminalStatus: NonNullable<ReturnType<typeof delegatedTaskTerminalStatus>>;
  readonly receiptAllowsPass: boolean;
}

function candidateReviewReceipts(index: CandidateIndex, taskId: NodeId) {
  const replay = index.attempts.findLast(({ reviewerTaskId }) => reviewerTaskId === taskId);
  const targetReceiptId =
    replay === undefined ? (index.selectedReceiptId ?? undefined) : replay.targetReceiptId;
  return {
    ...(targetReceiptId === undefined ? {} : { targetReceiptId }),
    ...(replay === undefined ? {} : { replayReceiptId: replay.receiptId }),
  };
}

function revokeCandidateReviewApproval(index: CandidateIndex): CandidateIndex {
  return {
    ...index,
    attempts: index.attempts.map((attempt) =>
      attempt.reviewerTaskId === undefined ? attempt : { ...attempt, approvalRevoked: true },
    ),
    ...(index.reviewBindings === undefined
      ? {}
      : {
          reviewBindings: index.reviewBindings.map((binding) =>
            binding.verdict === "pending" || binding.verdict === "pass"
              ? { ...binding, approvalRevoked: true }
              : binding,
          ),
        }),
  };
}

const captureCandidateReviewBinding = Effect.fn(
  "TeamScratchpadStore.captureCandidateReviewBinding",
)(function* (
  scope: TeamScratchpadScope,
  itemId: string,
  taskId: NodeId,
  settlementKey: string,
  summary: string | null | undefined,
) {
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const meta = sidecar.meta.get(itemId);
      const index = meta?.candidateIndex ?? emptyCandidateIndex();
      const itemPresent = parseScratchpad(current.raw).checklist.some(({ id }) => id === itemId);
      // Pin the replay before either the report or receipt finalization can be retried.
      const bindings = index.reviewBindings ?? [];
      const prior = bindings.find((binding) => binding.settlementKey === settlementKey);
      if (prior === undefined && index.selectedReceiptId === null) return { result: undefined };

      const approvalRevoked =
        !itemPresent ||
        prior?.approvalRevoked === true ||
        index.attempts.some(
          ({ reviewerTaskId, approvalRevoked }) => reviewerTaskId === taskId && approvalRevoked,
        );
      // A pending binding persists before its replay so removal can revoke it.
      const lateReplay =
        prior?.verdict === "pending" && prior.replayReceiptId === undefined && !approvalRevoked
          ? candidateReviewReceipts(index, taskId)
          : undefined;
      const receipts =
        lateReplay?.replayReceiptId !== undefined
          ? lateReplay
          : (prior ?? candidateReviewReceipts(index, taskId));
      if (receipts.targetReceiptId === undefined) return { result: undefined };
      const report = summary?.replaceAll("\r\n", "\n");
      const decision = report?.endsWith("\n") ? report.slice(0, -1) : report;
      const receiptLine = `Candidate receipt: ${receipts.targetReceiptId}`;
      const retainVerdict = prior !== undefined && prior.verdict !== "pending";
      if (
        prior !== undefined &&
        (retainVerdict || decision === undefined) &&
        approvalRevoked === (prior.approvalRevoked === true)
      )
        return { result: prior };

      let verdict: typeof CandidateReviewBinding.Type.verdict = "rejected";
      if (retainVerdict) verdict = prior.verdict;
      else if (decision === undefined) verdict = "pending";
      else if (receipts.targetReceiptId !== undefined) {
        if (decision === `FAIL\n${receiptLine}`) verdict = "fail";
        if (!approvalRevoked && decision === `PASS\n${receiptLine}`) verdict = "pass";
      }
      const binding = {
        ...receipts,
        settlementKey,
        ...(retainVerdict ? {} : { formatVersion: CANDIDATE_REVIEW_FORMAT_VERSION }),
        verdict,
        ...(approvalRevoked ? { approvalRevoked } : {}),
      } satisfies typeof CandidateReviewBinding.Type;
      const nextMeta = new Map(sidecar.meta);
      nextMeta.set(itemId, {
        ...meta,
        candidateIndex: {
          ...index,
          reviewBindings:
            prior === undefined
              ? [...bindings, binding]
              : bindings.map((entry) => (entry === prior ? binding : entry)),
        },
      });
      expireChangedCapRequests(current.raw, nextMeta);
      yield* publishTeamFile(scope.dir, sidecar.metaPath, encodeChecklistMetaJson(nextMeta));
      return { result: binding };
    }),
  );
});

const validateApprovedCandidateReview = Effect.fn(
  "TeamScratchpadStore.validateApprovedCandidateReview",
)(
  function* (
    scope: TeamScratchpadScope,
    item: TeamScratchpadChecklistItem,
    meta: ChecklistItemSidecarMeta,
    review: {
      readonly settlementKey: string;
      readonly taskId: string;
      readonly targetReceiptId: string;
      readonly replayReceiptId: string;
      readonly childThreadId?: ThreadId | null | undefined;
    },
    knownTarget?: LinkedCandidateRecord,
  ) {
    const { settlementKey, taskId, targetReceiptId, replayReceiptId, childThreadId } = review;
    const index = meta.candidateIndex;
    if (
      index?.selectedReceiptId !== targetReceiptId ||
      !index.reviewBindings?.some(
        (binding) =>
          binding.settlementKey === settlementKey &&
          binding.verdict === "pass" &&
          binding.approvalRevoked !== true &&
          binding.formatVersion === CANDIDATE_REVIEW_FORMAT_VERSION &&
          binding.targetReceiptId === targetReceiptId &&
          binding.replayReceiptId === replayReceiptId,
      ) ||
      !index.attempts.some(
        (attempt) =>
          attempt.receiptId === replayReceiptId &&
          attempt.targetReceiptId === targetReceiptId &&
          attempt.reviewerTaskId === taskId &&
          attempt.approvalRevoked !== true,
      )
    )
      return false;
    const history = yield* readTeamDelegatedTaskBudgetHistory(scope);
    const task = history.find((entry) => entry.taskId === taskId);
    if (
      !isIndependentReviewerRole(task?.ownerRole) ||
      task?.registrationState === "intent" ||
      task?.childThreadId == null ||
      task.childThreadId === scope.teamThreadId ||
      (childThreadId !== undefined && task.childThreadId !== childThreadId) ||
      task.checklistItemId !== item.id ||
      (task.baseSha !== null && task.baseSha !== item.baseSha)
    )
      return false;
    const { manifest: a } =
      knownTarget ?? (yield* readIndexedCandidateReceipt(scope, item.id, targetReceiptId));
    const { manifest: b } = yield* readIndexedCandidateReceipt(scope, item.id, replayReceiptId);
    yield* validateCurrentCandidatePolicy(scope, item, meta.candidateSource, a);
    return (
      a.targetReceiptId === undefined &&
      b.targetReceiptId === targetReceiptId &&
      b.reviewerTaskId === taskId &&
      b.callerThreadId === task.childThreadId &&
      b.callerThreadId !== a.callerThreadId &&
      sameCandidateInput(a, b) &&
      candidateReplayChecksPassed(a, b)
    );
  },
  Effect.orElseSucceed(() => false),
);

const candidateSettlementOutcome = Effect.fn("TeamScratchpadStore.candidateSettlementOutcome")(
  function* (
    scope: TeamScratchpadScope,
    item: TeamScratchpadChecklistItem | undefined,
    meta: ChecklistItemSidecarMeta,
    settlement: CandidateSettlement,
  ) {
    const index = meta.candidateIndex!;
    const task = settlement.context;
    const reviewKey = { settlementKey: settlement.settlementKey, taskId: task.taskId };
    const binding = index.reviewBindings?.find(
      ({ settlementKey }) => settlementKey === settlement.completedSettlementKey,
    );
    const { targetReceiptId, replayReceiptId } =
      binding ??
      (settlement.terminalStatus === "completed"
        ? {}
        : candidateReviewReceipts(index, task.taskId));
    const review = {
      ...reviewKey,
      ...(targetReceiptId === undefined ? {} : { targetReceiptId }),
      ...(replayReceiptId === undefined ? {} : { replayReceiptId }),
    };
    if (settlement.terminalStatus !== "completed") {
      return {
        ...review,
        outcome: settlement.terminalStatus === "failed" ? "fail" : "cancelled",
      } as const;
    }
    if (binding?.verdict === "fail") return { ...review, outcome: "fail" } as const;
    if (
      item === undefined ||
      !settlement.receiptAllowsPass ||
      targetReceiptId === undefined ||
      replayReceiptId === undefined ||
      item.circuitBreakerTripped === true ||
      isLessonDistillationPending(item) ||
      item.status === "blocked" ||
      item.status === "failed"
    )
      return { ...review, outcome: "rejected" } as const;

    const passed = yield* validateApprovedCandidateReview(scope, item, meta, {
      settlementKey: settlement.completedSettlementKey,
      taskId: task.taskId,
      targetReceiptId,
      replayReceiptId,
      childThreadId: task.childThreadId,
    });
    return passed
      ? ({
          ...review,
          outcome: "pass",
          targetReceiptId,
          replayReceiptId,
        } as const)
      : ({ ...review, outcome: "rejected" } as const);
  },
);

const runTeamChecklistMutation = Effect.fn("TeamScratchpadStore.runTeamChecklistMutation")(
  function* (
    scope: TeamScratchpadScope,
    rawInput: TeamChecklistMutationInput,
    shouldUpdate?: (item: TeamScratchpadChecklistItem) => boolean,
    candidateSettlement?: CandidateSettlement,
    options?: MutateTeamChecklistOptions,
  ) {
    const normalizedInput: TeamChecklistMutationInput = {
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
    return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current, lockKey) =>
      Effect.gen(function* () {
        const parsed = parseScratchpad(current.raw);
        const sidecar = yield* readChecklistSidecar(scope, { strict: true });
        const existing: ReturnType<typeof parseScratchpad> = {
          ...parsed,
          checklist: parsed.checklist.map((item) =>
            sidecar.meta.get(item.id)?.circuitBreakerTripped === true
              ? clearTrippedChecklistClaim(item)
              : item,
          ),
        };
        const previousMerged = mergeChecklistWithSidecar(existing.checklist, sidecar.meta);
        const currentRevision = checklistRevision(current.raw, sidecar.raw);
        let input = normalizedInput;

        if (shouldUpdate !== undefined) {
          const item = previousMerged.find((candidate) => candidate.id === input.id);
          if (item === undefined || !shouldUpdate(item)) {
            return {
              result: {
                checklist: buildChecklistResult(
                  scope.checklistPath,
                  current.raw,
                  previousMerged,
                  sidecar.raw,
                ),
                mutatedItemIds: [] as ReadonlyArray<string>,
              },
            };
          }
        }
        let effectiveExpectedRevision = input.expectedRevision;
        const trimmedExpected = input.expectedRevision?.trim();
        if (
          options?.authorizePartialRevision !== undefined &&
          (input.action === "set" || input.action === "clear") &&
          trimmedExpected !== undefined &&
          trimmedExpected.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX)
        ) {
          const normalizedExpectedRevision = normalizeChecklistExpectedRevision(trimmedExpected)!;
          const decision = options.authorizePartialRevision({
            expectedRevision: trimmedExpected,
            normalizedExpectedRevision,
            currentRevision,
            writeGeneration: getOrInitChecklistWriteGeneration(lockKey),
          });
          if (decision === "authorized") {
            effectiveExpectedRevision = normalizedExpectedRevision;
          } else if (decision === "conflict") {
            return yield* formatChecklistRevisionError(
              "Checklist revision conflict. Reconcile with the current items and retry with the current revision.",
              {
                error: "revision_conflict",
                expectedRevision: trimmedExpected,
                currentRevision,
              },
              formatChecklistItems(previousMerged),
              options?.maxErrorBytes,
            );
          }
        }
        const revisionError = checkChecklistRevision({
          action: input.action,
          requireWhenPopulated: input.action === "set" || input.action === "clear",
          expectedRevision: effectiveExpectedRevision,
          current,
          currentRevision,
          currentItems: previousMerged,
          maxErrorBytes: options?.maxErrorBytes,
        });
        if (revisionError !== null) {
          return yield* revisionError;
        }
        const ownId =
          input.action === "add" || input.action === "add_item" ? undefined : input.id?.trim();
        if (
          hasForgedCandidateEvidence(
            ownId === undefined ? undefined : sidecar.meta.get(ownId),
            input.verificationEvidence,
          ) ||
          (input.items ?? []).some((item) =>
            hasForgedCandidateEvidence(
              item.id === undefined ? undefined : sidecar.meta.get(item.id.trim()),
              item.verificationEvidence,
            ),
          )
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: FORGED_CANDIDATE_EVIDENCE_MESSAGE,
          });
        }

        let nextChecklist: ReadonlyArray<ChecklistItem> = existing.checklist;
        const mutatedItemIds: string[] = [];
        const nextSidecar = new Map<string, ChecklistItemSidecarMeta>(sidecar.meta);
        const explicitEvidenceItemIds = new Set<string>();
        let acceptedCandidateReview: typeof CandidateReviewOutcome.Type | undefined;
        if (candidateSettlement !== undefined && input.id !== undefined) {
          const id = input.id;
          const item = previousMerged.find((entry) => entry.id === id);
          const meta = nextSidecar.get(id);
          const index = meta?.candidateIndex;
          if (meta === undefined || index?.selectedReceiptId == null) {
            return {
              result: {
                checklist: buildChecklistResult(
                  scope.checklistPath,
                  current.raw,
                  previousMerged,
                  sidecar.raw,
                ),
                mutatedItemIds: [] as ReadonlyArray<string>,
              },
            };
          }
          const priorOutcome = index.reviewOutcomes.find(
            ({ settlementKey }) => settlementKey === candidateSettlement.settlementKey,
          );
          // A recorded pass may still need to publish the checklist update. Negative outcomes are final.
          const outcome =
            priorOutcome !== undefined && priorOutcome.outcome !== "pass"
              ? undefined
              : yield* candidateSettlementOutcome(scope, item, meta, candidateSettlement);
          if (
            outcome !== undefined &&
            priorOutcome === undefined &&
            (item !== undefined || outcome.targetReceiptId !== undefined)
          ) {
            nextSidecar.set(id, {
              ...meta,
              candidateIndex: { ...index, reviewOutcomes: [...index.reviewOutcomes, outcome] },
            });
          } else if (
            outcome !== undefined &&
            outcome.outcome !== "pass" &&
            priorOutcome?.outcome === "pass" &&
            item?.status !== "completed"
          ) {
            // The interrupted pass never reached checklist.md; withdraw it instead of keeping stale approval.
            const stale = (entry: VerificationEvidence) =>
              entry.kind === "independent_review" &&
              priorOutcome.replayReceiptId !== undefined &&
              entry.candidateReceiptId === priorOutcome.replayReceiptId;
            const verificationEvidence = meta.verificationEvidence?.filter(
              (entry) => !stale(entry),
            );
            nextSidecar.set(id, {
              ...meta,
              verificationEvidence,
              candidateIndex: {
                ...index,
                priorEvidence: index.priorEvidence.filter((entry) => !stale(entry)),
                reviewOutcomes: index.reviewOutcomes.map((entry) =>
                  entry === priorOutcome ? outcome : entry,
                ),
              },
            });
          }
          if (outcome?.outcome !== "pass") {
            expireChangedCapRequests(current.raw, nextSidecar);
            const raw = encodeChecklistMetaJson(nextSidecar);
            if (raw !== sidecar.raw) {
              yield* publishTeamFile(scope.dir, sidecar.metaPath, raw);
            }
            return {
              result: {
                checklist: buildChecklistResult(
                  scope.checklistPath,
                  current.raw,
                  previousMerged,
                  raw,
                ),
                mutatedItemIds: [] as ReadonlyArray<string>,
              },
            };
          }
          acceptedCandidateReview = outcome;
          const reviewEvidence: VerificationEvidence | undefined =
            priorOutcome === undefined
              ? {
                  kind: "independent_review",
                  passed: true,
                  summary: `Independent candidate review ${outcome.taskId} passed.`,
                  candidateReceiptId: outcome.replayReceiptId,
                  verifierRole: "reviewer",
                  recordedAt: DateTime.formatIso(yield* DateTime.now),
                }
              : index.priorEvidence.find(
                  (entry) =>
                    entry.kind === "independent_review" &&
                    entry.candidateReceiptId === outcome.replayReceiptId,
                );
          input = {
            ...input,
            status: "completed",
            claim: null,
            verificationEvidence: reviewEvidence === undefined ? undefined : [reviewEvidence],
          };
        }
        const allocatedIds = new Set<string>();
        const reservedIds = new Set([
          ...sidecar.meta.keys(),
          ...existing.checklist.map(({ id }) => id),
          ...(input.items ?? []).flatMap(({ id }) => (id === undefined ? [] : [id.trim()])),
        ]);
        const allocateId = () => {
          const id = generateChecklistItemId(reservedIds);
          reservedIds.add(id);
          allocatedIds.add(id);
          return id;
        };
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
            id: allocateId(),
            text: input.text,
            status: mdStatus,
            claim: input.claim ?? undefined,
          });
          if (!added.ok) return yield* new ScratchpadValidationError({ message: added.error });
          nextChecklist = added.items;
          const created = added.items[added.items.length - 1];
          if (created !== undefined) {
            mutatedItemIds.push(created.id);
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
          mutatedItemIds.push(patched.item.id);
          const metaError = applyPatchToSidecar(patched.item.id, input);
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
          mutatedItemIds.push(targetId);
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
            ...(prevMeta?.checkoutPinned === true ? { checkoutPinned: true } : {}),
            ...(prevMeta?.checkoutAttempt !== undefined
              ? { checkoutAttempt: prevMeta.checkoutAttempt }
              : {}),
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
            ...(prevMeta?.capDecisionReceipts !== undefined
              ? { capDecisionReceipts: prevMeta.capDecisionReceipts }
              : {}),
            ...(prevMeta?.capRequest !== undefined ? { capRequest: prevMeta.capRequest } : {}),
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
        } else if (input.action === "set") {
          const built = buildItemsWithStableIds(input.items ?? [], allocateId, input.reason);
          if (!built.ok) return yield* failFromMetaError(built);
          nextChecklist = built.items;
          for (const { id } of built.items) mutatedItemIds.push(id);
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
            const candidateIndex = archiveChecklistEvidence(
              previous.candidateIndex,
              previous.verificationEvidence,
              submitted?.candidateIndex?.priorEvidence,
            );
            nextSidecar.set(id, {
              ...submitted,
              ...(previous.checkoutPinned === true ? { checkoutPinned: true } : {}),
              ...(previous.checkoutAttempt !== undefined
                ? { checkoutAttempt: previous.checkoutAttempt }
                : {}),
              ...(candidateIndex !== undefined ? { candidateIndex } : {}),
              ...(previous.capDecisionReceipts !== undefined
                ? { capDecisionReceipts: previous.capDecisionReceipts }
                : {}),
              ...(previous.capRequest !== undefined ? { capRequest: previous.capRequest } : {}),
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
              id: itemInput.id ?? allocateId(),
              status:
                itemInput.status !== undefined
                  ? toMarkdownChecklistStatus(itemInput.status)
                  : undefined,
            });
            if (!added.ok) return yield* new ScratchpadValidationError({ message: added.error });
            working = added.items;
            const created = working[working.length - 1];
            if (created !== undefined) {
              mutatedItemIds.push(created.id);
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
                updated.reason === "ambiguous" && updated.matchingIds !== undefined
                  ? formatAmbiguousChecklistSelectorMessage(
                      input.id?.trim() || input.text?.trim() || "",
                      updated.matchingIds,
                      options?.maxErrorBytes,
                    )
                  : (updated.error ??
                    `No checklist item matched '${input.id ?? input.text ?? ""}'. Call ec_checklist with action 'read' to inspect item ids.`),
            });
          }
          nextChecklist = updated.items;
          const matchedItem =
            updated.items.find((candidate, index) => candidate !== existing.checklist[index]) ??
            (input.id !== undefined && input.id.trim().length > 0
              ? updated.items.find((candidate) => candidate.id === input.id!.trim())
              : undefined);
          if (matchedItem !== undefined) {
            mutatedItemIds.push(matchedItem.id);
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
        const prevById = new Map(previousMerged.map((item) => [item.id, item]));
        const checkoutPinnedItemIds = new Set<string>();
        for (const item of [...previousMerged, ...nextChecklist]) {
          if (
            item.verifyCmd?.trim() &&
            /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(item.baseSha ?? "")
          ) {
            checkoutPinnedItemIds.add(item.id);
          }
        }
        for (const [id, meta] of sidecar.meta) {
          if (meta.checkoutPinned === true) checkoutPinnedItemIds.add(id);
        }
        // Keep authority, evidence, and retry gates keyed by ID even while an item is absent.
        for (const [id, meta] of sidecar.meta) {
          if (survivingIds.has(id)) continue;
          const candidateIndex = archiveChecklistEvidence(
            meta.candidateIndex,
            meta.verificationEvidence,
          );
          const {
            candidateSource,
            candidateSourceAdoption,
            capExtensions,
            capRequest,
            capDecisionReceipts,
          } = meta;
          const checkoutAttempt =
            meta.checkoutAttempt?.evidence === undefined
              ? undefined
              : {
                  ...meta.checkoutAttempt,
                  evidence: { ...meta.checkoutAttempt.evidence, freshness: "stale" as const },
                };
          const retained = {
            ...(checkoutAttempt === undefined ? {} : { checkoutAttempt }),
            ...(candidateSource === undefined ? {} : { candidateSource }),
            ...(candidateSourceAdoption === undefined ? {} : { candidateSourceAdoption }),
            ...(candidateIndex === undefined
              ? {}
              : {
                  candidateIndex: prevById.has(id)
                    ? revokeCandidateReviewApproval(candidateIndex)
                    : candidateIndex,
                }),
            verificationRetryCount: meta.verificationRetryCount,
            consecutiveSameRootErrorCount: meta.consecutiveSameRootErrorCount,
            lastRootErrorSignature: meta.lastRootErrorSignature,
            circuitBreakerTripped: meta.circuitBreakerTripped,
            circuitBreakerSummary: meta.circuitBreakerSummary,
            lessonDistillationStatus: meta.lessonDistillationStatus,
            lessonDistillationWaiverReason: meta.lessonDistillationWaiverReason,
            distilledLessonId: meta.distilledLessonId,
            ...(capExtensions === undefined ? {} : { capExtensions }),
            ...(capRequest === undefined ? {} : { capRequest }),
            ...(capDecisionReceipts === undefined ? {} : { capDecisionReceipts }),
          };
          if (Object.values(retained).some((value) => value !== undefined)) {
            nextSidecar.set(id, retained);
          } else {
            nextSidecar.delete(id);
          }
        }
        // Never rebaseline an existing item on retry, replan or restoration.
        const newPins = nextChecklist.filter(
          ({ id }) => checkoutPinnedItemIds.has(id) && !prevById.has(id) && !sidecar.meta.has(id),
        );
        let baseline: ReadonlyArray<string> | undefined;
        if (newPins.length > 0) {
          const git = yield* Effect.serviceOption(GitVcsDriver);
          const root = yield* resolveTeamCheckoutDestination(scope);
          if (root !== undefined && Option.isSome(git)) {
            const dirty = yield* captureDirtyFingerprints(git.value.execute, root);
            if (dirty && dirty.size > 0 && dirty.size <= 4096) {
              baseline = [...dirty.values()];
            }
          }
        }
        const newIds = new Set(newPins.map(({ id }) => id));
        for (const id of checkoutPinnedItemIds) {
          const initialDirtyFiles = newIds.has(id)
            ? baseline
            : sidecar.meta.get(id)?.initialDirtyFiles;
          nextSidecar.set(id, {
            ...nextSidecar.get(id),
            checkoutPinned: true,
            ...(initialDirtyFiles ? { initialDirtyFiles } : {}),
          });
        }
        for (const { id } of nextChecklist) {
          const meta = nextSidecar.get(id);
          if (!prevById.has(id) && meta?.circuitBreakerTripped === true) {
            nextSidecar.set(id, { ...meta, status: "blocked" });
          }
        }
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

        let mergedNext = mergeChecklistWithSidecar(nextChecklist, nextSidecar, "proposed");
        const hostPlatform = yield* HostProcess.Platform;
        for (const item of mergedNext) {
          const previous = prevById.get(item.id);
          const meta = nextSidecar.get(item.id);
          if (
            meta?.checkoutAttempt !== undefined &&
            previous !== undefined &&
            checkoutPolicy(
              previous,
              "",
              computeSiblingExemptFiles(previous, previousMerged, hostPlatform),
            ) !==
              checkoutPolicy(item, "", computeSiblingExemptFiles(item, mergedNext, hostPlatform))
          ) {
            const { evidence } = meta.checkoutAttempt;
            const token = NodeCrypto.randomUUID();
            nextSidecar.set(item.id, {
              ...meta,
              checkoutAttempt:
                evidence === undefined
                  ? { ...meta.checkoutAttempt, token }
                  : {
                      ...meta.checkoutAttempt,
                      token,
                      evidence: { ...evidence, freshness: "stale" },
                    },
            });
          }
          if (
            previous?.status === "completed" &&
            item.status === "completed" &&
            sidecar.meta.get(item.id)?.candidateIndex?.selectedReceiptId != null &&
            didChangeCandidatePolicy(previous, item)
          ) {
            return yield* candidateStoreFailure(
              `Checklist item '${item.id}' must reopen before its verified candidate policy can change.`,
            );
          }
        }
        const newlyCompletedIds = mergedNext
          .filter((item) => {
            if (item.status !== "completed") return false;
            const prev = prevById.get(item.id);
            return prev === undefined || prev.status !== "completed";
          })
          .map((item) => item.id);
        for (const id of newlyCompletedIds) {
          if (
            sidecar.meta.get(id)?.candidateIndex?.selectedReceiptId != null &&
            (acceptedCandidateReview === undefined ||
              candidateSettlement?.context.checklistItemId !== id)
          ) {
            return yield* candidateStoreFailure(
              `Checklist item '${id}' requires independent replay of the selected candidate receipt.`,
            );
          }
        }
        const closing = new Set(newlyCompletedIds);
        const content = serializeScratchpad({ checklist: nextChecklist, notes: existing.rawNotes });
        if (!verifyChecklistRoundTrip(content, nextChecklist)) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Checklist serialization round-trip verification failed; aborted write.",
          });
        }

        // Only mint proof for IDs allocated by the host in this write.
        // A caller-supplied ID may restore prior proof, but never gains it from today's directory.
        for (const { id, root } of nextChecklist) {
          let candidateSource = sidecar.meta.get(id)?.candidateSource;
          if (candidateSource === undefined && allocatedIds.has(id) && root !== undefined) {
            const authorizedRoot = input.authorizedCandidateRoots?.get(root);
            if (authorizedRoot !== undefined) {
              const source = yield* readChecklistSourceDirectory(root);
              if (source?.root === authorizedRoot) candidateSource = { itemRoot: root, ...source };
            }
          }
          const { candidateSourceAdoption } = sidecar.meta.get(id) ?? {};
          const candidateIndex =
            nextSidecar.get(id)?.candidateIndex ?? sidecar.meta.get(id)?.candidateIndex;
          if (
            candidateSource !== undefined ||
            candidateSourceAdoption !== undefined ||
            candidateIndex !== undefined
          ) {
            nextSidecar.set(id, {
              ...nextSidecar.get(id),
              ...(candidateSource === undefined ? {} : { candidateSource }),
              ...(candidateSourceAdoption === undefined ? {} : { candidateSourceAdoption }),
              ...(candidateIndex === undefined ? {} : { candidateIndex }),
            });
          }
        }

        const validateAndPublish = Effect.gen(function* () {
          const receiptValidation = yield* linkMatchingCompletionReceipts(
            scope,
            newlyCompletedIds,
            nextSidecar,
          );
          if (receiptValidation.linkedAny) {
            mergedNext = mergeChecklistWithSidecar(nextChecklist, nextSidecar, "proposed");
          }
          const refreshed = yield* refreshCheckoutEvidence(
            mergedNext.filter(({ id }) => closing.has(id)),
            nextSidecar,
            scope,
            mergedNext,
          );
          const checkoutById = new Map(
            refreshed.flatMap(({ id, checkoutEvidence }) =>
              checkoutEvidence === undefined ? [] : [[id, checkoutEvidence] as const],
            ),
          );
          const withCheckoutEvidence = (item: TeamScratchpadChecklistItem) => {
            const checkoutEvidence = checkoutById.get(item.id);
            return checkoutEvidence === undefined ? item : { ...item, checkoutEvidence };
          };
          mergedNext = mergedNext.map(withCheckoutEvidence);
          const validationError = validateChecklistItems(nextChecklist);
          if (validationError !== null) {
            return yield* new ScratchpadValidationError({ message: validationError });
          }
          const validateGates = () =>
            validateExtendedChecklistDagAndGates({
              nextItems: mergedNext,
              previousItems: previousMerged,
              action: input.action,
              requireEvidence:
                input.requireVerificationEvidence === true || input.enforceEvidenceGate === true,
              explicitEvidenceItemIds,
              ...receiptValidation,
              checkoutPinnedItemIds,
              verifiedCandidateReview:
                acceptedCandidateReview?.replayReceiptId !== undefined && input.id !== undefined
                  ? {
                      itemId: input.id,
                      candidateReceiptId: acceptedCandidateReview.replayReceiptId,
                    }
                  : undefined,
              reason: input.reason,
            });
          const gateError = validateGates();
          if (gateError !== null) {
            return yield* typeof gateError === "string"
              ? new ScratchpadValidationError({ message: gateError })
              : gateError;
          }

          expireChangedCapRequests(content, nextSidecar);
          mergedNext = mergeChecklistWithSidecar(nextChecklist, nextSidecar).map(
            withCheckoutEvidence,
          );
          const revalidateClosingCheckout = Effect.gen(function* () {
            if (![...checkoutById.values()].some(({ freshness }) => freshness === "current")) {
              return;
            }
            const git = yield* Effect.serviceOption(GitVcsDriver);
            const rootBefore = yield* resolveTeamCheckoutDestination(scope);
            const revision =
              rootBefore !== undefined && Option.isSome(git)
                ? yield* captureCheckoutRevision(git.value.execute, rootBefore)
                : null;
            const rootAfter = yield* resolveTeamCheckoutDestination(scope);
            let downgraded = false;
            for (const [id, evidence] of checkoutById) {
              if (evidence.freshness !== "current") continue;
              const freshness =
                rootBefore !== evidence.root || rootAfter !== evidence.root
                  ? "stale"
                  : revision === null
                    ? "unknown"
                    : revision.headSha !== evidence.headSha || revision.digest !== evidence.digest
                      ? "stale"
                      : "current";
              if (freshness === "current") continue;
              downgraded = true;
              checkoutById.set(id, { ...evidence, freshness });
              const meta = nextSidecar.get(id);
              if (meta?.checkoutAttempt !== undefined) {
                nextSidecar.set(id, {
                  ...meta,
                  checkoutAttempt: {
                    ...meta.checkoutAttempt,
                    evidence: { ...evidence, freshness },
                  },
                });
              }
            }
            if (downgraded) {
              mergedNext = mergedNext.map(withCheckoutEvidence);
              const error = validateGates();
              if (error !== null) {
                return yield* typeof error === "string"
                  ? new ScratchpadValidationError({ message: error })
                  : error;
              }
            }
          });
          let nextMetaRaw = encodeChecklistMetaJson(nextSidecar);
          const restoreFile = (path: string, prior: { exists: boolean; raw: string }) =>
            publishTeamFile(scope.dir, path, prior.exists ? prior.raw : "", {
              keepEmpty: prior.exists,
            });
          let sidecarChanged = nextMetaRaw !== sidecar.raw;
          const restorePriorFiles = (restoreChecklist: boolean) =>
            Effect.uninterruptible(
              Effect.ensuring(
                restoreChecklist
                  ? restoreFile(scope.checklistPath, current).pipe(Effect.orDie)
                  : Effect.void,
                sidecarChanged
                  ? restoreFile(sidecar.metaPath, sidecar).pipe(Effect.orDie)
                  : Effect.void,
              ),
            );
          let checklistPublished = false;
          const publishChecklist = Effect.gen(function* () {
            if (sidecarChanged) {
              yield* publishTeamFile(scope.dir, sidecar.metaPath, nextMetaRaw);
            }
            yield* revalidateClosingCheckout;
            if (!current.exists || content !== current.raw) {
              yield* publishTeamFile(scope.dir, scope.checklistPath, content, {
                beforeRename: revalidateClosingCheckout,
              });
              checklistPublished = true;
              yield* revalidateClosingCheckout;
            }
            const downgradedMeta = encodeChecklistMetaJson(nextSidecar);
            if (downgradedMeta !== nextMetaRaw) {
              sidecarChanged = true;
              yield* publishTeamFile(scope.dir, sidecar.metaPath, downgradedMeta);
              nextMetaRaw = downgradedMeta;
            }
          });
          // Candidate settlement retries reuse sidecar evidence after an interrupted publication.
          yield* [...checkoutById.values()].some(({ freshness }) => freshness === "current")
            ? publishChecklist.pipe(
                Effect.onError(() => restorePriorFiles(checklistPublished)),
                Effect.uninterruptible,
              )
            : publishChecklist;
          return {
            result: {
              checklist: buildChecklistResult(
                scope.checklistPath,
                content,
                mergedNext,
                nextMetaRaw,
              ),
              mutatedItemIds: mutatedItemIds as ReadonlyArray<string>,
            },
          };
        });
        return yield* newlyCompletedIds.length === 0
          ? validateAndPublish
          : withChecklistReceiptLock(scope, validateAndPublish);
      }),
    );
  },
);

export const mutateTeamChecklistWithTargets = Effect.fn(
  "TeamScratchpadStore.mutateTeamChecklistWithTargets",
)(function* (
  scope: TeamScratchpadScope,
  rawInput: TeamChecklistMutationInput,
  options?: MutateTeamChecklistOptions,
) {
  return yield* runTeamChecklistMutation(scope, rawInput, undefined, undefined, options);
});

export const mutateTeamChecklist = Effect.fn("TeamScratchpadStore.mutateTeamChecklist")(function* (
  scope: TeamScratchpadScope,
  rawInput: TeamChecklistMutationInput,
  shouldUpdate?: (item: TeamScratchpadChecklistItem) => boolean,
  candidateSettlement?: CandidateSettlement,
) {
  return (yield* runTeamChecklistMutation(scope, rawInput, shouldUpdate, candidateSettlement))
    .checklist;
});

const emptyCandidateIndex = (): CandidateIndex => ({
  selectedReceiptId: null,
  attempts: [],
  priorEvidence: [],
  reviewOutcomes: [],
});

export const readTeamCandidateIndex = Effect.fn("TeamScratchpadStore.readTeamCandidateIndex")(
  function* (scope: TeamScratchpadScope, itemId: string) {
    return yield* withChecklistSnapshot(
      scope,
      readChecklistSidecar(scope, { strict: true }).pipe(
        Effect.map(({ meta }) => meta.get(itemId)?.candidateIndex),
      ),
    );
  },
);

interface HistoricalCandidateSourceEvidence {
  readonly source: typeof ChecklistCandidateSource.Type;
  readonly baseCommit: string;
  readonly command: string;
  readonly files: ReadonlyArray<string>;
  readonly acceptanceCriteria: string;
  readonly evidenceDigest: string;
  readonly evidenceReference: string;
}

export const adoptHistoricalChecklistCandidateSource = Effect.fn(
  "TeamScratchpadStore.adoptHistoricalChecklistCandidateSource",
)(function* (
  scope: TeamScratchpadScope,
  itemId: string,
  authenticatedOwner: ThreadId,
  evidence: HistoricalCandidateSourceEvidence,
  verifyOriginalEvidence: (
    scope: TeamScratchpadScope,
    itemId: string,
    evidence: HistoricalCandidateSourceEvidence,
  ) => Effect.Effect<boolean, OrchestratorMcpFailure>,
) {
  if (authenticatedOwner !== scope.teamThreadId) {
    return yield* candidateStoreFailure("Historical source adoption requires the team owner.");
  }
  const trusted = yield* verifyOriginalEvidence(scope, itemId, evidence);
  if (!trusted) return yield* candidateStoreFailure("Historical source evidence was not verified.");
  yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const sidecar = yield* readChecklistSidecar(scope, { strict: true });
      const item = parseScratchpad(current.raw).checklist.find(({ id }) => id === itemId);
      const previous = sidecar.meta.get(itemId);
      const audit = decodeCandidateSourceAdoption({
        actorThreadId: authenticatedOwner,
        evidenceDigest: evidence.evidenceDigest,
        evidenceReference: evidence.evidenceReference,
        recordedAt: DateTime.formatIso(yield* DateTime.now),
      });
      if (
        item === undefined ||
        item.root !== evidence.source.itemRoot ||
        item.baseSha !== evidence.baseCommit ||
        item.verifyCmd !== evidence.command ||
        (item.files?.length ?? 0) !== evidence.files.length ||
        evidence.files.some((file, index) => item.files?.[index] !== file) ||
        (item.acceptanceCriteria ?? "") !== evidence.acceptanceCriteria ||
        Option.isNone(audit)
      )
        return yield* candidateStoreFailure(
          "Historical source evidence does not match the original item.",
        );
      const live = yield* readChecklistSourceDirectory(evidence.source.itemRoot);
      if (live?.root !== evidence.source.root || live.directoryId !== evidence.source.directoryId) {
        return yield* candidateStoreFailure(
          "Historical source proof does not match the current directory.",
        );
      }
      if (previous?.candidateSource !== undefined) {
        if (
          previous.candidateSource.itemRoot === evidence.source.itemRoot &&
          previous.candidateSource.root === evidence.source.root &&
          previous.candidateSource.directoryId === evidence.source.directoryId &&
          previous.candidateSourceAdoption?.evidenceDigest === evidence.evidenceDigest &&
          previous.candidateSourceAdoption.evidenceReference === evidence.evidenceReference &&
          previous.candidateSourceAdoption.actorThreadId === authenticatedOwner
        )
          return { result: undefined };
        return yield* candidateStoreFailure(
          "The checklist item already has candidate source proof.",
        );
      }
      const meta = new Map(sidecar.meta);
      meta.set(itemId, {
        ...previous,
        candidateSource: evidence.source,
        candidateSourceAdoption: audit.value,
      });
      expireChangedCapRequests(current.raw, meta);
      yield* publishTeamFile(scope.dir, sidecar.metaPath, encodeChecklistMetaJson(meta));
      return { result: undefined };
    }),
  );
});

const validateCurrentCandidatePolicy = Effect.fn(
  "TeamScratchpadStore.validateCurrentCandidatePolicy",
)(function* (
  scope: TeamScratchpadScope,
  item: TeamScratchpadChecklistItem,
  source: typeof ChecklistCandidateSource.Type | undefined,
  binding: Pick<
    CandidateItemBinding,
    "root" | "sourceDirectoryId" | "baseCommit" | "command" | "policyHash"
  >,
) {
  if (
    item.root === undefined ||
    source === undefined ||
    item.root !== source.itemRoot ||
    source.root !== binding.root ||
    source.directoryId !== binding.sourceDirectoryId ||
    item.baseSha !== binding.baseCommit ||
    item.verifyCmd !== binding.command
  )
    return yield* candidateStoreFailure("Candidate binding no longer matches the checklist item.");
  const live = yield* readChecklistSourceDirectory(item.root);
  if (live?.root !== source.root || live.directoryId !== source.directoryId) {
    return yield* candidateStoreFailure("Candidate source identity has changed.");
  }
  const policyHash = candidatePolicyHash({
    teamThreadId: scope.teamThreadId,
    checklistItemId: item.id,
    configuredRoot: item.root,
    root: source.root,
    sourceDirectoryId: source.directoryId,
    baseCommit: binding.baseCommit,
    command: binding.command,
    text: item.text,
    acceptanceCriteria: item.acceptanceCriteria,
    files: item.files,
  });
  if (policyHash !== binding.policyHash) {
    return yield* candidateStoreFailure("Candidate policy no longer matches the checklist item.");
  }
});

const prepareLinkedCandidateAttempt = Effect.fn(
  "TeamScratchpadStore.prepareLinkedCandidateAttempt",
)(function* (
  scope: TeamScratchpadScope,
  item: TeamScratchpadChecklistItem,
  previous: ChecklistItemSidecarMeta | undefined,
  binding: CandidateItemBinding,
  attempt: CandidateAttempt,
) {
  yield* validateCurrentCandidatePolicy(scope, item, previous?.candidateSource, binding);
  const index = previous?.candidateIndex ?? emptyCandidateIndex();
  const isOwner =
    binding.callerThreadId === scope.teamThreadId && binding.authority === "select-and-replay";
  const duplicate = index.attempts.find(({ attemptId }) => attemptId === attempt.attemptId);
  const reviewer = isOwner
    ? undefined
    : (yield* readTeamDelegatedTaskBudgetHistory(scope)).find(
        (task) =>
          task.childThreadId === binding.callerThreadId &&
          task.checklistItemId === item.id &&
          task.registrationState !== "intent" &&
          isIndependentReviewerRole(task.ownerRole) &&
          (task.baseSha === null || task.baseSha === item.baseSha) &&
          (duplicate === undefined
            ? task.checklistSettledKey === undefined
            : task.taskId === duplicate.reviewerTaskId),
      );
  if (
    !isOwner &&
    (binding.authority !== "replay" ||
      attempt.targetReceiptId === undefined ||
      reviewer === undefined)
  )
    return yield* candidateStoreFailure(
      "Candidate replay requires an assigned independent reviewer.",
    );

  const prepared = yield* prepareCandidateAttempt(scope, binding, attempt, reviewer?.taskId);
  if (duplicate !== undefined) {
    if (duplicate.receiptId !== prepared.record.receipt.id) {
      return yield* candidateStoreFailure(
        "Candidate attempt ID was already used with different evidence.",
      );
    }
    const record = yield* readIndexedCandidateReceipt(scope, item.id, duplicate.receiptId);
    return { index, record, duplicate: true } as const;
  }
  if (index.selectedReceiptId !== attempt.expectedSelectedReceiptId) {
    return yield* candidateStoreFailure(
      "Selected candidate changed while this attempt was running.",
    );
  }
  if (attempt.targetReceiptId === undefined) {
    if (item.status === "completed") {
      return yield* candidateStoreFailure(
        "Completed items must be reopened before selecting a candidate.",
      );
    }
  } else {
    if (
      reviewer?.checklistSettledKey !== undefined ||
      !index.attempts.some(({ receiptId }) => receiptId === attempt.targetReceiptId)
    ) {
      return yield* candidateStoreFailure("Replay target or reviewer task is not available.");
    }
    const target = yield* readIndexedCandidateReceipt(scope, item.id, attempt.targetReceiptId);
    if (
      target.manifest.targetReceiptId !== undefined ||
      !sameCandidateInput(target.manifest, prepared.record.manifest)
    )
      return yield* candidateStoreFailure(
        "Replay does not match the selected receipt's immutable input.",
      );
  }
  yield* sealCandidateObjects(scope, prepared.objects);
  const receiptId = prepared.record.receipt.id;
  return {
    index: {
      ...index,
      selectedReceiptId:
        attempt.targetReceiptId === undefined ? receiptId : index.selectedReceiptId,
      attempts: [
        ...index.attempts,
        {
          attemptId: attempt.attemptId,
          receiptId,
          ...(reviewer === undefined ? {} : { reviewerTaskId: reviewer.taskId }),
          ...(attempt.targetReceiptId === undefined
            ? {}
            : { targetReceiptId: attempt.targetReceiptId }),
        },
      ],
    },
    record: prepared.record,
    duplicate: false,
  } as const;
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
  readonly superseded?: boolean;
  readonly checkoutEvidence?: CheckoutEvidence | undefined;
}

type LinkedCandidateRecord = Effect.Success<ReturnType<typeof readIndexedCandidateReceipt>>;

const recordChecklistVerificationAttemptWithCandidate = Effect.fn(
  "TeamScratchpadStore.recordChecklistVerificationAttempt",
)(function* (
  scope: TeamScratchpadScope,
  input: RecordChecklistVerificationAttemptInput,
  candidate?: { readonly binding: CandidateItemBinding; readonly attempt: CandidateAttempt },
  checkoutAttemptFence?: CheckoutAttemptFence,
): Effect.fn.Return<
  RecordChecklistVerificationAttemptResult & { readonly candidateRecord?: LinkedCandidateRecord },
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
  return yield* withTeamFileMutation<
    RecordChecklistVerificationAttemptResult & { readonly candidateRecord?: LinkedCandidateRecord },
    OrchestratorMcpFailure,
    FileSystem.FileSystem | Path.Path
  >(scope.dir, scope.checklistPath, (current) => {
    const record = Effect.gen(function* () {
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
      const checkoutAttempt = prevMeta?.checkoutAttempt;
      if (checkoutAttemptFence !== undefined) {
        const hostPlatform = yield* HostProcess.Platform;
        const exemptFiles = computeSiblingExemptFiles(existingRich, mergedExisting, hostPlatform);
        const keys = yield* readLatestImplementationKeys(scope, [targetId]);
        if (
          !matchesCheckoutAttempt(
            existingRich,
            checkoutAttempt,
            checkoutAttemptFence,
            keys.get(targetId) ?? "",
            exemptFiles,
          )
        ) {
          return {
            result: {
              revision: checklistRevision(current.raw, sidecar.raw),
              item: existingRich,
              circuitBreakerTripped: existingRich.circuitBreakerTripped === true,
              circuitBreakerJustTripped: false,
              superseded: true,
            },
          };
        }
      }
      const linked =
        candidate === undefined
          ? undefined
          : yield* prepareLinkedCandidateAttempt(
              scope,
              existingRich,
              prevMeta,
              candidate.binding,
              candidate.attempt,
            );
      if (linked?.duplicate === true) {
        const recovered =
          prevMeta?.circuitBreakerTripped === true
            ? clearTrippedChecklistClaim(existingItem)
            : existingItem;
        const checklist =
          recovered === existingItem
            ? existing.checklist
            : existing.checklist.map((item) => (item.id === targetId ? recovered : item));
        const content =
          recovered === existingItem
            ? current.raw
            : serializeScratchpad({ checklist, notes: existing.rawNotes });
        if (recovered !== existingItem && !verifyChecklistRoundTrip(content, checklist)) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Checklist serialization round-trip verification failed; aborted write.",
          });
        }
        return {
          nextContent: content !== current.raw ? content : undefined,
          result: {
            revision: checklistRevision(content, sidecar.raw),
            item: existingRich,
            circuitBreakerTripped: existingRich.circuitBreakerTripped === true,
            circuitBreakerJustTripped: false,
            candidateRecord: linked.record,
          },
        };
      }
      let verificationEvidence = prevMeta?.verificationEvidence;
      let index = linked?.index ?? prevMeta?.candidateIndex ?? emptyCandidateIndex();
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const suppliedEvidence: VerificationEvidence | undefined =
        linked === undefined
          ? input.evidence
          : {
              kind: "diff_verified",
              passed: input.passed,
              summary: `Candidate verification ${linked.record.manifest.status}.`,
              candidateReceiptId: linked.record.receipt.id,
              recordedAt: nowIso,
            };
      const decodedEvidence =
        suppliedEvidence === undefined
          ? undefined
          : decodeVerificationEvidenceOption(suppliedEvidence);
      if (decodedEvidence !== undefined && Option.isNone(decodedEvidence)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Invalid verificationEvidence entry on verification attempt.",
        });
      }
      if (linked === undefined && decodedEvidence?.value.candidateReceiptId !== undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: FORGED_CANDIDATE_EVIDENCE_MESSAGE,
        });
      }
      index =
        archiveChecklistEvidence(
          index,
          verificationEvidence,
          linked !== undefined && decodedEvidence !== undefined
            ? [decodedEvidence.value]
            : undefined,
        ) ?? index;
      if (linked === undefined) {
        index = {
          ...index,
          priorEvidence: [
            ...index.priorEvidence,
            decodedEvidence?.value ?? {
              kind: "diff_verified",
              passed: input.passed,
              summary:
                input.rootErrorSignature?.slice(0, 1_000).trim() ||
                `Live verification ${input.passed ? "passed" : "failed"}.`,
              recordedAt: nowIso,
            },
          ],
        };
      }
      if (decodedEvidence !== undefined) {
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

      const updatedChecklistItem = nextTripped
        ? clearTrippedChecklistClaim(existingItem)
        : existingItem;
      const nextChecklist =
        updatedChecklistItem === existingItem
          ? existing.checklist
          : existing.checklist.map((item) => (item.id === targetId ? updatedChecklistItem : item));

      const nextSidecar = new Map<string, ChecklistItemSidecarMeta>(sidecar.meta);
      const nextStatus = nextTripped ? ("blocked" as const) : prevMeta?.status;
      const nextMeta: ChecklistItemSidecarMeta = {
        ...(prevMeta?.checkoutPinned === true ? { checkoutPinned: true } : {}),
        ...(prevMeta?.initialDirtyFiles ? { initialDirtyFiles: prevMeta.initialDirtyFiles } : {}),
        ...(checkoutAttempt === undefined
          ? {}
          : {
              checkoutAttempt:
                checkoutAttemptFence?.evidence === undefined
                  ? checkoutAttempt
                  : { ...checkoutAttempt, evidence: checkoutAttemptFence.evidence },
            }),
        candidateIndex: index,
        ...(prevMeta?.candidateSourceAdoption !== undefined
          ? { candidateSourceAdoption: prevMeta.candidateSourceAdoption }
          : {}),
        ...(prevMeta?.candidateSource !== undefined
          ? { candidateSource: prevMeta.candidateSource }
          : {}),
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
        ...(prevMeta?.capDecisionReceipts !== undefined
          ? { capDecisionReceipts: prevMeta.capDecisionReceipts }
          : {}),
        ...(prevMeta?.capRequest !== undefined ? { capRequest: prevMeta.capRequest } : {}),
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

      expireChangedCapRequests(content, nextSidecar);
      const checkoutEvidence =
        encodeChecklistMetaJson(nextSidecar) === sidecar.raw
          ? undefined
          : yield* publishCheckoutEvidence(
              scope,
              sidecar.metaPath,
              nextSidecar,
              targetId,
              checkoutAttemptFence,
            );
      const nextMetaRaw = encodeChecklistMetaJson(nextSidecar);

      const mergedNext = mergeChecklistWithSidecar(nextChecklist, nextSidecar);
      const updatedItem = mergedNext.find((candidate) => candidate.id === targetId)!;
      return {
        nextContent: !current.exists || content !== current.raw ? content : undefined,
        result: {
          revision: checklistRevision(content, nextMetaRaw),
          item: updatedItem,
          circuitBreakerTripped: nextTripped,
          circuitBreakerJustTripped,
          ...(checkoutAttemptFence === undefined ? {} : { superseded: false }),
          ...(checkoutEvidence === undefined ? {} : { checkoutEvidence }),
          ...(linked === undefined ? {} : { candidateRecord: linked.record }),
        },
      };
    });
    return checkoutAttemptFence === undefined ? record : withChecklistReceiptLock(scope, record);
  });
});

export const recordChecklistVerificationAttempt = Effect.fn(
  "TeamScratchpadStore.recordVerification",
)(function* (
  scope: TeamScratchpadScope,
  input: RecordChecklistVerificationAttemptInput,
  checkoutAttemptFence?: CheckoutAttemptFence,
) {
  return yield* recordChecklistVerificationAttemptWithCandidate(
    scope,
    input,
    undefined,
    checkoutAttemptFence,
  );
});

export const persistTeamCandidateAttempt = Effect.fn(
  "TeamScratchpadStore.persistTeamCandidateAttempt",
)(function* (scope: TeamScratchpadScope, binding: CandidateItemBinding, attempt: CandidateAttempt) {
  const result = yield* recordChecklistVerificationAttemptWithCandidate(
    scope,
    {
      id: binding.checklistItemId,
      passed: attempt.status === "passed",
      rootErrorSignature: attempt.rootErrorSignature,
    },
    { binding, attempt },
  );
  if (result.candidateRecord === undefined) {
    return yield* candidateStoreFailure("Candidate receipt was not persisted.");
  }
  return result.candidateRecord;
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
      const canClaimUnclaimedInProgress =
        !input.repairOnly && item.status === "in_progress" && item.claim === undefined;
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
      } else if (item.status !== "pending" && !canClaimUnclaimedInProgress && !canTransferClaim) {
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
      const nextSidecar = new Map(sidecar.meta);
      expireChangedCapRequests(content, nextSidecar);
      const raw = encodeChecklistMetaJson(nextSidecar);
      if (raw !== sidecar.raw) yield* publishTeamFile(scope.dir, sidecar.metaPath, raw);
      const mergedNext = mergeChecklistWithSidecar(patched.items, nextSidecar);
      return {
        nextContent: content,
        result: buildChecklistResult(scope.checklistPath, content, mergedNext, raw),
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
        const sidecar = yield* readChecklistSidecar(scope, { strict: true });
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
        const nextSidecar = new Map(sidecar.meta);
        expireChangedCapRequests(content, nextSidecar);
        const raw = encodeChecklistMetaJson(nextSidecar);
        if (raw !== sidecar.raw) yield* publishTeamFile(scope.dir, sidecar.metaPath, raw);
        const mergedNext = mergeChecklistWithSidecar(patched.items, nextSidecar);
        return {
          nextContent: content,
          result: buildChecklistResult(scope.checklistPath, content, mergedNext, raw),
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
  readonly textHash?: string | undefined;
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

export function sha256Hex(value: string | Uint8Array): string {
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
        ...(typeof rec.textHash === "string" ? { textHash: rec.textHash } : {}),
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
    entries: trimEntriesToMaxCount(entries) ?? entries.slice(-MAX_INDEXED_SCRATCHPAD_ENTRIES),
    ...(Option.isSome(adaptiveDecisionOption)
      ? { adaptiveDecision: adaptiveDecisionOption.value }
      : {}),
    ...(modeTransitions !== undefined ? { modeTransitions } : {}),
    ...(Option.isSome(telemetryOption) ? { telemetry: telemetryOption.value } : {}),
  };
}

function jsonStringContentUtf8BytesUpTo(value: string, maxBytes: number): number {
  if (maxBytes < 0) return maxBytes + 1;
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) {
      return maxBytes + 1;
    }
  }
  return bytes;
}

function jsonStringPrefixByEncodedUtf8Bytes(value: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 0 || value.length === 0) return "";
  let bytes = 0;
  let i = 0;
  while (i < value.length) {
    const code = value.charCodeAt(i);
    let step = 1;
    let charBytes: number;
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      charBytes = 2;
    } else if (code < 0x20) {
      charBytes = 6;
    } else if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      charBytes = 6;
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxJsonBytes) {
      break;
    }
    bytes += charBytes;
    i += step;
  }
  return i === value.length ? value : value.slice(0, i);
}

function buildEvictionOrder(
  entries: ReadonlyArray<IndexedScratchpadEntry>,
  requiredEntry: IndexedScratchpadEntry | undefined,
): Array<number> {
  const ordinary: Array<number> = [];
  const evictableCheckpoints: Array<number> = [];
  let totalCheckpoints = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const isCheckpoint = entry.metadata.kind === "checkpoint";
    if (isCheckpoint) {
      totalCheckpoints += 1;
    }
    if (entry === requiredEntry) {
      continue;
    }
    if (isCheckpoint) {
      evictableCheckpoints.push(i);
    } else {
      ordinary.push(i);
    }
  }
  const maxEvictableCheckpoints = Math.min(
    evictableCheckpoints.length,
    Math.max(0, totalCheckpoints - 1),
  );
  for (let i = 0; i < maxEvictableCheckpoints; i += 1) {
    ordinary.push(evictableCheckpoints[i]!);
  }
  return ordinary;
}

function trimEntriesToMaxCount(
  entries: ReadonlyArray<IndexedScratchpadEntry>,
  requiredEntry?: IndexedScratchpadEntry,
): Array<IndexedScratchpadEntry> | null {
  if (entries.length <= MAX_INDEXED_SCRATCHPAD_ENTRIES) {
    return [...entries];
  }
  const excess = entries.length - MAX_INDEXED_SCRATCHPAD_ENTRIES;
  const evictionOrder = buildEvictionOrder(entries, requiredEntry);
  if (evictionOrder.length < excess) {
    return null;
  }
  const dropped = new Uint8Array(entries.length);
  for (let i = 0; i < excess; i += 1) {
    dropped[evictionOrder[i]!] = 1;
  }
  const trimmed: Array<IndexedScratchpadEntry> = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (dropped[i] === 0) {
      trimmed.push(entries[i]!);
    }
  }
  return trimmed;
}

function encodeScratchpadIndexJson(
  index: TeamScratchpadIndexFile,
  options?: { readonly requiredEntry?: IndexedScratchpadEntry },
): string | null {
  const requiredEntry = options?.requiredEntry;
  const hasAdaptiveState =
    index.adaptiveDecision !== undefined ||
    (index.modeTransitions !== undefined && index.modeTransitions.length > 0) ||
    index.telemetry !== undefined;
  if (index.entries.length === 0 && !hasAdaptiveState) {
    return requiredEntry !== undefined ? null : "";
  }

  const hadCheckpoint = index.entries.some((entry) => entry.metadata.kind === "checkpoint");
  let entries = trimEntriesToMaxCount(index.entries, requiredEntry);
  if (entries === null) return null;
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

  const emptyPayload = buildPayload([]);
  const baseBytes = Buffer.byteLength(emptyPayload, "utf8");
  if (baseBytes > MAX_SCRATCHPAD_INDEX_BYTES) {
    return null;
  }
  if (entries.length === 0) {
    if (requiredEntry !== undefined || hadCheckpoint) {
      return null;
    }
    return hasAdaptiveState ? emptyPayload : "";
  }

  const entryBytes = new Array<number>(entries.length);
  let totalEntryBytes = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const shellRaw = JSON.stringify({ ...entry, text: "", body: "" }, null, 2);
    let newlines = 0;
    for (let pos = shellRaw.indexOf("\n"); pos !== -1; pos = shellRaw.indexOf("\n", pos + 1)) {
      newlines += 1;
    }
    const shellBytes = Buffer.byteLength(shellRaw, "utf8") + 4 * (newlines + 1);
    let bytes: number;
    if (shellBytes > MAX_SCRATCHPAD_INDEX_BYTES) {
      bytes = MAX_SCRATCHPAD_INDEX_BYTES + 1;
    } else {
      const textBytes = jsonStringContentUtf8BytesUpTo(
        entry.text,
        MAX_SCRATCHPAD_INDEX_BYTES - shellBytes,
      );
      if (shellBytes + textBytes > MAX_SCRATCHPAD_INDEX_BYTES) {
        bytes = MAX_SCRATCHPAD_INDEX_BYTES + 1;
      } else {
        const bodyBytes = jsonStringContentUtf8BytesUpTo(
          entry.body,
          MAX_SCRATCHPAD_INDEX_BYTES - shellBytes - textBytes,
        );
        const sum = shellBytes + textBytes + bodyBytes;
        bytes = sum > MAX_SCRATCHPAD_INDEX_BYTES ? MAX_SCRATCHPAD_INDEX_BYTES + 1 : sum;
      }
    }
    entryBytes[i] = bytes;
    totalEntryBytes += bytes;
  }

  let totalBytes = baseBytes + 4 + totalEntryBytes + 2 * (entries.length - 1);
  let keptEntryBytes = entryBytes;
  if (totalBytes > MAX_SCRATCHPAD_INDEX_BYTES && entries.length > 1) {
    const evictionOrder = buildEvictionOrder(entries, requiredEntry);
    const dropped = new Uint8Array(entries.length);
    let keptCount = entries.length;
    for (
      let i = 0;
      i < evictionOrder.length && totalBytes > MAX_SCRATCHPAD_INDEX_BYTES && keptCount > 1;
      i += 1
    ) {
      const idx = evictionOrder[i]!;
      dropped[idx] = 1;
      keptCount -= 1;
      totalBytes -= entryBytes[idx]! + 2;
    }
    if (keptCount < entries.length) {
      const nextEntries: Array<IndexedScratchpadEntry> = [];
      const nextEntryBytes: Array<number> = [];
      for (let i = 0; i < entries.length; i += 1) {
        if (dropped[i] === 0) {
          nextEntries.push(entries[i]!);
          nextEntryBytes.push(entryBytes[i]!);
        }
      }
      entries = nextEntries;
      keptEntryBytes = nextEntryBytes;
    }
  }

  const needsCompaction =
    keptEntryBytes.some((bytes) => bytes > MAX_SCRATCHPAD_INDEX_BYTES) ||
    totalBytes > MAX_SCRATCHPAD_INDEX_BYTES;

  let serialized = "";
  let serializedBytes = 0;
  if (!needsCompaction) {
    serialized = buildPayload(entries);
    serializedBytes = Buffer.byteLength(serialized, "utf8");
  }

  if ((needsCompaction || serializedBytes > MAX_SCRATCHPAD_INDEX_BYTES) && entries.length >= 1) {
    const prepared = entries.map((entry) => ({
      entry,
      preservedTextHash: entry.textHash ?? sha256Hex(entry.text),
      textJsonBytes: jsonStringContentUtf8BytesUpTo(entry.text, Number.MAX_SAFE_INTEGER),
      bodyJsonBytes: jsonStringContentUtf8BytesUpTo(entry.body, Number.MAX_SAFE_INTEGER),
    }));
    const emptiedEntries: ReadonlyArray<IndexedScratchpadEntry> = prepared.map(
      ({ entry, preservedTextHash }) => ({
        ...entry,
        text: "",
        textHash: preservedTextHash,
        body: "",
      }),
    );
    const emptiedSerialized = buildPayload(emptiedEntries);
    const emptiedBytes = Buffer.byteLength(emptiedSerialized, "utf8");
    if (emptiedBytes > MAX_SCRATCHPAD_INDEX_BYTES) {
      if (
        entries.length === 1 &&
        entries[0]!.metadata.kind !== "checkpoint" &&
        entries[0]! !== requiredEntry
      ) {
        entries = [];
        serialized = hasAdaptiveState ? emptyPayload : "";
        serializedBytes = hasAdaptiveState ? baseBytes : 0;
      } else {
        return null;
      }
    } else {
      const totalSourceBytes = prepared.reduce(
        (sum, item) => sum + item.textJsonBytes + item.bodyJsonBytes,
        0,
      );
      const candidateForBudget = (budgetBytes: number): string => {
        if (budgetBytes <= 0 || totalSourceBytes === 0) return emptiedSerialized;
        let remainingBudget = budgetBytes;
        let remainingSource = totalSourceBytes;
        const compactedEntries = prepared.map((item) => {
          const itemSourceBytes = item.textJsonBytes + item.bodyJsonBytes;
          const itemBudget =
            remainingSource <= 0
              ? 0
              : itemSourceBytes >= remainingSource
                ? remainingBudget
                : Math.floor((remainingBudget * itemSourceBytes) / remainingSource);
          remainingBudget -= itemBudget;
          remainingSource -= itemSourceBytes;
          const textBudget =
            itemSourceBytes === 0
              ? 0
              : Math.floor((itemBudget * item.textJsonBytes) / itemSourceBytes);
          const bodyBudget = itemBudget - textBudget;
          return {
            ...item.entry,
            text: jsonStringPrefixByEncodedUtf8Bytes(item.entry.text, textBudget),
            textHash: item.preservedTextHash,
            body: jsonStringPrefixByEncodedUtf8Bytes(item.entry.body, bodyBudget),
          };
        });
        return buildPayload(compactedEntries);
      };
      const availableBytes = Math.max(0, MAX_SCRATCHPAD_INDEX_BYTES - emptiedBytes);
      const maxContentBudget = Math.min(totalSourceBytes, availableBytes);
      let best = emptiedSerialized;
      let bestBytes = emptiedBytes;
      if (maxContentBudget > 0) {
        const directCandidate = candidateForBudget(maxContentBudget);
        const directBytes = Buffer.byteLength(directCandidate, "utf8");
        if (directBytes <= MAX_SCRATCHPAD_INDEX_BYTES) {
          best = directCandidate;
          bestBytes = directBytes;
        } else {
          let low = 0;
          let high = maxContentBudget - 1;
          while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            const candidate = candidateForBudget(mid);
            const candidateBytes = Buffer.byteLength(candidate, "utf8");
            if (candidateBytes <= MAX_SCRATCHPAD_INDEX_BYTES) {
              low = mid;
              best = candidate;
              bestBytes = candidateBytes;
            } else {
              high = mid - 1;
            }
          }
        }
      }
      serialized = best;
      serializedBytes = bestBytes;
    }
  }
  if (entries.length > MAX_INDEXED_SCRATCHPAD_ENTRIES) {
    return null;
  }
  if (serializedBytes > MAX_SCRATCHPAD_INDEX_BYTES) {
    return null;
  }
  if (requiredEntry !== undefined && !entries.includes(requiredEntry)) {
    return null;
  }
  if (hadCheckpoint && !entries.some((entry) => entry.metadata.kind === "checkpoint")) {
    return null;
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

function matchIndexedScratchpadEntries(
  parsedEntries: ReadonlyArray<ScratchpadNoteEntry>,
  indexedEntries: ReadonlyArray<IndexedScratchpadEntry>,
): ReadonlyArray<IndexedScratchpadEntry | undefined> {
  const matches = new Array<IndexedScratchpadEntry | undefined>(parsedEntries.length);
  if (parsedEntries.length === 0 || indexedEntries.length === 0) {
    return matches;
  }

  const byIdempotencyKey = new Map<string, Array<number>>();
  const byText = new Map<string, Array<number>>();
  const byTextHash = new Map<string, Array<number>>();
  for (let i = 0; i < indexedEntries.length; i += 1) {
    const entry = indexedEntries[i]!;
    if (entry.idempotencyKey !== undefined) {
      const bucket = byIdempotencyKey.get(entry.idempotencyKey);
      if (bucket === undefined) byIdempotencyKey.set(entry.idempotencyKey, [i]);
      else bucket.push(i);
    }
    if (entry.textHash !== undefined) {
      const hashBucket = byTextHash.get(entry.textHash);
      if (hashBucket === undefined) byTextHash.set(entry.textHash, [i]);
      else hashBucket.push(i);
    } else {
      const textBucket = byText.get(entry.text);
      if (textBucket === undefined) byText.set(entry.text, [i]);
      else textBucket.push(i);
    }
  }

  const usedIndices = new Set<number>();
  const sourceTextHashes =
    byTextHash.size > 0 ? new Array<string | undefined>(parsedEntries.length) : undefined;
  const getHashBucket = (sourceIndex: number): ReadonlyArray<number> | undefined => {
    if (sourceTextHashes === undefined) return undefined;
    let hash = sourceTextHashes[sourceIndex];
    if (hash === undefined) {
      hash = sha256Hex(parsedEntries[sourceIndex]!.text);
      sourceTextHashes[sourceIndex] = hash;
    }
    return byTextHash.get(hash);
  };

  const claimFromBuckets = (
    sourceIndex: number,
    predicate: (candidate: IndexedScratchpadEntry) => boolean,
  ): IndexedScratchpadEntry | undefined => {
    const buckets = [
      getHashBucket(sourceIndex),
      byText.get(parsedEntries[sourceIndex]!.text),
    ] as const;
    let bestIdx = -1;
    for (const bucket of buckets) {
      if (bucket === undefined) continue;
      for (const idx of bucket) {
        if (bestIdx !== -1 && idx >= bestIdx) break;
        if (usedIndices.has(idx)) continue;
        if (predicate(indexedEntries[idx]!)) {
          bestIdx = idx;
          break;
        }
      }
    }
    if (bestIdx === -1) return undefined;
    usedIndices.add(bestIdx);
    return indexedEntries[bestIdx];
  };

  for (let i = 0; i < parsedEntries.length; i += 1) {
    const idempotencyKey = parsedEntries[i]!.idempotencyKey;
    if (idempotencyKey === undefined) continue;
    const bucket = byIdempotencyKey.get(idempotencyKey);
    if (bucket === undefined) continue;
    for (const idx of bucket) {
      if (!usedIndices.has(idx)) {
        usedIndices.add(idx);
        matches[i] = indexedEntries[idx];
        break;
      }
    }
  }

  for (let i = 0; i < parsedEntries.length; i += 1) {
    if (matches[i] !== undefined) continue;
    const timestamp = parsedEntries[i]!.timestamp;
    if (timestamp === undefined) continue;
    matches[i] = claimFromBuckets(i, (candidate) => candidate.timestamp === timestamp);
  }

  for (let i = 0; i < parsedEntries.length; i += 1) {
    if (matches[i] !== undefined) continue;
    if (parsedEntries[i]!.timestamp !== undefined) continue;
    matches[i] = claimFromBuckets(i, (candidate) => candidate.timestamp === undefined);
  }

  for (let i = 0; i < parsedEntries.length; i += 1) {
    if (matches[i] !== undefined) continue;
    const sourceTimestamp = parsedEntries[i]!.timestamp;
    matches[i] = claimFromBuckets(
      i,
      (candidate) => sourceTimestamp === undefined || candidate.timestamp === undefined,
    );
  }

  for (let i = 0; i < parsedEntries.length; i += 1) {
    if (matches[i] !== undefined) continue;
    matches[i] = claimFromBuckets(i, () => true);
  }

  return matches;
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
  readonly id?: string | undefined;
  readonly checklistItemId?: string | undefined;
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

interface QueryScratchpadRelevantInput extends Omit<TeamScratchpadReadInput, "tail"> {
  /** Assignment first, then direct prerequisites, then unlinked team knowledge. */
  readonly focus?: Pick<OrchestrationV2ThreadScratchpadItem, "id" | "dependsOn"> | undefined;
  /** Exclude system-generated handoff/compaction checkpoints that embed checklist state. */
  readonly excludeGeneratedChecklistCheckpoints?: boolean | undefined;
}

const GENERATED_CHECKPOINT_CHECKLIST_RE =
  /(?:^|\n)(?:Checklist:\s*\d+\/\d+\s+completed\b|Unresolved blockers:\n-\s*\[(?:blocked|failed)\]\s+chk_)/i;

function isGeneratedChecklistBearingCheckpoint(
  source: ScratchpadNoteEntry,
  indexed: IndexedScratchpadEntry | undefined,
  metadata: ScratchpadEntryMetadata,
): boolean {
  const idempotencyKey = (source.idempotencyKey ?? indexed?.idempotencyKey)?.trim();
  const hasGeneratedKey =
    idempotencyKey !== undefined &&
    (idempotencyKey.startsWith("handoff:") || idempotencyKey.startsWith("idle-compact:"));
  const author = (source.author ?? indexed?.author)?.trim().toLowerCase();
  const isSystemAuthor = author === "system";
  const heading = (indexed?.heading ?? extractScratchpadEntryHeading(source.text))?.trim();
  const isGeneratedHeading =
    heading === "Pre-Handoff Checkpoint" || heading === "Pre-Compaction Checkpoint";
  const tags = metadata.tags ?? [];
  const hasGeneratedTag =
    tags.includes("pre-handoff") ||
    tags.includes("pre-compaction") ||
    tags.includes("idle-compact");
  const isSystemGeneratedCheckpoint =
    (hasGeneratedKey && (isSystemAuthor || metadata.kind === "checkpoint" || isGeneratedHeading)) ||
    (isSystemAuthor && metadata.kind === "checkpoint" && (isGeneratedHeading || hasGeneratedTag)) ||
    (isSystemAuthor && isGeneratedHeading);
  if (!isSystemGeneratedCheckpoint) return false;
  const body = indexed?.body ?? source.text;
  return GENERATED_CHECKPOINT_CHECKLIST_RE.test(body);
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
  filters: QueryScratchpadRelevantInput & {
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
  const id = filters.id?.trim();
  const matchedIndexedEntries = matchIndexedScratchpadEntries(parsedEntries, index.entries);
  const fileHashCache = new Map<string, WorkspaceFileHashCacheEntry>();
  const candidates: Array<EvaluatedScratchpadCandidate> = [];

  for (let i = 0; i < parsedEntries.length; i += 1) {
    const source = parsedEntries[i]!;
    const indexed = matchedIndexedEntries[i];
    const baseMetadata: ScratchpadEntryMetadata = indexed?.metadata ?? {
      id: `legacy_${i}`,
      kind: "note",
      scope: "team",
      verified: false,
      version: 1,
    };
    if (id !== undefined && baseMetadata.id !== id) continue;
    const linkedId = baseMetadata.checklistItemId;
    if (filters.checklistItemId !== undefined && linkedId !== filters.checklistItemId) continue;
    if (
      filters.focus !== undefined &&
      linkedId !== undefined &&
      linkedId !== filters.focus.id &&
      !filters.focus.dependsOn?.includes(linkedId)
    )
      continue;
    if (!matchesScratchpadRootIsolation(baseMetadata, queryRootKey)) continue;
    if (filters.scope !== undefined && baseMetadata.scope !== filters.scope) continue;
    if (filters.kind !== undefined && baseMetadata.kind !== filters.kind) continue;
    if (filters.verifiedOnly === true && !baseMetadata.verified) continue;
    if (filters.excludeHypotheses === true && baseMetadata.kind === "hypothesis") continue;
    if (
      filters.excludeGeneratedChecklistCheckpoints === true &&
      isGeneratedChecklistBearingCheckpoint(source, indexed, baseMetadata)
    ) {
      continue;
    }
    if (normalizedAuthor !== undefined) {
      const entryAuthor = (source.author ?? indexed?.author)?.trim().toLowerCase();
      if (entryAuthor !== normalizedAuthor) continue;
    }
    if (filters.sinceMs !== undefined && filters.sinceMs !== null) {
      const ts = source.timestampMs ?? indexed?.timestampMs;
      if (ts === undefined || ts <= filters.sinceMs) continue;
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

/** Input is already ranked and restricted to this item's scope. Keep one result per prerequisite before repeats. */
export function prioritizeChecklistHandoffs<T>(
  ranked: ReadonlyArray<T>,
  itemId: string,
  link: (entry: T) => string | undefined,
): T[] {
  const assigned: T[] = [];
  const dependencies = new Map<string, T>();
  const repeats: T[] = [];
  const general: T[] = [];
  for (const entry of ranked) {
    const id = link(entry);
    if (id === undefined) general.push(entry);
    else if (id === itemId) assigned.push(entry);
    else if (!dependencies.has(id)) dependencies.set(id, entry);
    else repeats.push(entry);
  }
  return [
    ...assigned.slice(0, 1),
    ...dependencies.values(),
    ...assigned.slice(1),
    ...repeats,
    ...general,
  ];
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
        ...input,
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
      .map(({ entry }) => entry);

    let ordered = scored;
    let shortened = false;
    if (input.focus) {
      const limit = input.limit ?? DEFAULT_SCRATCHPAD_READ_LIMIT;
      const noteBytes = Math.min(640, Math.floor((input.maxBytes ?? 2_048) / 2) - 1);
      ordered = prioritizeChecklistHandoffs(
        scored,
        input.focus.id,
        (entry) => entry.metadata?.checklistItemId,
      )
        .slice(0, limit)
        .map((entry) => {
          if (!entry.metadata) return entry;
          const { id, checklistItemId, kind, verified } = entry.metadata;
          const labelled = `[${checklistItemId ?? "team"} ${kind}${verified ? "" : " unverified"} ${id}] ${entry.text}`;
          const text = boundedTaskNote(labelled, noteBytes);
          if (text !== labelled) shortened = true;
          return { ...entry, text };
        });
    }
    const packed = packScratchpadEntriesToBudget(
      ordered,
      input.limit ?? DEFAULT_SCRATCHPAD_READ_LIMIT,
      input.maxBytes ?? DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
      "head",
    );

    return {
      ...scratchpadMetadata(scope.scratchpadPath, current.raw),
      exists: current.exists && current.raw.trim().length > 0,
      notes: packed.notes,
      truncated: packed.truncated || shortened || ordered.length < scored.length,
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
      input.checklistItemId !== undefined ||
      input.id !== undefined ||
      input.root !== undefined ||
      input.scope !== undefined ||
      input.kind !== undefined ||
      input.verifiedOnly !== undefined ||
      input.includeStale !== undefined ||
      input.excludeHypotheses !== undefined;

    if (hasRelevanceQuery) {
      const relevant = yield* queryScratchpadRelevant(scope, {
        ...input,
        limit: input.limit ?? input.tail,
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
      ...input,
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

export interface TeamFileCheckpoint {
  readonly path: string;
  readonly note: string;
}

function samePosixOrWinFileIdentity(left: NodeFS.BigIntStats, right: NodeFS.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

async function verifyConfinedRegularFileSha256(
  rootDir: string,
  relativePath: string,
  expectedSha256: string,
): Promise<boolean> {
  const rootBefore = await NodeFSP.lstat(rootDir, { bigint: true });
  if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory()) return false;
  const realRoot = await NodeFSP.realpath(rootDir);
  const canonicalRoot = await NodeFSP.lstat(realRoot, { bigint: true });
  if (!canonicalRoot.isDirectory() || !samePosixOrWinFileIdentity(rootBefore, canonicalRoot)) {
    return false;
  }

  const segments = relativePath.split("/");
  let currentDir = realRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    currentDir = NodePath.join(currentDir, segments[i]!);
    const dirStat = await NodeFSP.lstat(currentDir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  }
  const targetPath = NodePath.join(currentDir, segments[segments.length - 1]!);
  if (NodePath.relative(realRoot, targetPath).split(NodePath.sep).join("/") !== relativePath) {
    return false;
  }
  const before = await NodeFSP.lstat(targetPath, { bigint: true });
  const limit = BigInt(MAX_HASHABLE_FILE_BYTES);
  if (before.isSymbolicLink() || !before.isFile() || before.size > limit) return false;

  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(targetPath, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !samePosixOrWinFileIdentity(before, opened) || opened.size > limit) {
      return false;
    }
    const digest = NodeCrypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, Number(opened.size))));
    let remaining = Number(opened.size);
    let offset = 0;
    while (remaining > 0) {
      const toRead = Math.min(chunk.length, remaining);
      const { bytesRead } = await handle.read(chunk, 0, toRead, offset);
      if (bytesRead === 0) return false;
      digest.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
      remaining -= bytesRead;
    }
    if ((await handle.read(Buffer.allocUnsafe(1), 0, 1, offset)).bytesRead !== 0) {
      return false;
    }

    const rootAfter = await NodeFSP.lstat(rootDir, { bigint: true });
    const after = await NodeFSP.lstat(targetPath, { bigint: true });
    const realTarget = await NodeFSP.realpath(targetPath);
    const relAfter = NodePath.relative(realRoot, realTarget);
    if (
      rootAfter.isSymbolicLink() ||
      !rootAfter.isDirectory() ||
      !samePosixOrWinFileIdentity(rootBefore, rootAfter) ||
      after.isSymbolicLink() ||
      !after.isFile() ||
      !samePosixOrWinFileIdentity(opened, after) ||
      after.size !== opened.size ||
      (await NodeFSP.realpath(rootDir)) !== realRoot ||
      relAfter.length === 0 ||
      relAfter.startsWith("..") ||
      NodePath.isAbsolute(relAfter)
    ) {
      return false;
    }
    return digest.digest("hex") === expectedSha256.toLowerCase();
  } finally {
    await handle.close();
  }
}

export const readTeamFileCheckpoint = Effect.fn("TeamScratchpadStore.readTeamFileCheckpoint")(
  function* (scope: TeamScratchpadScope, input: { readonly id: string; readonly root: string }) {
    const entryId = input.id.trim();
    const canonicalInputRoot = canonicalizeOptionalTeamRoot(input.root.trim());
    if (
      entryId.length === 0 ||
      canonicalInputRoot === undefined ||
      canonicalInputRoot.length === 0 ||
      !isAbsolutePath(canonicalInputRoot)
    ) {
      return undefined;
    }

    yield* assertConfinedTeamFile(scope.dir, scope.scratchpadPath);
    const current = yield* readScratchpadFile(scope.scratchpadPath).pipe(
      Effect.mapError((cause) => toStoreFailure("read", scope.scratchpadPath, cause)),
    );
    if (!current.exists || current.raw.trim().length === 0) return undefined;
    const parsed = parseScratchpad(current.raw);
    const { index } = yield* readScratchpadIndex(scope);
    if (index.entries.length === 0) return undefined;

    const matchedIndexedEntries = matchIndexedScratchpadEntries(parsed.entries, index.entries);
    const matches: Array<{
      readonly source: ScratchpadNoteEntry;
      readonly indexed: IndexedScratchpadEntry;
    }> = [];
    for (let i = 0; i < parsed.entries.length; i += 1) {
      const indexed = matchedIndexedEntries[i];
      if (indexed !== undefined && indexed.id === entryId && indexed.metadata.id === entryId) {
        matches.push({ source: parsed.entries[i]!, indexed });
      }
    }
    if (matches.length !== 1) return undefined;
    const { source, indexed } = matches[0]!;
    const { metadata } = indexed;

    if (metadata.kind !== "checkpoint") return undefined;
    if (
      metadata.root === undefined ||
      !sameOptionalCanonicalRoot(metadata.root, canonicalInputRoot)
    ) {
      return undefined;
    }
    if (
      metadata.stale === true ||
      indexed.supersededById !== undefined ||
      index.entries.some((other) => other.metadata.supersedesId === entryId)
    ) {
      return undefined;
    }
    if (metadata.expiresAt !== undefined) {
      const expiresMs = parseUtcIsoTimestamp(metadata.expiresAt);
      if (expiresMs === null || expiresMs <= DateTime.toEpochMillis(yield* DateTime.now)) {
        return undefined;
      }
    }

    const files = metadata.files;
    if (files === undefined || files.length !== 1) return undefined;
    const filePath = files[0]!;
    if (
      filePath !== filePath.trim() ||
      filePath.includes("\0") ||
      !isSafeWorkspaceRelativePath(filePath)
    ) {
      return undefined;
    }

    const fileHashes = metadata.fileHashes;
    if (fileHashes === undefined) return undefined;
    const hashEntries = Object.entries(fileHashes);
    if (hashEntries.length !== 1) return undefined;
    const [hashKey, expectedHash] = hashEntries[0]!;
    if (hashKey !== filePath || !/^[0-9a-f]{64}$/i.test(expectedHash)) {
      return undefined;
    }

    const note = extractBodyFromRenderedEntry(source.text);
    if (note.length === 0) return undefined;

    const hashMatches = yield* Effect.promise(() =>
      verifyConfinedRegularFileSha256(canonicalInputRoot, filePath, expectedHash).catch(
        () => false,
      ),
    );
    if (!hashMatches) return undefined;

    return {
      path: filePath,
      note,
    } satisfies TeamFileCheckpoint;
  },
);

interface TeamScratchpadMutationInput {
  readonly action: "append" | "write" | "clear";
  readonly checklistItemId?: string | undefined;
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
  input.checklistItemId !== undefined ||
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
  readonly checklistItemId: string | undefined;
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
    if (candidate.metadata.checklistItemId !== input.checklistItemId) return false;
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
    input.checklistItemId === undefined &&
    input.entryScope === "team" &&
    input.canonicalRoot === undefined &&
    input.supersedesId === undefined
  ) {
    const indexed = matchIndexedScratchpadEntries(input.parsedCurrentEntries, input.index.entries);
    const legacyMatch = input.parsedCurrentEntries.find(
      (entry, index) =>
        indexed[index] === undefined &&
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
        textHash: sha256Hex(legacyMatch.text),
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
    message: "Scratchpad notes and checklist must fit within 10 MiB of UTF-8.",
  });

const scratchpadIndexTooLarge = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Scratchpad index must fit within 1 MiB of UTF-8.",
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
          if (nextIndexRaw === null) {
            return yield* scratchpadIndexTooLarge();
          }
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
          const supersededEntry =
            supersedesId === undefined
              ? undefined
              : sidecar.index.entries.find((entry) => entry.id === supersedesId);
          if (
            supersededEntry?.metadata.checklistItemId !== undefined &&
            supersededEntry.metadata.checklistItemId !== input.checklistItemId
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Use the original checklistItemId when superseding a linked note.",
            });
          }
          const requestedId = input.id?.trim() || undefined;
          // Legacy notebooks allow repeated IDs. Linked handoffs need an unambiguous lookup.
          const idTaken =
            requestedId !== undefined &&
            sidecar.index.entries.some(
              (entry) =>
                entry.id === requestedId &&
                (entry.metadata.checklistItemId !== undefined ||
                  input.checklistItemId !== undefined),
            );
          const expiresAt =
            input.expiresAt ??
            (input.ttlMinutes !== undefined
              ? DateTime.formatIso(DateTime.add(now, { minutes: Math.trunc(input.ttlMinutes) }))
              : undefined);
          const contentHash = sha256Hex(normalizeNoteForDedup(note, input.heading));
          const fileHashes = yield* computeEntryFileHashes(canonicalRoot, normalizedFiles);

          if (input.preserveVerbatim !== true) {
            const merged = tryMergeDuplicateScratchpadEntry({
              checklistItemId: input.checklistItemId,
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
              requestedId: idTaken ? undefined : requestedId,
              timestamp,
              nowMs,
            });
            if (merged !== null) {
              const nextIndexRaw = encodeScratchpadIndexJson(merged.nextIndex, {
                requiredEntry: merged.entry,
              });
              if (nextIndexRaw === null) {
                return yield* scratchpadIndexTooLarge();
              }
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

          if (idTaken) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "That note ID is in use. Omit id to generate a new one.",
            });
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

          const entryId =
            requestedId ??
            generateScratchpadEntryId(sidecar.index.entries, `${contentHash}:${timestamp}`);
          const version = supersededEntry !== undefined ? supersededEntry.metadata.version + 1 : 1;
          const appendedRendered = updated.entries[updated.entries.length - 1];
          const metadata: ScratchpadEntryMetadata = {
            id: entryId,
            ...(input.checklistItemId === undefined
              ? {}
              : { checklistItemId: input.checklistItemId }),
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
          const renderedText = appendedRendered?.text ?? note;
          const newIndexedEntry: IndexedScratchpadEntry = {
            id: entryId,
            timestamp,
            timestampMs: nowMs,
            ...(input.author?.trim() ? { author: input.author.trim() } : {}),
            ...(input.heading?.trim() ? { heading: input.heading.trim() } : {}),
            text: renderedText,
            textHash: sha256Hex(renderedText),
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
          const nextIndexRaw = encodeScratchpadIndexJson(
            {
              ...sidecar.index,
              entries: [...updatedEntries, newIndexedEntry],
            },
            { requiredEntry: newIndexedEntry },
          );
          if (nextIndexRaw === null) {
            return yield* scratchpadIndexTooLarge();
          }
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
        if (nextIndexRaw === null) {
          return yield* scratchpadIndexTooLarge();
        }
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
  readonly resolveTelemetry?: (persisted: ExecutionTelemetrySnapshot | undefined) => Effect.Effect<{
    readonly telemetry: ExecutionTelemetrySnapshot;
    readonly onPublished?: () => Effect.Effect<void>;
  }>;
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
      let createdCheckpointEntry: IndexedScratchpadEntry | undefined;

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
              const renderedText = rendered?.text ?? cleanedNote;
              const checkpointEntry: IndexedScratchpadEntry = {
                id: entryId,
                timestamp,
                timestampMs: nowMs,
                author: input.checkpoint.author ?? "system",
                heading: input.checkpoint.heading ?? "Checkpoint",
                text: renderedText,
                textHash: sha256Hex(renderedText),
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
              };
              createdCheckpointEntry = checkpointEntry;
              nextEntries.push(checkpointEntry);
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

      const resolvedTelemetry =
        input.resolveTelemetry !== undefined
          ? yield* input.resolveTelemetry(sidecar.index.telemetry)
          : undefined;
      const nextTelemetry =
        resolvedTelemetry?.telemetry ?? input.telemetry ?? sidecar.index.telemetry;

      const nextIndex: TeamScratchpadIndexFile = {
        version: 1,
        entries: nextEntries,
        ...(input.adaptiveDecision !== undefined
          ? { adaptiveDecision: input.adaptiveDecision }
          : sidecar.index.adaptiveDecision !== undefined
            ? { adaptiveDecision: sidecar.index.adaptiveDecision }
            : {}),
        ...(nextTransitions !== undefined && nextTransitions.length > 0
          ? { modeTransitions: nextTransitions }
          : {}),
        ...(nextTelemetry !== undefined ? { telemetry: nextTelemetry } : {}),
      };

      const nextIndexRaw = encodeScratchpadIndexJson(
        nextIndex,
        createdCheckpointEntry !== undefined
          ? { requiredEntry: createdCheckpointEntry }
          : undefined,
      );
      if (nextIndexRaw === null) {
        return yield* scratchpadIndexTooLarge();
      }
      if (nextIndexRaw !== sidecar.raw) {
        yield* publishTeamFile(scope.dir, sidecar.indexPath, nextIndexRaw);
      }
      if (resolvedTelemetry?.onPublished !== undefined) {
        yield* resolvedTelemetry.onPublished();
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
const RECEIPT_PATCH_FILENAME = /^receipt-patch-[0-9a-f]{64}\.patch$/;
const MAX_SAVED_RECEIPT_PATCH_BYTES = 2 * 1024 * 1024;
const receiptPatchFile = (receiptId: string, patchSha256: string) =>
  `receipt-patch-${sha256Hex(`${receiptId}\0${patchSha256}`)}.patch`;

const ReceiptSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const TeamCompletionReceiptMetadata = Schema.Struct({
  taskMatchValid: Schema.optionalKey(Schema.Boolean),
  taskOwnerRole: Schema.optionalKey(Schema.String),
  taskFixForReviewTaskId: Schema.optionalKey(Schema.NullOr(NodeId)),
  sequence: Schema.optionalKey(ReceiptSequence),
  terminalKey: Schema.optionalKey(Schema.String),
  patch: Schema.optionalKey(Schema.String),
  patchFile: Schema.optionalKey(Schema.String.check(Schema.isPattern(RECEIPT_PATCH_FILENAME))),
  patchSha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  exactFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  sealed: Schema.optionalKey(Schema.Boolean),
});
type TeamCompletionReceiptRecord = typeof TeamCompletionReceiptMetadata.Type & {
  readonly receipt: CompletionReceiptSummary;
};
export const hasSavedReceiptPatch = (record: typeof TeamCompletionReceiptMetadata.Type) =>
  typeof record.patch === "string" || typeof record.patchFile === "string";
const isFinalizedWorktreeReceipt = (record: typeof TeamCompletionReceiptMetadata.Type) =>
  typeof record.terminalKey === "string" &&
  record.terminalKey.trim().length > 0 &&
  hasSavedReceiptPatch(record);
const decodeReceiptMetadataOption = Schema.decodeUnknownOption(TeamCompletionReceiptMetadata);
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

const PersistedLatestImplementation = Schema.Struct({
  receiptId: TrimmedNonEmptyString,
  taskId: NodeId,
  completedAt: Schema.String,
  implementationKey: Schema.NonEmptyString,
  status: CompletionReceiptSummary.fields.status,
  hasEdits: Schema.Boolean,
  sequence: Schema.optionalKey(ReceiptSequence),
  childThreadId: Schema.optionalKey(ThreadId),
  verified: Schema.optionalKey(Schema.Boolean),
  hasSavedPatch: Schema.optionalKey(Schema.Boolean),
  patchFile: TeamCompletionReceiptMetadata.fields.patchFile,
  patchSha256: TeamCompletionReceiptMetadata.fields.patchSha256,
});
type PersistedLatestImplementation = typeof PersistedLatestImplementation.Type;

const decodeLatestImplementationByItem = Schema.decodeUnknownOption(
  Schema.Record(TrimmedNonEmptyString, PersistedLatestImplementation),
);

const RecordedReceipt = Schema.Struct({
  receiptId: TrimmedNonEmptyString,
  taskId: NodeId,
  terminalKey: TeamCompletionReceiptMetadata.fields.terminalKey,
  implementationKey: Schema.NonEmptyString,
  contentKey: Schema.optionalKey(Schema.NonEmptyString),
  sequence: ReceiptSequence,
});
type RecordedReceipt = typeof RecordedReceipt.Type;

const PersistedReceiptTaskBinding = Schema.Struct({
  checklistItemId: Schema.optionalKey(Schema.String),
  childThreadId: Schema.NullOr(ThreadId),
  ownerRole: Schema.optionalKey(Schema.String),
  fixForReviewTaskId: Schema.optionalKey(Schema.NullOr(NodeId)),
  requiresWorktreePatch: Schema.Boolean,
});
type PersistedReceiptTaskBinding = typeof PersistedReceiptTaskBinding.Type;

const decodeReceiptReplayIndex = Schema.decodeUnknownOption(
  Schema.Struct({
    nextSequence: Schema.optionalKey(ReceiptSequence),
    recordedReceipts: Schema.optionalKey(Schema.Array(RecordedReceipt)),
    taskBindingsByTaskId: Schema.optionalKey(Schema.Record(NodeId, PersistedReceiptTaskBinding)),
  }),
);

interface TeamCompletionReceiptFile {
  readonly nextSequence: number;
  readonly recordedReceipts: ReadonlyArray<RecordedReceipt>;
  readonly taskBindingsByTaskId: ReadonlyMap<NodeId, PersistedReceiptTaskBinding>;
  readonly records: ReadonlyArray<TeamCompletionReceiptRecord>;
  readonly editedImplementationItemIds: ReadonlyArray<string>;
  readonly latestImplementationByItem: ReadonlyMap<string, PersistedLatestImplementation>;
}

const emptyReceiptFile: TeamCompletionReceiptFile = {
  nextSequence: 1,
  recordedReceipts: [],
  taskBindingsByTaskId: new Map(),
  records: [],
  editedImplementationItemIds: [],
  latestImplementationByItem: new Map(),
};

function decodeReceiptFileJson(raw: string, strict = false): TeamCompletionReceiptFile {
  if (!strict && raw.trim().length === 0) return emptyReceiptFile;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (strict) throw error;
    return emptyReceiptFile;
  }
  const candidates = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray((parsed as { readonly receipts?: unknown }).receipts)
      ? (parsed as { readonly receipts: ReadonlyArray<unknown> }).receipts
      : undefined;
  if (candidates === undefined) {
    if (strict) throw new Error("Expected a delegated receipt array.");
    return emptyReceiptFile;
  }
  let editedImplementationItemIds: ReadonlyArray<string> = [];
  if (typeof parsed === "object" && parsed !== null && "editedImplementationItemIds" in parsed) {
    const ids = parsed.editedImplementationItemIds;
    if (
      Array.isArray(ids) &&
      ids.every((id): id is string => typeof id === "string" && id.length > 0 && id.trim() === id)
    ) {
      editedImplementationItemIds = ids;
    } else if (strict) {
      throw new Error("Invalid edited implementation item IDs.");
    }
  }
  const latestImplementationByItem = new Map<string, PersistedLatestImplementation>();
  if (typeof parsed === "object" && parsed !== null && "latestImplementationByItem" in parsed) {
    const decodedLatest = decodeLatestImplementationByItem(parsed.latestImplementationByItem);
    if (Option.isSome(decodedLatest)) {
      for (const [id, record] of Object.entries(decodedLatest.value)) {
        latestImplementationByItem.set(id, record);
      }
    } else if (strict) {
      throw new Error("Invalid latest implementation receipts by item.");
    }
  }
  const decoded: TeamCompletionReceiptRecord[] = [];
  for (const [index, item] of candidates.entries()) {
    const receipt = decodeReceiptOption(item);
    const metadata = decodeReceiptMetadataOption(item);
    if (
      Option.isSome(receipt) &&
      Option.isSome(metadata) &&
      (metadata.value.patchFile === undefined) === (metadata.value.patchSha256 === undefined) &&
      (metadata.value.patchFile === undefined ||
        (metadata.value.patchSha256 !== undefined &&
          metadata.value.patchFile ===
            receiptPatchFile(receipt.value.id, metadata.value.patchSha256))) &&
      (metadata.value.exactFiles === undefined || hasSavedReceiptPatch(metadata.value)) &&
      (metadata.value.sealed !== true || isFinalizedWorktreeReceipt(metadata.value))
    ) {
      decoded.push({ receipt: receipt.value, ...metadata.value });
    } else if (strict) {
      throw new Error(`Invalid delegated receipt record at index ${index}.`);
    }
  }
  const replayIndex = decodeReceiptReplayIndex(Array.isArray(parsed) ? {} : parsed);
  if (Option.isNone(replayIndex) && strict) throw new Error("Invalid receipt replay index.");
  const {
    recordedReceipts = [],
    nextSequence: storedNextSequence = 1,
    taskBindingsByTaskId = {},
  } = Option.getOrUndefined(replayIndex) ?? {};
  let nextSequence = Math.max(1, storedNextSequence);
  for (const entry of [...decoded, ...latestImplementationByItem.values(), ...recordedReceipts]) {
    nextSequence = Math.max(nextSequence, (entry.sequence ?? 0) + 1);
  }
  return {
    records: decoded,
    editedImplementationItemIds,
    latestImplementationByItem,
    recordedReceipts,
    nextSequence,
    taskBindingsByTaskId: new Map(
      Object.entries(taskBindingsByTaskId).map(([id, binding]) => [NodeId.make(id), binding]),
    ),
  };
}

function decodeReceiptRecordsJson(raw: string): ReadonlyArray<TeamCompletionReceiptRecord> {
  return decodeReceiptFileJson(raw).records;
}

const decodeStrictReceiptFile = (current: AuthoritativeScratchpadFile, filePath: string) =>
  current.exists
    ? Effect.try({
        try: () => decodeReceiptFileJson(current.raw, true),
        catch: (cause) => toStoreFailure("decode", filePath, cause),
      })
    : Effect.succeed(emptyReceiptFile);

function encodeReceiptsJson(
  records: ReadonlyArray<TeamCompletionReceiptRecord>,
  editedImplementationItemIds: ReadonlyArray<string>,
  latestImplementationByItem: ReadonlyMap<string, PersistedLatestImplementation>,
  nextSequence: number,
  recordedReceipts: ReadonlyArray<RecordedReceipt>,
  taskBindingsByTaskId: ReadonlyMap<NodeId, PersistedReceiptTaskBinding>,
): string {
  const receipts = records.map(({ receipt, ...metadata }) => ({ ...receipt, ...metadata }));
  if (
    receipts.length === 0 &&
    editedImplementationItemIds.length === 0 &&
    latestImplementationByItem.size === 0 &&
    recordedReceipts.length === 0 &&
    taskBindingsByTaskId.size === 0 &&
    nextSequence === 1
  )
    return "";
  return `${JSON.stringify(
    {
      version: 1,
      receipts,
      nextSequence,
      recordedReceipts,
      ...(taskBindingsByTaskId.size === 0
        ? {}
        : { taskBindingsByTaskId: Object.fromEntries(taskBindingsByTaskId) }),
      ...(editedImplementationItemIds.length === 0 ? {} : { editedImplementationItemIds }),
      ...(latestImplementationByItem.size === 0
        ? {}
        : {
            latestImplementationByItem: Object.fromEntries(latestImplementationByItem),
          }),
    },
    null,
    2,
  )}\n`;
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
  mode: "enforce" | "block",
): string {
  const conflictSummary = blockingConflicts
    .map(
      (conflict) =>
        `${conflict.reservation.ownerLabel ?? conflict.reservation.ownerThreadId} (${conflict.reservation.id}: ${conflict.overlappingPaths.join(", ")})`,
    )
    .join("; ");
  const payload = JSON.stringify({
    error: "reservation_conflict",
    mode,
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
  return `File reservation conflict (mode='${mode}'): overlapping active reservation held by ${conflictSummary}. Release or narrow the conflicting reservation before reserving these files. ${payload}`;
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
      // Two overlapping block reservations would each deny the other owner's writes.
      const blockingConflicts = requestedEnforce
        ? candidateOverlaps
        : candidateOverlaps.filter(
            (overlap) =>
              decodedFile.enforcedIds.has(overlap.reservation.id) ||
              (wireMode === "block" && overlap.reservation.mode === "block"),
          );

      if (blockingConflicts.length > 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: formatReservationConflictMessage(
            blockingConflicts,
            requestedEnforce || wireMode !== "block" ? "enforce" : "block",
          ),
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

const readTeamCompletionReceiptSource = Effect.fn(
  "TeamScratchpadStore.readTeamCompletionReceiptSource",
)(function* (scope: TeamScratchpadScope) {
  yield* assertConfinedTeamFile(scope.dir, scope.receiptsPath);
  return yield* readScratchpadFile(scope.receiptsPath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", scope.receiptsPath, cause)),
  );
});

const readTeamCompletionReceiptFile = Effect.fn(
  "TeamScratchpadStore.readTeamCompletionReceiptFile",
)(function* (scope: TeamScratchpadScope, options: { readonly strict: boolean }) {
  const current = yield* readTeamCompletionReceiptSource(scope);
  return options.strict
    ? yield* decodeStrictReceiptFile(current, scope.receiptsPath)
    : decodeReceiptFileJson(current.raw);
});

export const listTeamCompletionReceiptRecords = Effect.fn(
  "TeamScratchpadStore.listTeamCompletionReceiptRecords",
)(function* (scope: TeamScratchpadScope, options?: { readonly strict?: boolean }) {
  if (options?.strict === true)
    return (yield* readTeamCompletionReceiptFile(scope, { strict: true })).records;
  return decodeReceiptRecordsJson((yield* readTeamCompletionReceiptSource(scope)).raw);
});

const confinedReceiptPatchPath = Effect.fn("TeamScratchpadStore.confinedReceiptPatchPath")(
  function* (scope: TeamScratchpadScope, file: string) {
    const path = yield* Path.Path;
    const dir = path.resolve(scope.dir);
    const filePath = path.resolve(dir, file);
    if (!RECEIPT_PATCH_FILENAME.test(file) || path.relative(dir, filePath) !== file) {
      return yield* toStoreFailure("decode", scope.receiptsPath);
    }
    yield* assertConfinedTeamFile(dir, filePath);
    return filePath;
  },
);

const readVerifiedReceiptPatch = Effect.fn("TeamScratchpadStore.readVerifiedReceiptPatch")(
  function* (
    scope: TeamScratchpadScope,
    record: Pick<TeamCompletionReceiptRecord, "patchFile" | "patchSha256" | "patch"> & {
      readonly receipt: Pick<CompletionReceiptSummary, "id">;
    },
  ) {
    const { patchFile, patchSha256 } = record;
    if (patchFile === undefined) return record.patch;
    if (
      patchSha256 === undefined ||
      !RECEIPT_PATCH_FILENAME.test(patchFile) ||
      patchFile !== receiptPatchFile(record.receipt.id, patchSha256)
    ) {
      return yield* toStoreFailure("decode", scope.receiptsPath);
    }
    const path = yield* Path.Path;
    const dir = path.resolve(scope.dir);
    const requestedPath = path.join(dir, patchFile);
    const patch = yield* Effect.tryPromise({
      try: () =>
        readConfinedRegularFileUtf8(dir, patchFile, MAX_SAVED_RECEIPT_PATCH_BYTES, patchSha256),
      catch: (cause) => toStoreFailure("decode", requestedPath, cause),
    });
    if (patch === undefined) return yield* toStoreFailure("decode", requestedPath);
    return patch;
  },
);

export const verifyTeamCompletionReceiptPatch = (
  scope: TeamScratchpadScope,
  record: TeamCompletionReceiptRecord,
) => readVerifiedReceiptPatch(scope, record).pipe(Effect.asVoid);

export const readTeamCompletionReceiptPatch = Effect.fn(
  "TeamScratchpadStore.readTeamCompletionReceiptPatch",
)(function* (callerId: ThreadId, receiptId: string) {
  const teamThreadId = yield* resolveTeamThreadId(callerId, { strict: true });
  if (teamThreadId === null) return undefined;
  const scope = yield* teamScratchpadScope(teamThreadId);
  const records = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
  const record = records.find(({ receipt }) => receipt.id === receiptId);
  if (record === undefined) return undefined;
  const patch = yield* readVerifiedReceiptPatch(scope, record);
  return patch === undefined
    ? undefined
    : {
        receipt: record.receipt,
        patch,
        exactFiles: record.exactFiles,
        verifiedPatchSha256: record.patchFile === undefined ? undefined : record.patchSha256,
      };
});

export const listTeamCompletionReceipts = (scope: TeamScratchpadScope) =>
  listTeamCompletionReceiptRecords(scope).pipe(
    Effect.map((records) => records.slice(0, MAX_TEAM_RECEIPTS).map(({ receipt }) => receipt)),
  );

export const recordTeamCompletionReceipt = Effect.fn(
  "TeamScratchpadStore.recordTeamCompletionReceipt",
)(function* (
  scope: TeamScratchpadScope,
  receipt: CompletionReceiptSummary,
  metadata?: Pick<typeof TeamCompletionReceiptMetadata.Type, "terminalKey" | "patch" | "sealed">,
) {
  const canonicalRoot = canonicalizeTeamRootPath(receipt.root);
  const exactFiles = metadata?.patch === undefined ? undefined : receipt.files;
  const normalizedReceipt: CompletionReceiptSummary = {
    ...receipt,
    ...(canonicalRoot.length > 0 ? { root: TrimmedNonEmptyString.make(canonicalRoot) } : {}),
    ...(exactFiles === undefined
      ? {}
      : { files: exactFiles.map((file) => file.trim()).filter((file) => file.length > 0) }),
  };
  return yield* withTeamFileMutation(scope.dir, scope.receiptsPath, (current) =>
    Effect.flatMap(
      decodeStrictReceiptFile(current, scope.receiptsPath),
      ({
        records: existing,
        editedImplementationItemIds: existingEdited,
        latestImplementationByItem: existingLatest,
        nextSequence,
        recordedReceipts,
        taskBindingsByTaskId,
      }) =>
        Effect.gen(function* () {
          const tasks = yield* readTeamDelegatedTaskBudgetHistory(scope);
          const tasksById = new Map(tasks.map((task) => [task.taskId, task] as const));
          const nextTaskBindings = new Map(taskBindingsByTaskId);
          for (const taskId of [
            normalizedReceipt.taskId,
            ...existing.map(({ receipt }) => receipt.taskId),
            ...Array.from(existingLatest.values(), ({ taskId }) => taskId),
            ...taskBindingsByTaskId.keys(),
          ]) {
            const liveTask = tasksById.get(taskId);
            if (liveTask !== undefined) {
              nextTaskBindings.set(taskId, toPersistedReceiptTaskBinding(liveTask));
            }
          }
          const getTask = (taskId: NodeId) =>
            resolveEffectiveReceiptTask(taskId, tasksById, nextTaskBindings);
          const task = getTask(normalizedReceipt.taskId);
          const { patch, ...receiptMetadata } = metadata ?? {};
          const patchSha256 = patch === undefined ? undefined : sha256Hex(patch);
          const patchMetadata =
            patchSha256 === undefined
              ? {}
              : {
                  patchSha256,
                  patchFile: receiptPatchFile(normalizedReceipt.id, patchSha256),
                };
          const normalizedRecord: TeamCompletionReceiptRecord = {
            receipt: normalizedReceipt,
            ...receiptMetadata,
            ...patchMetadata,
            ...(exactFiles === undefined ? {} : { exactFiles }),
            taskMatchValid: matchesReceiptTask(
              task,
              normalizedReceipt.checklistItemId,
              normalizedReceipt.childThreadId,
              hasSavedReceiptPatch(patchMetadata),
            ),
            ...(task?.ownerRole === undefined ? {} : { taskOwnerRole: task.ownerRole }),
            ...(task?.fixForReviewTaskId === undefined
              ? {}
              : { taskFixForReviewTaskId: task.fixForReviewTaskId }),
            sequence: nextSequence,
          };
          const replayIdentity = (record: TeamCompletionReceiptRecord): RecordedReceipt => ({
            receiptId: TrimmedNonEmptyString.make(record.receipt.id),
            taskId: record.receipt.taskId,
            ...(record.terminalKey === undefined ? {} : { terminalKey: record.terminalKey }),
            implementationKey: computeImplementationReceiptKey(
              record,
              getTask(record.receipt.taskId),
            ),
            contentKey: computeReceiptContentKey(record),
            sequence: record.sequence ?? 0,
          });
          const incomingIdentity = replayIdentity(normalizedRecord);
          const { ownerRole, fixForReviewTaskId } = resolveReceiptTask(normalizedRecord, task);
          const legacyContentKey = hashReceiptFields(normalizedRecord, [
            ownerRole ?? normalizedReceipt.ownerRole ?? null,
            fixForReviewTaskId ?? null,
          ]);
          const matchesReplay = (entry: RecordedReceipt) =>
            entry.taskId === incomingIdentity.taskId &&
            ((metadata?.terminalKey !== undefined && entry.terminalKey === metadata.terminalKey) ||
              (entry.receiptId === incomingIdentity.receiptId &&
                (metadata?.terminalKey === undefined ||
                  entry.terminalKey === metadata.terminalKey) &&
                (entry.contentKey === incomingIdentity.contentKey ||
                  (entry.contentKey ?? entry.implementationKey) === legacyContentKey)));
          const alreadyRecorded = recordedReceipts.findLast(matchesReplay);
          const retainedRecorded =
            alreadyRecorded === undefined
              ? undefined
              : existing.find(
                  (record) =>
                    record.receipt.taskId === alreadyRecorded.taskId &&
                    record.receipt.id === alreadyRecorded.receiptId &&
                    record.terminalKey === alreadyRecorded.terminalKey &&
                    (record.sequence ?? 0) === alreadyRecorded.sequence,
                );
          if (alreadyRecorded !== undefined && retainedRecorded === undefined) {
            if (patch !== undefined) return yield* toStoreFailure("decode", scope.receiptsPath);
            const nextContent = encodeReceiptsJson(
              existing,
              existingEdited,
              existingLatest,
              nextSequence,
              recordedReceipts,
              nextTaskBindings,
            );
            return {
              ...(nextContent === current.raw ? {} : { nextContent }),
              result: normalizedReceipt,
            };
          }
          const alreadyFinalized =
            retainedRecorded ??
            existing.find(
              (candidate) =>
                candidate.receipt.taskId === normalizedReceipt.taskId &&
                (candidate.sealed === true ||
                  (metadata?.terminalKey !== undefined &&
                    candidate.terminalKey === metadata.terminalKey) ||
                  (patch === undefined && isFinalizedWorktreeReceipt(candidate)) ||
                  (candidate.receipt.id === normalizedReceipt.id &&
                    (metadata?.terminalKey === undefined ||
                      candidate.terminalKey === metadata.terminalKey) &&
                    replayIdentity(candidate).contentKey === incomingIdentity.contentKey)),
            );
          const recordedSequences = new Set(recordedReceipts.map((entry) => entry.sequence));
          const recordedLegacyKeys = new Set(
            recordedReceipts
              .filter((entry) => entry.sequence === 0)
              .map((entry) => entry.implementationKey),
          );
          const nextRecorded = [
            ...recordedReceipts,
            ...existing.flatMap((record) => {
              if (record.sequence !== undefined && recordedSequences.has(record.sequence))
                return [];
              const identity = replayIdentity(record);
              return identity.sequence === 0 && recordedLegacyKeys.has(identity.implementationKey)
                ? []
                : [identity];
            }),
          ];
          const nextEdited = new Set(existingEdited);
          const candidates =
            alreadyFinalized === undefined ? [normalizedRecord, ...existing] : existing;
          for (const record of candidates) {
            const { checklistItemId, taskId, ownerRole, files } = record.receipt;
            if (
              !checklistItemId ||
              checklistItemId.trim() !== checklistItemId ||
              files.length === 0
            )
              continue;
            if (isImplementationReceipt(ownerRole, resolveReceiptTask(record, getTask(taskId)))) {
              nextEdited.add(checklistItemId);
            }
          }
          const nextLatest = new Map(existingLatest);
          const receiptIdCounts = new Map<string, number>();
          for (const { receipt } of existing) {
            receiptIdCounts.set(receipt.id, (receiptIdCounts.get(receipt.id) ?? 0) + 1);
          }
          const rememberImplementation = Effect.fn("TeamScratchpadStore.rememberImplementation")(
            function* (record: TeamCompletionReceiptRecord) {
              const { receipt } = record;
              const id = receipt.checklistItemId;
              const task = getTask(receipt.taskId);
              if (
                !id ||
                id.trim() !== id ||
                !isImplementationReceipt(receipt.ownerRole, resolveReceiptTask(record, task))
              ) {
                return;
              }
              const previous = nextLatest.get(id);
              const hasEdits =
                previous?.hasEdits === true || nextEdited.has(id) || receipt.files.length > 0;
              if (
                previous === undefined ||
                isLaterReceipt(receipt, previous, record.sequence, previous.sequence) ||
                (previous.verified === undefined &&
                  receipt.id === previous.receiptId &&
                  receipt.taskId === previous.taskId &&
                  receiptTimestamp(receipt) === receiptTimestamp(previous) &&
                  record.sequence === previous.sequence)
              ) {
                const unique =
                  record === normalizedRecord
                    ? !existing.some(
                        ({ receipt: saved }) =>
                          saved.id === receipt.id && saved.taskId !== receipt.taskId,
                      )
                    : receiptIdCounts.get(receipt.id) === 1;
                const status = deriveVerifiedReceiptStatus(receipt);
                const hasSavedPatch = hasSavedReceiptPatch(record);
                const verified =
                  unique &&
                  record.taskMatchValid !== false &&
                  matchesReceiptTask(task, id, receipt.childThreadId, hasSavedPatch) &&
                  status === "passed" &&
                  (record.patchFile === undefined ||
                    Result.isSuccess(
                      yield* Effect.result(readVerifiedReceiptPatch(scope, record)),
                    ));
                nextLatest.set(id, {
                  receiptId: TrimmedNonEmptyString.make(receipt.id),
                  taskId: receipt.taskId,
                  completedAt: receipt.completedAt,
                  implementationKey: computeImplementationReceiptKey(record, task),
                  status,
                  hasEdits,
                  ...(receipt.childThreadId === null
                    ? {}
                    : { childThreadId: receipt.childThreadId }),
                  verified,
                  hasSavedPatch,
                  ...(record.sequence === undefined ? {} : { sequence: record.sequence }),
                  ...(record.patchFile === undefined ? {} : { patchFile: record.patchFile }),
                  ...(record.patchSha256 === undefined ? {} : { patchSha256: record.patchSha256 }),
                });
              } else if (hasEdits && !previous.hasEdits) {
                nextLatest.set(id, { ...previous, hasEdits });
              }
            },
          );
          for (const record of existing) yield* rememberImplementation(record);
          if (alreadyFinalized !== undefined) {
            if (metadata?.patch !== undefined && !hasSavedReceiptPatch(alreadyFinalized)) {
              return yield* toStoreFailure("decode", scope.receiptsPath);
            }
            if (alreadyFinalized.patchFile !== undefined) {
              yield* readVerifiedReceiptPatch(scope, alreadyFinalized);
            }
            const nextContent = encodeReceiptsJson(
              existing,
              [...nextEdited],
              nextLatest,
              nextSequence,
              nextRecorded,
              nextTaskBindings,
            );
            return {
              ...(nextContent === current.raw ? {} : { nextContent }),
              result: alreadyFinalized.receipt,
            };
          }

          if (!Number.isSafeInteger(nextSequence + 1)) {
            return yield* toStoreFailure("publish", scope.receiptsPath);
          }
          if (patch !== undefined && patchMetadata.patchFile !== undefined) {
            if (Buffer.byteLength(patch, "utf8") > MAX_SAVED_RECEIPT_PATCH_BYTES) {
              return yield* toStoreFailure("publish", scope.receiptsPath);
            }
            const filePath = yield* confinedReceiptPatchPath(scope, patchMetadata.patchFile);
            const fs = yield* FileSystem.FileSystem;
            const exists = yield* fs
              .exists(filePath)
              .pipe(Effect.mapError((cause) => toStoreFailure("read", filePath, cause)));
            if (!exists) {
              yield* publishTeamFile(scope.dir, filePath, patch, { keepEmpty: true });
            }
            yield* readVerifiedReceiptPatch(scope, {
              receipt: normalizedReceipt,
              ...patchMetadata,
            });
          }
          yield* rememberImplementation(normalizedRecord);
          nextRecorded.push(incomingIdentity);
          const next = [
            normalizedRecord,
            ...existing.filter(
              ({ receipt: candidate }) =>
                candidate.taskId !== normalizedReceipt.taskId &&
                candidate.id !== normalizedReceipt.id,
            ),
          ].filter(
            (candidate, index) =>
              index < MAX_TEAM_RECEIPTS || isFinalizedWorktreeReceipt(candidate),
          );
          return {
            nextContent: encodeReceiptsJson(
              next,
              [...nextEdited],
              nextLatest,
              nextSequence + 1,
              nextRecorded,
              nextTaskBindings,
            ),
            result: normalizedReceipt,
          };
        }),
    ),
  );
});

export const sealTeamWorktreeReceipt = Effect.fn("TeamScratchpadStore.sealTeamWorktreeReceipt")(
  function* (scope: TeamScratchpadScope, taskId: NodeId, terminalKey: string) {
    return yield* withTeamFileMutation(scope.dir, scope.receiptsPath, (current) =>
      Effect.flatMap(
        decodeStrictReceiptFile(current, scope.receiptsPath),
        ({
          records,
          editedImplementationItemIds,
          latestImplementationByItem,
          nextSequence,
          recordedReceipts,
          taskBindingsByTaskId,
        }) =>
          Effect.gen(function* () {
            const record = records.find(
              (candidate) =>
                candidate.receipt.taskId === taskId && isFinalizedWorktreeReceipt(candidate),
            );
            if (record === undefined || record.terminalKey !== terminalKey)
              return { result: false };
            if (record.patchFile !== undefined) {
              const verified = yield* readVerifiedReceiptPatch(scope, record).pipe(Effect.result);
              if (Result.isFailure(verified)) return { result: false };
            }
            if (record.sealed === true) return { result: true };
            return {
              nextContent: encodeReceiptsJson(
                records.map((candidate) =>
                  candidate === record ? { ...record, sealed: true } : candidate,
                ),
                editedImplementationItemIds,
                latestImplementationByItem,
                nextSequence,
                recordedReceipts,
                taskBindingsByTaskId,
              ),
              result: true,
            };
          }),
      ),
    );
  },
);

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
  readonly receiptGitBaseline?:
    | DelegatedTaskGitBaseline
    | { readonly state: "pending" }
    | { readonly state: "aborted_before_release" }
    | { readonly state: "read_only" }
    | undefined;
  readonly receiptWorktree?: DelegatedTaskExistingWorktree | undefined;
  readonly receiptSealed?: boolean | undefined;
  readonly receiptFinalizedKey?: string | undefined;
  readonly root?: string | undefined;
  readonly checkpointSharedRoot?: string | undefined;
  readonly handoffTaskIds?: ReadonlyArray<NodeId> | undefined;
  readonly recordToScratchpad?:
    | {
        readonly heading: string;
        readonly author?: string | undefined;
      }
    | undefined;
  readonly checklistSettledKey?: string | undefined;
  readonly scratchpadRecordedKey?: string | undefined;
  readonly scratchpadEntryId?: string | undefined;
}

export function requiresWorktreeReceiptPatch(
  context:
    | Pick<TeamDelegatedTaskContext, "receiptGitBaseline" | "receiptWorktree" | "receiptSealed">
    | undefined,
): boolean {
  if (context === undefined) return false;
  const baselineState = context.receiptGitBaseline?.state;
  if (baselineState === "read_only" || baselineState === "aborted_before_release") {
    return context.receiptSealed === true;
  }
  return (
    context.receiptGitBaseline !== undefined ||
    context.receiptWorktree !== undefined ||
    context.receiptSealed === true
  );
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
  receiptGitBaseline: Schema.optionalKey(
    Schema.Union([
      DelegatedTaskGitBaseline,
      Schema.Struct({ state: Schema.Literal("pending") }),
      Schema.Struct({ state: Schema.Literal("aborted_before_release") }),
      Schema.Struct({ state: Schema.Literal("read_only") }),
    ]),
  ),
  receiptWorktree: Schema.optionalKey(DelegatedTaskExistingWorktree),
  receiptSealed: Schema.optionalKey(Schema.Boolean),
  receiptFinalizedKey: Schema.optionalKey(Schema.String),
  root: Schema.optionalKey(Schema.String),
  checkpointSharedRoot: Schema.optionalKey(Schema.String),
  handoffTaskIds: Schema.optionalKey(Schema.Array(Schema.String)),
  recordToScratchpad: Schema.optionalKey(
    Schema.Struct({ heading: Schema.String, author: Schema.optionalKey(Schema.String) }),
  ),
  checklistSettledKey: Schema.optionalKey(Schema.String),
  scratchpadRecordedKey: Schema.optionalKey(Schema.String),
  scratchpadEntryId: Schema.optionalKey(Schema.String),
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

const decodeStrictDelegatedTaskHistory = (current: AuthoritativeScratchpadFile, filePath: string) =>
  current.exists
    ? Effect.try({
        try: () => decodeDelegatedTasksJson(current.raw, true),
        catch: (cause) => toStoreFailure("decode", filePath, cause),
      })
    : Effect.succeed([]);

function encodeDelegatedTasksJson(tasks: ReadonlyArray<TeamDelegatedTaskContext>): string {
  return tasks.length === 0 ? "" : `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
}

function isUnsettledDelegatedTaskContext(
  entry: TeamDelegatedTaskContext,
  sealedReceipts?: ReadonlySet<NodeId>,
): boolean {
  if (entry.registrationState === "intent") return true;
  if (sealedReceipts !== undefined) {
    if (entry.receiptGitBaseline?.state === "read_only") {
      if (entry.receiptFinalizedKey === undefined) return true;
    } else if (requiresWorktreeReceiptPatch(entry) && !sealedReceipts.has(entry.taskId)) {
      return true;
    }
  }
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
  sealedReceipts: ReadonlySet<NodeId>,
): ReadonlyArray<TeamDelegatedTaskContext> {
  const byTaskId = new Map(entries.map((entry) => [entry.taskId, entry]));
  const retained = new Set<NodeId>();
  for (const entry of entries) {
    if (entry.receiptSealed !== true && !isUnsettledDelegatedTaskContext(entry, sealedReceipts))
      continue;
    let ancestor: TeamDelegatedTaskContext | undefined = entry;
    while (ancestor !== undefined && !retained.has(ancestor.taskId)) {
      retained.add(ancestor.taskId);
      ancestor =
        ancestor.resumedFromTaskId === undefined
          ? undefined
          : byTaskId.get(ancestor.resumedFromTaskId);
    }
  }
  let settledCount = 0;
  return entries.filter((candidate) => {
    if (retained.has(candidate.taskId)) return true;
    settledCount += 1;
    return settledCount <= MAX_TEAM_DELEGATED_TASKS;
  });
}

const updateTeamDelegatedTaskContext = Effect.fn(
  "TeamScratchpadStore.updateTeamDelegatedTaskContext",
)(function* (
  scope: TeamScratchpadScope,
  taskId: NodeId,
  resolveEntry: (
    previous: TeamDelegatedTaskContext | undefined,
  ) => TeamDelegatedTaskContext | undefined,
) {
  const path = yield* Path.Path;
  const filePath = path.join(scope.dir, TEAM_DELEGATED_TASKS_FILE_NAME);
  return yield* withTeamFileMutation(scope.dir, filePath, (current) =>
    decodeStrictDelegatedTaskHistory(current, filePath).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (existing) {
          const previous = existing.find((candidate) => candidate.taskId === taskId);
          const recorded = resolveEntry(previous);
          if (recorded === undefined) return { result: undefined };
          const entries = [
            recorded,
            ...existing.filter(
              (candidate) =>
                candidate.taskId !== taskId &&
                (recorded.commandId === undefined || candidate.commandId !== recorded.commandId),
            ),
          ];
          let next: ReadonlyArray<TeamDelegatedTaskContext> = entries;
          if (entries.length > MAX_TEAM_DELEGATED_TASKS) {
            const published = yield* Effect.result(
              withTeamFileMutation(scope.dir, scope.receiptsPath, (receiptCurrent) =>
                decodeStrictReceiptFile(receiptCurrent, scope.receiptsPath).pipe(
                  Effect.map((receiptFile) => {
                    const sealedWorktreeTaskIds = new Set(
                      receiptFile.records
                        .filter(
                          (record) => record.sealed === true && isFinalizedWorktreeReceipt(record),
                        )
                        .map(({ receipt }) => receipt.taskId),
                    );
                    const pruned = pruneDelegatedTaskContexts(entries, sealedWorktreeTaskIds);
                    const keptIds = new Set(pruned.map((task) => task.taskId));
                    const discarded = entries.filter((task) => !keptIds.has(task.taskId));
                    if (discarded.length === 0) return { result: pruned };

                    const discardedById = new Map(
                      discarded.map((task) => [task.taskId, toPersistedReceiptTaskBinding(task)]),
                    );
                    const nextTaskBindings = new Map(receiptFile.taskBindingsByTaskId);
                    for (const [taskId, binding] of discardedById) {
                      nextTaskBindings.set(taskId, binding);
                    }
                    const nextRecords = receiptFile.records.map((record) => {
                      const { receipt } = record;
                      const binding = discardedById.get(receipt.taskId);
                      if (binding === undefined) return record;
                      const {
                        taskOwnerRole: _owner,
                        taskFixForReviewTaskId: _fixFor,
                        ...rest
                      } = record;
                      return {
                        ...rest,
                        taskMatchValid:
                          record.taskMatchValid !== false &&
                          matchesReceiptTask(
                            binding,
                            receipt.checklistItemId,
                            receipt.childThreadId,
                            hasSavedReceiptPatch(record),
                          ),
                        ...(binding.ownerRole === undefined
                          ? {}
                          : { taskOwnerRole: binding.ownerRole }),
                        ...(binding.fixForReviewTaskId === undefined
                          ? {}
                          : { taskFixForReviewTaskId: binding.fixForReviewTaskId }),
                      };
                    });
                    const nextLatest = new Map(receiptFile.latestImplementationByItem);
                    for (const [itemId, saved] of nextLatest) {
                      const binding = discardedById.get(saved.taskId);
                      if (
                        binding !== undefined &&
                        !matchesReceiptTask(
                          binding,
                          itemId,
                          saved.childThreadId,
                          saved.hasSavedPatch === true,
                        )
                      ) {
                        nextLatest.set(itemId, { ...saved, verified: false });
                      }
                    }
                    const nextContent = encodeReceiptsJson(
                      nextRecords,
                      receiptFile.editedImplementationItemIds,
                      nextLatest,
                      receiptFile.nextSequence,
                      receiptFile.recordedReceipts,
                      nextTaskBindings,
                    );
                    return { nextContent, result: pruned };
                  }),
                ),
              ),
            );
            if (Result.isSuccess(published)) next = published.success;
          }
          return {
            nextContent: encodeDelegatedTasksJson(next),
            result: recorded,
          };
        }),
      ),
    ),
  );
});

export const recordTeamDelegatedTaskContext = Effect.fn(
  "TeamScratchpadStore.recordTeamDelegatedTaskContext",
)(function* (scope: TeamScratchpadScope, rawEntry: TeamDelegatedTaskContext) {
  const entry: TeamDelegatedTaskContext = {
    ...rawEntry,
    ...(rawEntry.root !== undefined ? { root: canonicalizeOptionalTeamRoot(rawEntry.root) } : {}),
    ...(rawEntry.checkpointSharedRoot !== undefined
      ? { checkpointSharedRoot: canonicalizeOptionalTeamRoot(rawEntry.checkpointSharedRoot) }
      : {}),
  };
  const recorded = yield* updateTeamDelegatedTaskContext(scope, rawEntry.taskId, (previous) => ({
    ...entry,
    receiptSealed:
      previous?.receiptSealed === true || entry.receiptSealed === true ? true : undefined,
    receiptFinalizedKey: entry.receiptFinalizedKey ?? previous?.receiptFinalizedKey,
  }));
  return recorded ?? entry;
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
    decodeStrictDelegatedTaskHistory(current, filePath).pipe(
      Effect.map((existing) => {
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
    ),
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
  return yield* decodeStrictDelegatedTaskHistory(current, filePath);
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
      readonly receiptFinalized?: boolean | "not_applicable" | undefined;
    },
  ) {
    const { taskId, terminalRunId, terminalStatus, verbatimSummary, receiptFinalized } = input;
    yield* delegatedTaskLocks.withLock(
      `${scope.dir}:settle:${taskId}`,
      Effect.gen(function* () {
        const initialContext = yield* withTeamDelegatedTaskRegistration(
          scope,
          readTeamDelegatedTaskContext(scope, taskId),
        );
        if (initialContext === undefined) return;
        let context = initialContext;
        // A settlement write can prune history, so it must not race receipt sealing at admission.
        const recordSettlement = (
          patch: Pick<
            TeamDelegatedTaskContext,
            "checklistSettledKey" | "scratchpadRecordedKey" | "scratchpadEntryId"
          >,
        ) =>
          withTeamDelegatedTaskRegistration(
            scope,
            updateTeamDelegatedTaskContext(scope, taskId, (previous) =>
              previous === undefined ? undefined : { ...previous, ...patch },
            ),
          );
        const { checklistItemId, recordToScratchpad, ownerRole, claimToken } = context;
        if (checklistItemId === undefined && recordToScratchpad === undefined) return;
        const settlementKey = `${taskId}:${terminalRunId ?? "none"}:${terminalStatus}`;
        const pendingReceiptKey = `${settlementKey}:pending_receipt`;
        const completed = terminalStatus === "completed";
        if (checklistItemId !== undefined && context.checklistSettledKey !== settlementKey) {
          const binding =
            completed && isIndependentReviewerRole(ownerRole)
              ? yield* captureCandidateReviewBinding(
                  scope,
                  checklistItemId,
                  taskId,
                  settlementKey,
                  verbatimSummary,
                )
              : undefined;
          const checklistBefore = yield* readTeamChecklist(scope, {
            strict: true,
            candidateItemId: checklistItemId,
          });
          const currentItem = checklistBefore.items.find((item) => item.id === checklistItemId);
          const blockedByDistillation =
            completed && currentItem !== undefined && isLessonDistillationPending(currentItem);
          const receipts = yield* Effect.result(
            listTeamCompletionReceiptRecords(scope, { strict: true }),
          );
          const requiresSavedPatch = requiresWorktreeReceiptPatch(context);
          const persistedRecord = Result.isSuccess(receipts)
            ? receipts.success.find(
                (record) =>
                  record.receipt.taskId === taskId &&
                  (!requiresSavedPatch || hasSavedReceiptPatch(record)) &&
                  (record.sealed === true ||
                    record.terminalKey === undefined ||
                    record.terminalKey === settlementKey),
              )
            : undefined;
          const patchVerified =
            persistedRecord?.patchFile === undefined ||
            Result.isSuccess(
              yield* Effect.result(readVerifiedReceiptPatch(scope, persistedRecord)),
            );
          const persistedReceipt = patchVerified ? persistedRecord?.receipt : undefined;
          const requiresPersistedReceipt =
            requiresSavedPatch ||
            context.root !== undefined ||
            context.receiptFinalizedKey !== undefined;
          const receiptReady =
            Result.isSuccess(receipts) &&
            patchVerified &&
            receiptFinalized !== false &&
            (persistedReceipt !== undefined ||
              (receiptFinalized !== true &&
                !requiresPersistedReceipt &&
                (context.childThreadId === null || receiptFinalized === "not_applicable")));
          let nextChecklistSettledKey: string | undefined = settlementKey;
          if (checklistBefore.candidateReceiptRequired && isIndependentReviewerRole(ownerRole)) {
            if (
              completed &&
              (binding?.verdict === "pending" ||
                binding === undefined ||
                (!receiptReady &&
                  binding?.verdict === "pass" &&
                  binding.approvalRevoked !== true &&
                  binding.formatVersion === CANDIDATE_REVIEW_FORMAT_VERSION))
            ) {
              nextChecklistSettledKey = undefined;
            } else {
              yield* mutateTeamChecklist(
                scope,
                { action: "update_item", id: checklistItemId },
                undefined,
                {
                  context,
                  settlementKey,
                  completedSettlementKey: `${taskId}:${terminalRunId ?? "none"}:completed`,
                  terminalStatus,
                  receiptAllowsPass:
                    currentItem !== undefined &&
                    binding?.verdict === "pass" &&
                    binding.approvalRevoked !== true &&
                    receiptReady &&
                    (persistedReceipt === undefined ||
                      deriveVerifiedReceiptStatus(persistedReceipt) === "passed"),
                },
              );
            }
          } else if (currentItem !== undefined && currentItem.circuitBreakerTripped !== true) {
            if (isReviewOwnerRole(ownerRole)) {
              if (checklistBefore.candidateReceiptRequired) {
                // Only the assigned reviewer branch can advance a selected candidate to completion.
              } else if (completed && (!verbatimSummary?.trim() || !receiptReady)) {
                nextChecklistSettledKey = undefined;
              } else {
                const verdict = parseReviewVerdict(verbatimSummary);
                const reviewPassed =
                  completed &&
                  verdict === "pass" &&
                  (persistedReceipt === undefined ||
                    deriveVerifiedReceiptStatus(persistedReceipt) === "passed");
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
                  ).pipe(
                    Effect.catchIf(
                      (error): error is ScratchpadValidationError =>
                        error._tag === "ScratchpadValidationError" &&
                        error.reason === "verification_evidence",
                      () => Effect.void,
                    ),
                  );
                }
              }
            } else if (isImplementationReceipt(ownerRole, context)) {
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
            } else if (completed && checklistBefore.candidateReceiptRequired) {
              // Only the assigned reviewer branch can advance a selected candidate to completion.
            } else if (completed && !receiptReady) {
              nextChecklistSettledKey = undefined;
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
            const settled = yield* recordSettlement({
              checklistSettledKey: nextChecklistSettledKey,
            });
            if (settled === undefined) return;
            context = settled;
          }
        }
        if (context.scratchpadRecordedKey === settlementKey) return;
        const summary = verbatimSummary ?? "";
        if (completed && (recordToScratchpad === undefined || !hasDelegatedFinalSummary(summary))) {
          yield* recordSettlement({ scratchpadRecordedKey: settlementKey });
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
            checklistItemId,
            kind: completed ? "handoff" : "failed_approach",
            verified: false,
            author: recordToScratchpad?.author ?? ownerRole ?? (completed ? "teammate" : "system"),
            note: completed
              ? boundedTaskNote(summary, 65_536)
              : boundedTaskNote(failureDetails, 8_192),
            idempotencyKey: settlementKey,
            preserveVerbatim: true,
          }).pipe(
            Effect.flatMap(({ entryId }) =>
              recordSettlement({
                scratchpadRecordedKey: settlementKey,
                scratchpadEntryId: entryId,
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

const readScratchpadChecklistSnapshot = (scope: TeamScratchpadScope) =>
  withChecklistSnapshot(
    scope,
    Effect.gen(function* () {
      const file = yield* readScratchpadFile(scope.checklistPath);
      const { meta } = yield* readChecklistSidecar(scope);
      const items = yield* projectChecklistEvidence(
        scope,
        mergeChecklistWithSidecar(parseScratchpad(file.raw).checklist, meta),
        meta,
      );
      return { exists: file.exists, checklist: formatChecklistItems(items) };
    }),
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
  const { index: scratchpadIndex } = yield* readScratchpadIndex(scope);
  let metadataByEntryIndex: Map<number, ScratchpadEntryMetadata> | undefined;
  if (scratchpadIndex.entries.length > 0 && scratchpad.raw.trim().length > 0) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const parsedEntries = parseScratchpad(scratchpad.raw).entries;
    const matchedIndexedEntries = matchIndexedScratchpadEntries(
      parsedEntries,
      scratchpadIndex.entries,
    );
    const fileHashCache = new Map<string, WorkspaceFileHashCacheEntry>();
    metadataByEntryIndex = new Map();
    for (let i = 0; i < parsedEntries.length; i += 1) {
      const indexed = matchedIndexedEntries[i];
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
  const { checklist } = yield* readScratchpadChecklistSnapshot(scope);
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
    checklist,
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
    const { notes } = parseScratchpad(scratchpad.raw);
    const snapshot = yield* readScratchpadChecklistSnapshot(scope);
    return { exists: scratchpad.exists || snapshot.exists, checklist: snapshot.checklist, notes };
  },
);
