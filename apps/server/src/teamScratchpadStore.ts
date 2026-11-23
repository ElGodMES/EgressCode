import {
  CompletionReceiptSummary,
  type NodeId,
  OrchestrationV2FileReservation,
  type OrchestrationV2FileReservationMode,
  type OrchestrationV2GetThreadScratchpadInput,
  type OrchestrationV2ReleaseReservationInput,
  type OrchestrationV2ReleaseReservationOutput,
  type OrchestrationV2ScratchpadEntry,
  type OrchestrationV2ThreadScratchpad,
  type OrchestrationV2ThreadShell,
  type RunId,
  OrchestratorMcpFailure,
  type ThreadId,
  TrimmedNonEmptyString,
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
  type ChecklistItemStatus,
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
import { unavailable } from "./mcp/threadAccess.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import { toWorkspaceRelativePosixPath } from "./review/verificationDiagnostics.ts";

export const TEAM_SCRATCHPAD_ROOT_DIR = "scratchpads";
export const TEAM_CHECKLIST_FILE_NAME = "checklist.md";
export const TEAM_RESERVATIONS_FILE_NAME = "reservations.json";
export const TEAM_RECEIPTS_FILE_NAME = "receipts.json";
const TEAM_DELEGATED_TASKS_FILE_NAME = "delegated-tasks.json";
const MAX_TEAM_RECEIPTS = 100;
const MAX_TEAM_DELEGATED_TASKS = 200;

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
    const parent = yield* lookup(parentId).pipe(Effect.orElseSucceed(() => null));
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
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return yield* resolveTeamThreadIdFromLookup(threadId, (id) =>
    threads.getThreadShell(id).pipe(Effect.mapError(unavailable)),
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

export interface TeamScratchpadChecklistItem extends Omit<ChecklistItem, "owner"> {
  readonly owner?: string;
}

export interface TeamChecklistResult {
  readonly path: string;
  readonly revision: string;
  readonly items: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly inProgressId: string | null;
  readonly completedCount: number;
  readonly totalCount: number;
}

const formatChecklistItems = (
  items: ReadonlyArray<ChecklistItem>,
): ReadonlyArray<TeamScratchpadChecklistItem> =>
  items.map(({ owner, ...item }) => ({
    ...item,
    ...(owner !== undefined ? { owner } : {}),
  }));

const buildChecklistResult = (
  filePath: string,
  content: string,
  items: ReadonlyArray<ChecklistItem>,
): TeamChecklistResult => {
  const inProgress = items.find((item) => item.status === "in_progress");
  const completedCount = items.filter((item) => item.status === "completed").length;
  return {
    path: filePath,
    revision: scratchpadRevision(content),
    items: formatChecklistItems(items),
    inProgressId: inProgress?.id ?? null,
    completedCount,
    totalCount: items.length,
  };
};

const checkChecklistRevision = (input: {
  readonly action: string;
  readonly requireWhenPopulated: boolean;
  readonly expectedRevision?: string | undefined;
  readonly current: AuthoritativeScratchpadFile;
  readonly currentItems: ReadonlyArray<ChecklistItem>;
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

export const readTeamChecklist = Effect.fn("TeamScratchpadStore.readTeamChecklist")(function* (
  scope: TeamScratchpadScope,
) {
  yield* assertConfinedTeamFile(scope.dir, scope.checklistPath);
  const current = yield* readScratchpadFile(scope.checklistPath).pipe(
    Effect.mapError((cause) => toStoreFailure("read", scope.checklistPath, cause)),
  );
  const parsed = parseScratchpad(current.raw);
  return buildChecklistResult(scope.checklistPath, current.raw, parsed.checklist);
});

export interface TeamChecklistMutationInput extends ChecklistItemMetadata {
  readonly action: "add_item" | "update_item" | "remove_item" | "set" | "add" | "update" | "clear";
  readonly items?: ReadonlyArray<ChecklistItemInput> | undefined;
  readonly id?: string | undefined;
  readonly text?: string | undefined;
  readonly status?: ChecklistItemStatus | undefined;
  readonly owner?: string | undefined;
  readonly claim?: string | null | undefined;
  readonly onlyCompleted?: boolean | undefined;
  readonly expectedRevision?: string | undefined;
}

const buildItemsWithStableIds = (
  inputs: ReadonlyArray<ChecklistItemInput>,
):
  | { readonly ok: true; readonly items: ReadonlyArray<ChecklistItem> }
  | { readonly ok: false; readonly error: string } => {
  const usedIds = new Set<string>();
  const built: Array<ChecklistItem> = [];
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
    built.push({
      id,
      text: rawItem.text.trim(),
      status: rawItem.status ?? "pending",
      ...(trimmedOwner ? { owner: trimmedOwner } : {}),
      ...normalizeChecklistMetadata(rawItem),
    });
  }
  return { ok: true, items: built };
};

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

export const mutateTeamChecklist = Effect.fn("TeamScratchpadStore.mutateTeamChecklist")(function* (
  scope: TeamScratchpadScope,
  rawInput: TeamChecklistMutationInput,
  shouldUpdate?: (item: ChecklistItem) => boolean,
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
      if (shouldUpdate !== undefined) {
        const item = existing.checklist.find((candidate) => candidate.id === input.id);
        if (item === undefined || !shouldUpdate(item)) {
          return {
            result: buildChecklistResult(scope.checklistPath, current.raw, existing.checklist),
          };
        }
      }
      const revisionError = checkChecklistRevision({
        action: input.action,
        requireWhenPopulated: input.action === "set" || input.action === "clear",
        expectedRevision: input.expectedRevision,
        current,
        currentItems: existing.checklist,
      });
      if (revisionError !== null) {
        return yield* revisionError;
      }

      let nextChecklist: ReadonlyArray<ChecklistItem> = existing.checklist;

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
          claim: input.claim ?? undefined,
        });
        if (!added.ok) {
          return yield* new ScratchpadValidationError({ message: added.error });
        }
        nextChecklist = added.items;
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
        });
        if (!patched.ok) {
          return yield* new ScratchpadValidationError({ message: patched.error });
        }
        nextChecklist = patched.items;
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
        const built = buildItemsWithStableIds(input.items ?? []);
        if (!built.ok) {
          return yield* new ScratchpadValidationError({ message: built.error });
        }
        nextChecklist = built.items;
      } else if (input.action === "add") {
        // Non-empty items win; text is the single-item shorthand, not an extra row.
        const itemInputs = input.items ?? [];
        const addedInputs: Array<ChecklistItemInput> =
          itemInputs.length > 0
            ? [...itemInputs]
            : input.text !== undefined && input.text.trim().length > 0
              ? [
                  {
                    ...input,
                    id: undefined,
                    text: input.text,
                    claim: input.claim ?? undefined,
                  },
                ]
              : [];
        if (addedInputs.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass 'items' or 'text' when calling ec_checklist with action 'add'.",
          });
        }
        let working = existing.checklist;
        for (const itemInput of addedInputs) {
          const added = addChecklistItem(working, itemInput);
          if (!added.ok) {
            return yield* new ScratchpadValidationError({ message: added.error });
          }
          working = added.items;
        }
        nextChecklist = working;
      } else if (input.action === "update") {
        const updated = updateChecklistItem(existing.checklist, input);
        if (!updated.matched) {
          return yield* new ScratchpadValidationError({
            message:
              updated.error ??
              `No checklist item matched '${input.id ?? input.text ?? ""}'. Call ec_checklist with action 'read' to inspect item ids.`,
          });
        }
        nextChecklist = updated.items;
      } else if (input.action === "clear") {
        nextChecklist =
          input.onlyCompleted === true
            ? existing.checklist.filter((item) => item.status !== "completed")
            : [];
      }

      const validationError = validateChecklistItems(nextChecklist);
      if (validationError !== null) {
        return yield* new ScratchpadValidationError({ message: validationError });
      }

      const content = serializeScratchpad({
        checklist: nextChecklist,
        notes: existing.rawNotes,
      });
      if (!verifyChecklistRoundTrip(content, nextChecklist)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Checklist serialization round-trip verification failed; aborted write.",
        });
      }

      return {
        nextContent: content,
        result: buildChecklistResult(scope.checklistPath, content, nextChecklist),
      };
    }),
  );
});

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
      const item = existing.checklist.find((candidate) => candidate.id === input.id);
      if (item === undefined) {
        if (input.repairOnly) {
          return {
            result: buildChecklistResult(scope.checklistPath, current.raw, existing.checklist),
          };
        }
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Checklist item ${input.id} does not exist.`,
        });
      }
      if (item.status === "in_progress" && item.claim === input.claimToken) {
        return {
          result: buildChecklistResult(scope.checklistPath, current.raw, existing.checklist),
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
            result: buildChecklistResult(scope.checklistPath, current.raw, existing.checklist),
          };
        }
      } else if (item.status !== "pending" && !canTransferClaim) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            item.status === "completed"
              ? `Checklist item ${input.id} is already completed.`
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
      return {
        nextContent: content,
        result: buildChecklistResult(scope.checklistPath, content, patched.items),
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
        const item = existing.checklist.find((candidate) => candidate.id === input.id);
        if (
          item === undefined ||
          item.status !== "in_progress" ||
          item.claim !== input.claimToken
        ) {
          return {
            result: buildChecklistResult(scope.checklistPath, current.raw, existing.checklist),
          };
        }
        const patched = patchChecklistItem(existing.checklist, {
          id: input.id,
          status: "pending",
          claim: null,
        });
        if (!patched.ok) {
          return {
            result: buildChecklistResult(scope.checklistPath, current.raw, existing.checklist),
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
        return {
          nextContent: content,
          result: buildChecklistResult(scope.checklistPath, content, patched.items),
        };
      }),
    );
  },
);

export interface TeamScratchpadReadInput {
  readonly limit?: number | undefined;
  readonly tail?: number | undefined;
  readonly since?: string | undefined;
  readonly author?: string | undefined;
  readonly maxBytes?: number | undefined;
}

export interface TeamScratchpadReadResult {
  readonly path: string;
  readonly byteLength: number;
  readonly revision: string;
  readonly exists: boolean;
  readonly notes: string;
  readonly truncated: boolean;
  readonly checklist: ReadonlyArray<TeamScratchpadChecklistItem>;
}

export const readTeamScratchpadNotes = Effect.fn("TeamScratchpadStore.readTeamScratchpadNotes")(
  function* (scope: TeamScratchpadScope, input: TeamScratchpadReadInput = {}) {
    if (input.limit !== undefined && input.tail !== undefined && input.limit !== input.tail) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass either 'limit' or 'tail', or pass identical values for both.",
      });
    }
    if (input.since !== undefined && parseUtcIsoTimestamp(input.since) === null) {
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

    yield* assertConfinedTeamFile(scope.dir, scope.scratchpadPath);
    const current = yield* readScratchpadFile(scope.scratchpadPath).pipe(
      Effect.mapError((cause) => toStoreFailure("read", scope.scratchpadPath, cause)),
    );
    const parsed = parseScratchpad(current.raw);
    const bounded = readScratchpadNotes(current.raw, {
      limit: input.limit ?? input.tail ?? DEFAULT_SCRATCHPAD_READ_LIMIT,
      since: input.since,
      author: input.author,
      maxBytes: input.maxBytes ?? DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
    });

    return {
      ...scratchpadMetadata(scope.scratchpadPath, current.raw),
      exists: current.exists && current.raw.trim().length > 0,
      notes: bounded.notes,
      truncated: bounded.truncated,
      checklist: formatChecklistItems(parsed.checklist),
    } satisfies TeamScratchpadReadResult;
  },
);

export interface TeamScratchpadMutationInput {
  readonly action: "append" | "write" | "clear";
  readonly note?: string | undefined;
  readonly author?: string | undefined;
  readonly heading?: string | undefined;
  readonly expectedRevision?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly preserveVerbatim?: boolean | undefined;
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

        if (input.action === "clear") {
          return {
            nextContent: "",
            result: scratchpadMetadata(scope.scratchpadPath, ""),
          };
        }

        if (utf8ByteLength(input.note ?? "") > MAX_TEAM_SCRATCHPAD_FILE_BYTES) {
          return yield* scratchpadTooLarge();
        }
        if (input.action === "append") {
          const trimmedIdempotencyKey = input.idempotencyKey?.trim();
          if (
            trimmedIdempotencyKey &&
            parseScratchpad(current.raw).entries.some(
              (entry) => entry.idempotencyKey === trimmedIdempotencyKey,
            )
          ) {
            return {
              result: scratchpadMetadata(scope.scratchpadPath, current.raw),
            };
          }
          const rawNote = input.note ?? "";
          const note = input.preserveVerbatim ? rawNote : rawNote.trim();
          if (rawNote.trim().length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Pass a non-empty 'note' when calling ec_scratchpad with action 'append'.",
            });
          }
          const timestamp = DateTime.formatIso(yield* DateTime.now);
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
          return {
            nextContent: content,
            result: scratchpadMetadata(scope.scratchpadPath, content),
          };
        }

        const existing = parseScratchpad(current.raw);
        const nextNotes = input.note ?? "";
        const content = serializeScratchpad({
          checklist: existing.checklist,
          notes: nextNotes,
        });
        if (utf8ByteLength(content) > MAX_TEAM_SCRATCHPAD_FILE_BYTES) {
          return yield* scratchpadTooLarge();
        }
        return {
          nextContent: content,
          result: scratchpadMetadata(scope.scratchpadPath, content),
        };
      }),
    );
  },
);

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
): OrchestrationV2ScratchpadEntry {
  const heading = extractScratchpadEntryHeading(text);
  return {
    text,
    ...(source.timestamp !== undefined ? { timestamp: source.timestamp } : {}),
    ...(source.timestampMs !== undefined ? { timestampMs: source.timestampMs } : {}),
    ...(source.author !== undefined ? { author: source.author } : {}),
    ...(heading !== undefined ? { heading } : {}),
    structured: source.structured,
  };
}

function scratchpadPage(
  raw: string,
  input: Omit<OrchestrationV2GetThreadScratchpadInput, "threadId">,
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
    const sourceEntry = entries[end - 1]!;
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
        pageEntries.push(toWireScratchpadEntry(sourceEntry, tail));
        remaining = bytes - utf8ByteLength(tail);
      }
      break;
    }
    page.push(text);
    pageEntries.push(toWireScratchpadEntry(sourceEntry, text));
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

function decodeReservationsJson(raw: string): ReadonlyArray<OrchestrationV2FileReservation> {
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
        Array.isArray((parsed as { readonly reservations?: unknown }).reservations)
      ? (parsed as { readonly reservations: ReadonlyArray<unknown> }).reservations
      : [];
  const decoded: Array<OrchestrationV2FileReservation> = [];
  for (const item of candidates) {
    const option = decodeReservationOption(item);
    if (Option.isSome(option)) decoded.push(option.value);
  }
  return decoded;
}

function encodeReservationsJson(
  reservations: ReadonlyArray<OrchestrationV2FileReservation>,
): string {
  return reservations.length === 0
    ? ""
    : `${JSON.stringify({ version: 1, reservations }, null, 2)}\n`;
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
    const decoded = decodeReservationsJson(current.raw);
    const active = activeReservationsAt(decoded, nowMs);
    if (active.length === decoded.length) return active;

    return yield* withTeamFileMutation(scope.dir, scope.reservationsPath, (authoritative) =>
      Effect.gen(function* () {
        const checkMs = DateTime.toEpochMillis(yield* DateTime.now);
        const authoritativeDecoded = decodeReservationsJson(authoritative.raw);
        const authoritativeActive = activeReservationsAt(authoritativeDecoded, checkMs);
        return {
          nextContent:
            authoritativeActive.length === authoritativeDecoded.length &&
            authoritativeDecoded.length > 0
              ? undefined
              : encodeReservationsJson(authoritativeActive),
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
  readonly mode?: OrchestrationV2FileReservationMode | undefined;
  readonly ttlMinutes?: number | undefined;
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
      const active = activeReservationsAt(decodeReservationsJson(current.raw), nowMs);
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
        mode: input.mode ?? "warn",
        createdAt: existing?.createdAt ?? nowIso,
        expiresAt,
        releasedAt: null,
      };

      const nextActive = [...active.filter((candidate) => candidate.id !== id), reservation];
      const overlaps = computeReservationOverlaps(nextActive, {
        root: rootCheck.root,
        files: filesCheck.files,
        excludeOwnerThreadId: input.ownerThreadId,
      });
      return {
        nextContent: encodeReservationsJson(nextActive),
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
        const decoded = decodeReservationsJson(current.raw);
        const active = activeReservationsAt(decoded, nowMs);
        const canReleaseAny =
          input.allowAnyOwner === true || input.callerThreadId === scope.teamThreadId;

        if (hasReservationId) {
          const target = active.find((candidate) => candidate.id === requestedId);
          if (target === undefined) {
            return {
              nextContent:
                active.length === decoded.length ? undefined : encodeReservationsJson(active),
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
            nextContent: encodeReservationsJson(nextActive),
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
              : encodeReservationsJson(nextActive),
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
      const decoded = decodeReservationsJson(current.raw);
      const active = activeReservationsAt(decoded, nowMs);
      const kept = active.filter((candidate) => candidate.ownerThreadId !== ownerThreadId);
      const releasedCount = active.length - kept.length;
      if (releasedCount === 0 && active.length === decoded.length) {
        return { result: { releasedCount: 0 } };
      }
      return {
        nextContent: encodeReservationsJson(kept),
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
      const decoded = decodeReservationsJson(current.raw);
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
        nextContent: encodeReservationsJson(nextActive),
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
  readonly checklistItemId?: string | undefined;
  readonly ownerRole?: string | undefined;
  readonly baseSha: string | null;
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
  checklistItemId: Schema.optionalKey(Schema.String),
  ownerRole: Schema.optionalKey(Schema.String),
  baseSha: Schema.NullOr(Schema.String),
  root: Schema.optionalKey(Schema.String),
  handoffTaskIds: Schema.optionalKey(Schema.Array(Schema.String)),
  recordToScratchpad: Schema.optionalKey(
    Schema.Struct({ heading: Schema.String, author: Schema.optionalKey(Schema.String) }),
  ),
  checklistSettledKey: Schema.optionalKey(Schema.String),
  scratchpadRecordedKey: Schema.optionalKey(Schema.String),
});
const decodeDelegatedTaskContextOption = Schema.decodeUnknownOption(TeamDelegatedTaskContextSchema);

function decodeDelegatedTasksJson(raw: string): ReadonlyArray<TeamDelegatedTaskContext> {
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
        Array.isArray((parsed as { readonly tasks?: unknown }).tasks)
      ? (parsed as { readonly tasks: ReadonlyArray<unknown> }).tasks
      : [];
  const decoded: Array<TeamDelegatedTaskContext> = [];
  for (const item of candidates) {
    const option = decodeDelegatedTaskContextOption(item);
    if (Option.isSome(option)) {
      decoded.push(option.value as TeamDelegatedTaskContext);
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
  if (entry.checklistItemId !== undefined && entry.checklistSettledKey === undefined) {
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

export const settleTeamDelegatedTask = Effect.fn("TeamScratchpadStore.settleTeamDelegatedTask")(
  function* (
    scope: TeamScratchpadScope,
    input: {
      readonly taskId: NodeId;
      readonly terminalRunId: RunId | null | undefined;
      readonly terminalStatus: NonNullable<ReturnType<typeof delegatedTaskTerminalStatus>>;
      readonly verbatimSummary?: string | null | undefined;
    },
  ) {
    const { taskId, terminalRunId, terminalStatus, verbatimSummary } = input;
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
        const completed = terminalStatus === "completed";
        if (checklistItemId !== undefined && context.checklistSettledKey !== settlementKey) {
          yield* mutateTeamChecklist(
            scope,
            {
              action: "update_item",
              id: checklistItemId,
              status: completed ? "completed" : "pending",
              claim: null,
            },
            (item) =>
              claimToken !== undefined
                ? item.status === "in_progress" && item.claim === claimToken
                : item.claim === undefined &&
                  (completed ? item.status !== "completed" : item.status === "in_progress"),
          );
          context = yield* recordTeamDelegatedTaskContext(scope, {
            ...context,
            checklistSettledKey: settlementKey,
          });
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
  const page = scratchpadPage(scratchpad.raw, input);
  if ("error" in page && page.error !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: page.error,
    });
  }
  const checklist = parseScratchpad(checklistFile.raw).checklist;
  const reservations = yield* listTeamReservations(scope);
  const receipts = yield* listTeamCompletionReceipts(scope);
  return {
    teamThreadId,
    exists:
      page.totalBytes > 0 || checklist.length > 0 || reservations.length > 0 || receipts.length > 0,
    notes: page.notes,
    entries: [...page.entries],
    reservations: [...reservations],
    receipts: [...receipts],
    truncated: page.truncated,
    totalBytes: page.totalBytes,
    nextCursor: page.nextCursor,
    checklist: formatChecklistItems(checklist),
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
    const { notes } = parseScratchpad(scratchpad.raw);
    const checklist = formatChecklistItems(parseScratchpad(checklistFile.raw).checklist);
    return { exists: scratchpad.exists || checklistFile.exists, checklist, notes };
  },
);
