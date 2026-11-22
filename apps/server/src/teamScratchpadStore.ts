import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2GetThreadScratchpadInput,
  type OrchestrationV2ThreadScratchpad,
  type ThreadId,
} from "@egresscode/contracts";
import { isWindowsRenameLock } from "@egresscode/shared/atomicWrite";
import * as HostProcess from "@egresscode/shared/HostProcess";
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
import { unavailable } from "./mcp/threadAccess.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";

export const TEAM_SCRATCHPAD_ROOT_DIR = "scratchpads";
export const TEAM_CHECKLIST_FILE_NAME = "checklist.md";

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
  "t3/teamScratchpad/MutationGate",
  { defaultValue: () => Effect.void },
);

/** Fires when a mutation has to park because another mutation holds the file's permit. */
export const TeamScratchpadMutationQueue = Context.Reference<Effect.Effect<void>>(
  "t3/teamScratchpad/MutationQueue",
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

export const mutateTeamChecklist = Effect.fn("TeamScratchpadStore.mutateTeamChecklist")(function* (
  scope: TeamScratchpadScope,
  input: TeamChecklistMutationInput,
) {
  return yield* withTeamFileMutation(scope.dir, scope.checklistPath, (current) =>
    Effect.gen(function* () {
      const existing = parseScratchpad(current.raw);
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
          const note = input.note?.trim() ?? "";
          if (note.length === 0) {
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
  let available = maxBytes;
  while (end > 0 && page.length < limit) {
    const entry = entries[end - 1]!.text;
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
        remaining = bytes - utf8ByteLength(tail);
      }
      break;
    }
    page.push(text);
    end -= 1;
    remaining = 0;
    available -= bytes + 2;
  }
  return {
    notes: page.reverse().join("\n\n"),
    truncated: end > 0,
    totalBytes: utf8ByteLength(notes),
    nextCursor: end > 0 ? `${revision}:${end}:${remaining}` : null,
  };
}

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
  return {
    teamThreadId,
    exists: page.totalBytes > 0 || checklist.length > 0,
    ...page,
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
