import type { ProjectId } from "@egresscode/contracts";
import { isWindowsRenameLock } from "@egresscode/shared/atomicWrite";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { isAbsolutePath } from "@egresscode/shared/path";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  computeRegisteredProjectLessonOverlayPath,
  exactLessonRootPath,
  foldCaseInsensitivePathSegment,
  LESSON_SEED_PATH,
  mergeProjectLessons,
  parseLessonsDocument,
  resolveRegisteredProjectLessonPath,
  sha256Hex,
  sha256HexBytes,
  type LessonEntry,
  type ParsedLesson,
  type ParsedLessonsDocument,
} from "./projectLessonStorage.ts";

const LOCKED_RENAME_RETRIES = 40;
const LOCKED_RENAME_RETRY_DELAY = "200 millis";
const OVERLAY_ABSENT_HASH = sha256Hex("absent");
const utf8Encoder = new TextEncoder();
const utf8DecoderStrictPreserveBom = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const PRESENT_HASH_PREFIX = utf8Encoder.encode("present:");

export class ProjectLessonOverlayConflictError extends Schema.TaggedError<ProjectLessonOverlayConflictError>()(
  "ProjectLessonOverlayConflictError",
  {
    overlayPath: Schema.String,
    expectedContentHash: Schema.String,
    actualContentHash: Schema.String,
    seedPath: Schema.optional(Schema.String),
    message: Schema.String,
  },
) {}

export class ProjectLessonOverlayAccessError extends Schema.TaggedError<ProjectLessonOverlayAccessError>()(
  "ProjectLessonOverlayAccessError",
  {
    message: Schema.String,
    targetPath: Schema.optional(Schema.String),
  },
) {}

export class ProjectLessonOverlayIoError extends Schema.TaggedError<ProjectLessonOverlayIoError>()(
  "ProjectLessonOverlayIoError",
  {
    message: Schema.String,
    targetPath: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type ProjectLessonOverlayError =
  | ProjectLessonOverlayConflictError
  | ProjectLessonOverlayAccessError
  | ProjectLessonOverlayIoError;

interface OverlayLockWaiter {
  readonly fiberId: number;
  readonly ticket: Deferred.Deferred<void>;
}

interface OverlayLockState {
  readonly ownerFiberId: number;
  readonly depth: number;
  readonly waiters: ReadonlyArray<OverlayLockWaiter>;
}

// Shared across all invocation layers and services in the owning server process, keyed by physical overlay identity.
const sharedOverlayLocks = Ref.makeUnsafe<ReadonlyMap<string, OverlayLockState>>(new Map());

// Test seams for deterministic concurrency verification; production uses default no-ops.
export const LessonMutationGate = Context.Reference<Effect.Effect<void>>(
  "ec/mcp/lesson/LessonMutationGate",
  { defaultValue: () => Effect.void },
);

export const LessonMutationQueue = Context.Reference<Effect.Effect<void>>(
  "ec/mcp/lesson/LessonMutationQueue",
  { defaultValue: () => Effect.void },
);

const releaseOverlayLock = (lockKey: string, ownerFiberId: number) =>
  Ref.modify(sharedOverlayLocks, (map) => {
    const existing = map.get(lockKey);
    if (existing === undefined || existing.ownerFiberId !== ownerFiberId) {
      return [undefined, map] as const;
    }
    const next = new Map(map);
    if (existing.depth > 1) {
      next.set(lockKey, { ...existing, depth: existing.depth - 1 });
      return [undefined, next] as const;
    }
    const [head, ...rest] = existing.waiters;
    if (head === undefined) {
      next.delete(lockKey);
      return [undefined, next] as const;
    }
    next.set(lockKey, { ownerFiberId: head.fiberId, depth: 1, waiters: rest });
    return [head.ticket, next] as const;
  }).pipe(
    Effect.flatMap((nextTicket) =>
      nextTicket === undefined
        ? Effect.void
        : Deferred.succeed(nextTicket, undefined).pipe(Effect.asVoid),
    ),
  );

// Same-fiber nested acquisition is re-entrant with depth counting; distinct fibers (including forked children) serialize.
const withOverlayLockKey = <A, E, R>(
  lockKey: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const currentFiberId = yield* Effect.fiberId;
      const queueHook = yield* LessonMutationQueue;
      const ticket = yield* Deferred.make<void>();
      const mode = yield* Ref.modify(sharedOverlayLocks, (map) => {
        const existing = map.get(lockKey);
        const next = new Map(map);
        if (existing === undefined) {
          next.set(lockKey, { ownerFiberId: currentFiberId, depth: 1, waiters: [] });
          return ["acquired", next] as const;
        }
        if (existing.ownerFiberId === currentFiberId) {
          next.set(lockKey, { ...existing, depth: existing.depth + 1 });
          return ["reentered", next] as const;
        }
        next.set(lockKey, {
          ...existing,
          waiters: [...existing.waiters, { fiberId: currentFiberId, ticket }],
        });
        return ["queued", next] as const;
      });

      if (mode === "queued") {
        yield* restore(queueHook.pipe(Effect.andThen(Deferred.await(ticket)))).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Ref.modify(sharedOverlayLocks, (map) => {
                  const existing = map.get(lockKey);
                  if (existing === undefined) return [false, map] as const;
                  const index = existing.waiters.findIndex((waiter) => waiter.ticket === ticket);
                  if (index === -1) return [false, map] as const;
                  const next = new Map(map);
                  next.set(lockKey, {
                    ...existing,
                    waiters: [
                      ...existing.waiters.slice(0, index),
                      ...existing.waiters.slice(index + 1),
                    ],
                  });
                  return [true, next] as const;
                }).pipe(
                  Effect.flatMap((removed) =>
                    removed ? Effect.void : releaseOverlayLock(lockKey, currentFiberId),
                  ),
                ),
          ),
        );
      }

      return yield* restore(effect).pipe(
        Effect.ensuring(releaseOverlayLock(lockKey, currentFiberId)),
      );
    }),
  );

export const withProjectLessonOverlayLock = Effect.fn("ProjectLessonOverlay.withLock")(function* <
  A,
  E,
  R,
>(overlayPath: string, effect: Effect.Effect<A, E, R>) {
  const lockKey = yield* resolveOverlayLockKey(overlayPath);
  return yield* withOverlayLockKey(lockKey, effect);
});

export const computeProjectLessonContentHash = (raw: string | Uint8Array | null): string => {
  if (raw === null) return OVERLAY_ABSENT_HASH;
  const bodyBytes = typeof raw === "string" ? utf8Encoder.encode(raw) : raw;
  const payload = new Uint8Array(PRESENT_HASH_PREFIX.length + bodyBytes.length);
  payload.set(PRESENT_HASH_PREFIX, 0);
  payload.set(bodyBytes, PRESENT_HASH_PREFIX.length);
  return sha256HexBytes(payload);
};

export interface ProjectLessonFileSnapshot {
  readonly path: string | undefined;
  readonly exists: boolean;
  readonly raw: string;
  readonly contentHash: string;
  readonly document: ParsedLessonsDocument;
}

export interface ProjectLessonsSnapshot {
  readonly seed: ProjectLessonFileSnapshot;
  readonly overlay: ProjectLessonFileSnapshot;
  readonly stored: ParsedLessonsDocument;
  readonly visibleStored: ReadonlyArray<ParsedLesson>;
  readonly merged: ReadonlyArray<ParsedLesson>;
  readonly lessons: ReadonlyArray<LessonEntry>;
}

export interface ResolvedProjectLessonSeedPath {
  readonly workspaceRoot: string;
  readonly seedPath: string;
  readonly relative: string;
}

export interface ResolvedProjectLessonOverlayTarget {
  readonly workspaceRoot: string;
  readonly seedPath: string;
  readonly overlayPath: string;
  readonly projectId: ProjectId;
}

const hasRawDotDotSegment = (value: string, path: Path.Path): boolean =>
  value.split(path.sep === "/" ? "/" : /[\\/]/).includes("..");

const isAbsoluteForPathSemantics = (value: string, path: Path.Path): boolean =>
  path.sep === "/" ? value.startsWith("/") : isAbsolutePath(value);

const isBlockingReadLinkError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const reason = "reason" in error ? (error as { readonly reason?: unknown }).reason : undefined;
  if (
    reason === "PermissionDenied" ||
    (typeof reason === "object" &&
      reason !== null &&
      "_tag" in reason &&
      (reason as { readonly _tag?: unknown })._tag === "PermissionDenied")
  ) {
    return true;
  }
  const cause =
    typeof reason === "object" && reason !== null && "cause" in reason
      ? (reason as { readonly cause?: unknown }).cause
      : "cause" in error
        ? (error as { readonly cause?: unknown }).cause
        : undefined;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { readonly code?: unknown }).code
      : undefined;
  return code === "ELOOP" || code === "EACCES" || code === "EPERM";
};

const isNotDirError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const reason = "reason" in error ? (error as { readonly reason?: unknown }).reason : undefined;
  const cause =
    typeof reason === "object" && reason !== null && "cause" in reason
      ? (reason as { readonly cause?: unknown }).cause
      : "cause" in error
        ? (error as { readonly cause?: unknown }).cause
        : undefined;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { readonly code?: unknown }).code
      : undefined;
  return code === "ENOTDIR";
};

interface FileIdentity {
  readonly dev: bigint | number;
  readonly ino: bigint;
}

const extractFileIdentity = (info: FileSystem.File.Info): FileIdentity | undefined => {
  const ino = Option.getOrUndefined(info.ino);
  return ino === undefined || ino === 0n ? undefined : { dev: info.dev, ino };
};

interface ResolvedLessonPath {
  readonly canonicalPath: string;
  readonly existingAncestor: string;
  readonly existingIdentity: FileIdentity | undefined;
  readonly existingType: FileSystem.File.Type | undefined;
  readonly missingSuffix: ReadonlyArray<string>;
}

const statFileIdentity = Effect.fn("ProjectLessonOverlay.statFileIdentity")(function* (
  targetPath: string,
  options?: { readonly allowNotFound?: boolean | undefined },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const allowNotFound = options?.allowNotFound !== false;
  const info = yield* fileSystem.stat(targetPath).pipe(
    Effect.map((fileInfo): FileSystem.File.Info | undefined => fileInfo),
    Effect.catchIf(
      (error) => allowNotFound && error.reason._tag === "NotFound",
      () => Effect.succeed<FileSystem.File.Info | undefined>(undefined),
    ),
    Effect.mapError(
      (cause) =>
        new ProjectLessonOverlayIoError({
          message: `Failed to inspect file identity for '${targetPath}'.`,
          targetPath,
          cause,
        }),
    ),
  );
  if (info === undefined) {
    return { identity: undefined, type: undefined } as const;
  }
  return {
    identity: extractFileIdentity(info),
    type: info.type,
  } as const;
});

const sameFileIdentity = (
  left: FileIdentity | undefined,
  right: FileIdentity | undefined,
): boolean | undefined =>
  left !== undefined && right !== undefined
    ? left.dev === right.dev && left.ino === right.ino
    : undefined;

const flipAsciiCase = (name: string): string | undefined => {
  let flipped = "";
  let changed = false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      flipped += String.fromCharCode(code + 32);
      changed = true;
    } else if (code >= 97 && code <= 122) {
      flipped += String.fromCharCode(code - 32);
      changed = true;
    } else {
      flipped += name[i]!;
    }
  }
  return changed ? flipped : undefined;
};

const isDirectoryCaseInsensitive = Effect.fn("ProjectLessonOverlay.isDirectoryCaseInsensitive")(
  function* (dirPath: string, knownSegment?: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (knownSegment !== undefined) {
      const toggled = flipAsciiCase(knownSegment);
      if (toggled !== undefined) {
        const orig = yield* statFileIdentity(path.join(dirPath, knownSegment), {
          allowNotFound: false,
        });
        if (orig.identity !== undefined) {
          const alt = yield* statFileIdentity(path.join(dirPath, toggled));
          return sameFileIdentity(orig.identity, alt.identity) === true;
        }
      }
      return false;
    }
    const entries = yield* fileSystem.readDirectory(dirPath).pipe(
      Effect.map((items): ReadonlyArray<string> | undefined => items),
      Effect.catchIf(
        (error) =>
          error.reason._tag === "NotFound" ||
          error.reason._tag === "PermissionDenied" ||
          isNotDirError(error),
        () => Effect.succeed<ReadonlyArray<string> | undefined>(undefined),
      ),
      Effect.mapError(
        (cause) =>
          new ProjectLessonOverlayIoError({
            message: `Failed to inspect directory '${dirPath}'.`,
            targetPath: dirPath,
            cause,
          }),
      ),
    );
    if (entries !== undefined) {
      for (const name of entries) {
        const toggled = flipAsciiCase(name);
        if (toggled === undefined) continue;
        const orig = yield* statFileIdentity(path.join(dirPath, name));
        if (orig.identity === undefined) continue;
        const alt = yield* statFileIdentity(path.join(dirPath, toggled));
        return sameFileIdentity(orig.identity, alt.identity) === true;
      }
    }
    let current = dirPath;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) break;
      const base = path.basename(current);
      const toggled = flipAsciiCase(base);
      if (toggled !== undefined) {
        const orig = yield* statFileIdentity(current);
        if (orig.identity !== undefined) {
          const alt = yield* statFileIdentity(path.join(parent, toggled));
          return sameFileIdentity(orig.identity, alt.identity) === true;
        }
      }
      current = parent;
    }
    return path.sep === "\\";
  },
);

const normalizeSegmentForDirectory = (segment: string, caseInsensitive: boolean): string =>
  caseInsensitive ? foldCaseInsensitivePathSegment(segment) : segment;

const invalidLessonPath = (rawPath: string) =>
  rawPath.length === 0 || /[\r\n\0]/.test(rawPath)
    ? new ProjectLessonOverlayAccessError({
        message: `Path '${rawPath}' is invalid.`,
        targetPath: rawPath,
      })
    : undefined;

// Fail-closed deepest-existing-ancestor canonicalization: rejects dangling symlinks, loops, and unreadable links.
const canonicalizeProjectLessonPathDetailed = Effect.fn(
  "ProjectLessonOverlay.canonicalizePathDetailed",
)(function* (rawPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const invalid = invalidLessonPath(rawPath);
  if (invalid) return yield* invalid;
  let candidate = path.resolve(exactLessonRootPath(rawPath, path.sep));
  const missingSuffix: Array<string> = [];
  while (true) {
    const canonical = yield* fileSystem.realPath(candidate).pipe(
      Effect.map((resolved): string | undefined => resolved),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<string | undefined>(undefined),
      ),
      Effect.mapError((error) =>
        isBlockingReadLinkError(error)
          ? new ProjectLessonOverlayAccessError({
              message: `Path '${rawPath}' cannot be canonicalized.`,
              targetPath: rawPath,
            })
          : new ProjectLessonOverlayIoError({
              message: `Failed to canonicalize path '${rawPath}'.`,
              targetPath: candidate,
              cause: error,
            }),
      ),
    );
    if (canonical !== undefined) {
      const stat = yield* statFileIdentity(canonical);
      return {
        canonicalPath:
          missingSuffix.length === 0
            ? canonical
            : path.join(canonical, missingSuffix.join(path.sep)),
        existingAncestor: canonical,
        existingIdentity: stat.identity,
        existingType: stat.type,
        missingSuffix,
      } satisfies ResolvedLessonPath;
    }
    const isAbsentEntry = yield* fileSystem.readLink(candidate).pipe(
      Effect.as(false),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(true),
      ),
      Effect.mapError((error) =>
        isBlockingReadLinkError(error)
          ? new ProjectLessonOverlayAccessError({
              message: `Path '${rawPath}' cannot be canonicalized.`,
              targetPath: rawPath,
            })
          : new ProjectLessonOverlayIoError({
              message: `Failed to inspect path '${candidate}'.`,
              targetPath: candidate,
              cause: error,
            }),
      ),
    );
    const parent = path.dirname(candidate);
    if (!isAbsentEntry || parent === candidate) {
      return yield* new ProjectLessonOverlayAccessError({
        message: `Path '${rawPath}' cannot be canonicalized.`,
        targetPath: rawPath,
      });
    }
    missingSuffix.unshift(path.basename(candidate));
    candidate = parent;
  }
});

const areSameResolvedLessonPath = (left: ResolvedLessonPath, right: ResolvedLessonPath) => {
  if (left.missingSuffix.length !== right.missingSuffix.length) return false;
  const idMatch = sameFileIdentity(left.existingIdentity, right.existingIdentity);
  const ancestorMatches =
    idMatch !== undefined ? idMatch : left.existingAncestor === right.existingAncestor;
  if (!ancestorMatches) return false;
  return left.missingSuffix.every((segment, index) => segment === right.missingSuffix[index]);
};

const resolveRelativeWithinRoot = Effect.fn("ProjectLessonOverlay.resolveRelativeWithinRoot")(
  function* (rootNode: ResolvedLessonPath, candidateNode: ResolvedLessonPath) {
    const path = yield* Path.Path;
    const validateSegments = (segments: ReadonlyArray<string>): string | undefined => {
      if (
        segments.some(
          (segment) =>
            segment === "" ||
            segment === "." ||
            segment === ".." ||
            segment.includes("/") ||
            (path.sep === "\\" && segment.includes("\\")),
        )
      ) {
        return undefined;
      }
      const relative = segments.join("/");
      return isAbsoluteForPathSemantics(relative, path) ? undefined : relative;
    };

    if (rootNode.missingSuffix.length === 0) {
      let current = candidateNode.existingAncestor;
      const popped: Array<string> = [];
      while (true) {
        const currentIdentity =
          current === candidateNode.existingAncestor
            ? candidateNode.existingIdentity
            : (yield* statFileIdentity(current)).identity;
        const idMatch = sameFileIdentity(currentIdentity, rootNode.existingIdentity);
        const matched = idMatch !== undefined ? idMatch : current === rootNode.existingAncestor;
        if (matched) {
          return validateSegments([...popped.reverse(), ...candidateNode.missingSuffix]);
        }
        const parent = path.dirname(current);
        if (parent === current) {
          return undefined;
        }
        popped.push(path.basename(current));
        current = parent;
      }
    }

    const idMatch = sameFileIdentity(candidateNode.existingIdentity, rootNode.existingIdentity);
    const ancestorMatches =
      idMatch !== undefined
        ? idMatch
        : candidateNode.existingAncestor === rootNode.existingAncestor;
    if (!ancestorMatches || candidateNode.missingSuffix.length < rootNode.missingSuffix.length) {
      return undefined;
    }
    if (
      !rootNode.missingSuffix.every(
        (segment, index) => segment === candidateNode.missingSuffix[index],
      )
    ) {
      return undefined;
    }
    return validateSegments(candidateNode.missingSuffix.slice(rootNode.missingSuffix.length));
  },
);

const resolveOverlayLockKey = Effect.fn("ProjectLessonOverlay.resolveLockKey")(
  function* (overlayPath: string) {
    const path = yield* Path.Path;
    const invalid = invalidLessonPath(overlayPath);
    if (invalid) return yield* invalid;
    const resolved = yield* canonicalizeProjectLessonPathDetailed(path.dirname(overlayPath));
    yield* statFileIdentity(resolved.existingAncestor, { allowNotFound: false });
    // Root the lock key at the volume identity + filesystem-resolved directory entries so it stays invariant
    // across intermediate directory creation and atomic rename without colliding distinct Unicode names.
    const existingChain: Array<{ readonly parent: string; readonly segment: string }> = [];
    let cursor = resolved.existingAncestor;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      existingChain.unshift({ parent, segment: path.basename(cursor) });
      cursor = parent;
    }
    const fsRoot = cursor;
    const rootStat = yield* statFileIdentity(fsRoot, { allowNotFound: false });
    const rootPrefix =
      rootStat.identity !== undefined
        ? `vol:${String(rootStat.identity.dev)}:${String(rootStat.identity.ino)}`
        : `root:${fsRoot}`;

    const normalizedSegments: Array<string> = [];
    for (const { parent, segment } of existingChain) {
      const caseInsensitive = yield* isDirectoryCaseInsensitive(parent, segment);
      normalizedSegments.push(normalizeSegmentForDirectory(segment, caseInsensitive));
    }
    const caseInsensitive = yield* isDirectoryCaseInsensitive(resolved.existingAncestor);
    for (const segment of [...resolved.missingSuffix, path.basename(overlayPath)]) {
      normalizedSegments.push(normalizeSegmentForDirectory(segment, caseInsensitive));
    }
    return `${rootPrefix}\0${normalizedSegments.join("\0")}`;
  },
  Effect.retry({
    times: 2,
    while: (error) =>
      error._tag === "ProjectLessonOverlayIoError" &&
      PlatformError.isPlatformError(error.cause) &&
      error.cause.reason._tag === "NotFound",
  }),
);

export const resolveProjectLessonSeedPath = Effect.fn("ProjectLessonOverlay.resolveSeedPath")(
  function* (workspaceRoot: string, candidateSeedPath?: string) {
    const path = yield* Path.Path;
    if (
      workspaceRoot.length === 0 ||
      /[\r\n\0]/.test(workspaceRoot) ||
      hasRawDotDotSegment(workspaceRoot, path) ||
      !isAbsoluteForPathSemantics(workspaceRoot, path)
    ) {
      return yield* new ProjectLessonOverlayAccessError({
        message: "Workspace root for lessons must be a valid absolute path.",
        targetPath: workspaceRoot,
      });
    }

    const realRoot = yield* canonicalizeProjectLessonPathDetailed(workspaceRoot);
    const expectedRaw = path.join(realRoot.canonicalPath, LESSON_SEED_PATH);
    const realExpected = yield* canonicalizeProjectLessonPathDetailed(expectedRaw);
    const expectedRelative = yield* resolveRelativeWithinRoot(realRoot, realExpected);
    if (expectedRelative === undefined || expectedRelative.length === 0) {
      return yield* new ProjectLessonOverlayAccessError({
        message: `Path '${LESSON_SEED_PATH}' escapes the workspace.`,
        targetPath: expectedRaw,
      });
    }

    if (candidateSeedPath !== undefined) {
      if (
        candidateSeedPath.length === 0 ||
        /[\r\n\0]/.test(candidateSeedPath) ||
        hasRawDotDotSegment(candidateSeedPath, path)
      ) {
        return yield* new ProjectLessonOverlayAccessError({
          message: `Seed path '${candidateSeedPath}' escapes the workspace.`,
          targetPath: candidateSeedPath,
        });
      }
      const resolvedCandidate = isAbsoluteForPathSemantics(candidateSeedPath, path)
        ? candidateSeedPath
        : path.resolve(realRoot.canonicalPath, candidateSeedPath);
      const realCandidate = yield* canonicalizeProjectLessonPathDetailed(resolvedCandidate);
      const candidateRelative = yield* resolveRelativeWithinRoot(realRoot, realCandidate);
      if (
        candidateRelative === undefined ||
        !areSameResolvedLessonPath(realCandidate, realExpected)
      ) {
        return yield* new ProjectLessonOverlayAccessError({
          message: `Seed path '${candidateSeedPath}' must resolve to '${LESSON_SEED_PATH}' inside the workspace.`,
          targetPath: candidateSeedPath,
        });
      }
    }

    return {
      workspaceRoot: realRoot.canonicalPath,
      seedPath: realExpected.canonicalPath,
      relative: expectedRelative,
    } satisfies ResolvedProjectLessonSeedPath;
  },
);

export const resolveRegisteredProjectLessonOverlay = Effect.fn(
  "ProjectLessonOverlay.resolveRegisteredTarget",
)(function* (input: {
  readonly selectedRoot: string;
  readonly stateDir: string;
  readonly authorizedProjectId: ProjectId;
  readonly seedWorkspaceRoot?: string;
}) {
  const path = yield* Path.Path;
  const overlayPath = yield* resolveRegisteredProjectLessonPath(
    input.selectedRoot,
    input.stateDir,
    input.authorizedProjectId,
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ProjectLessonOverlayIoError({
          message: "Could not read project registration.",
          cause,
        }),
    ),
  );
  if (overlayPath === undefined) return undefined;
  const workspaceRoot = exactLessonRootPath(input.selectedRoot, path.sep);
  const resolvedSeed = yield* resolveProjectLessonSeedPath(
    input.seedWorkspaceRoot ?? workspaceRoot,
  );
  return {
    workspaceRoot,
    seedPath: resolvedSeed.seedPath,
    overlayPath,
    projectId: input.authorizedProjectId,
  } satisfies ResolvedProjectLessonOverlayTarget;
});

const readOptionalFileBytes = Effect.fn("ProjectLessonOverlay.readOptionalFileBytes")(function* (
  targetPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFile(targetPath).pipe(
    Effect.map((bytes): Uint8Array | null => bytes),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed<Uint8Array | null>(null),
    ),
    Effect.mapError(
      (cause) =>
        new ProjectLessonOverlayIoError({
          message: "Failed to read lessons.",
          targetPath,
          cause,
        }),
    ),
  );
});

const decodeStrictUtf8 = (
  bytes: Uint8Array,
  targetPath: string,
): Effect.Effect<string, ProjectLessonOverlayIoError> =>
  Effect.try({
    try: () => utf8DecoderStrictPreserveBom.decode(bytes),
    catch: (cause) =>
      new ProjectLessonOverlayIoError({
        message: "Lesson file contains invalid UTF-8 bytes.",
        targetPath,
        cause,
      }),
  });

const isWellFormedUtf16 = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

export const readProjectLessonFile = Effect.fn("ProjectLessonOverlay.readFile")(function* (
  targetPath: string,
  seed = false,
): Effect.fn.Return<ProjectLessonFileSnapshot, ProjectLessonOverlayIoError, FileSystem.FileSystem> {
  const bytesOrNull = yield* readOptionalFileBytes(targetPath);
  const raw = bytesOrNull === null ? "" : yield* decodeStrictUtf8(bytesOrNull, targetPath);
  return {
    path: targetPath,
    exists: bytesOrNull !== null,
    raw,
    contentHash: computeProjectLessonContentHash(bytesOrNull),
    document: parseLessonsDocument(raw, seed),
  };
});

type PrivateOverlayTarget = Pick<
  WriteProjectLessonOverlayInput,
  "overlayPath" | "stateDir" | "authorizedProjectId"
>;

export const readProjectLessonOverlay = Effect.fn("ProjectLessonOverlay.readOverlay")(function* (
  target: PrivateOverlayTarget,
) {
  return yield* readProjectLessonFile(yield* assertPrivateOverlayTarget(target), false);
});

export function projectVisibleLessons(
  seed: ProjectLessonFileSnapshot,
  overlay: ProjectLessonFileSnapshot,
  visible: (lesson: ParsedLesson, layer: "seed" | "overlay") => boolean = () => true,
) {
  const overlayById = new Map(overlay.document.lessons.map((lesson) => [lesson.entry.id, lesson]));
  const include = (lesson: ParsedLesson, layer: "seed" | "overlay") =>
    overlayById.get(lesson.entry.id)?.rawMetadata?.suppressed !== true && visible(lesson, layer);
  const visibleStored = overlay.document.lessons.filter((lesson) => include(lesson, "overlay"));
  const merged = mergeProjectLessons(
    seed.document.lessons.filter((lesson) => include(lesson, "seed")),
    visibleStored,
    (item) => item.entry.id,
    (item) => item.entry.text,
    (item) => item.rawMetadata?.status === "superseded" || item.rawMetadata?.status === "retired",
  );
  return {
    seed,
    overlay,
    stored: overlay.document,
    visibleStored,
    merged,
    lessons: merged.map((item) => item.entry),
  };
}

export const readProjectLessonsSnapshot = Effect.fn("ProjectLessonOverlay.readSnapshot")(
  function* (input: {
    readonly workspaceRoot: string;
    readonly seedPath?: string;
    readonly overlayPath: string | undefined;
    readonly stateDir: string;
    readonly authorizedProjectId: ProjectId;
  }) {
    const resolvedSeed = yield* resolveProjectLessonSeedPath(input.workspaceRoot, input.seedPath);
    const seed = yield* readProjectLessonFile(resolvedSeed.seedPath, true);
    const overlay: ProjectLessonFileSnapshot =
      input.overlayPath === undefined
        ? {
            path: undefined,
            exists: false,
            raw: "",
            contentHash: computeProjectLessonContentHash(null),
            document: parseLessonsDocument(""),
          }
        : yield* readProjectLessonOverlay({ ...input, overlayPath: input.overlayPath });
    return projectVisibleLessons(seed, overlay);
  },
);

const matchesExistingOverlayEntry = Effect.fn("ProjectLessonOverlay.matchesExistingEntry")(
  function* (parent: string, actual: string, expected: string) {
    const folded = foldCaseInsensitivePathSegment(actual);
    if (folded !== foldCaseInsensitivePathSegment(expected)) return false;
    if (!(yield* isDirectoryCaseInsensitive(parent, actual))) return false;
    // Following links can give two distinct entries the same inode. Require one directory entry.
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(parent).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectLessonOverlayIoError({
            message: "Failed to verify private lesson overlay directory entries.",
            targetPath: parent,
            cause,
          }),
      ),
    );
    if (entries.filter((name) => foldCaseInsensitivePathSegment(name) === folded).length !== 1) {
      return false;
    }
    const path = yield* Path.Path;
    const actualStat = yield* statFileIdentity(path.join(parent, actual));
    const expectedStat = yield* statFileIdentity(path.join(parent, expected));
    return sameFileIdentity(actualStat.identity, expectedStat.identity) === true;
  },
);

const assertPrivateOverlayTarget = Effect.fn("ProjectLessonOverlay.assertPrivateOverlayTarget")(
  function* (input: PrivateOverlayTarget) {
    const path = yield* Path.Path;
    const expectedOverlayPath = computeRegisteredProjectLessonOverlayPath(
      input.stateDir,
      input.authorizedProjectId,
      path,
    );
    const resolvedInput = yield* canonicalizeProjectLessonPathDetailed(input.overlayPath);
    const resolvedExpected = yield* canonicalizeProjectLessonPathDetailed(expectedOverlayPath);
    if (!areSameResolvedLessonPath(resolvedInput, resolvedExpected)) {
      return yield* new ProjectLessonOverlayAccessError({
        message: "Expected the registered private project lesson overlay.",
        targetPath: input.overlayPath,
      });
    }

    // Reject symlinks inside the private overlay tree that redirect access to a seed or external path.
    const realStateDirNode = yield* canonicalizeProjectLessonPathDetailed(input.stateDir);
    if (realStateDirNode.missingSuffix.length > 0) return expectedOverlayPath;

    const projectDigest = sha256Hex(input.authorizedProjectId);
    const checks: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      [expectedOverlayPath, ["project-lessons", "registered-v1", projectDigest, "lessons.md"]],
      [path.dirname(expectedOverlayPath), ["project-lessons", "registered-v1", projectDigest]],
      [path.dirname(path.dirname(expectedOverlayPath)), ["project-lessons", "registered-v1"]],
      [path.dirname(path.dirname(path.dirname(expectedOverlayPath))), ["project-lessons"]],
    ];
    for (const [candidate, expectedSegments] of checks) {
      const resolvedRealNode = yield* canonicalizeProjectLessonPathDetailed(candidate);
      if (resolvedRealNode.missingSuffix.length === 0) {
        const actualRelative = yield* resolveRelativeWithinRoot(realStateDirNode, resolvedRealNode);
        const actualSegments = actualRelative === undefined ? undefined : actualRelative.split("/");
        let matchesExpected = actualSegments?.length === expectedSegments.length;
        let parent = realStateDirNode.existingAncestor;
        for (const [index, segment] of (actualSegments ?? []).entries()) {
          const expected = expectedSegments[index];
          if (!matchesExpected || expected === undefined) break;
          if (segment !== expected) {
            matchesExpected = yield* matchesExistingOverlayEntry(parent, segment, expected);
            if (!matchesExpected) break;
          }
          parent = path.join(parent, segment);
        }
        if (!matchesExpected) {
          return yield* new ProjectLessonOverlayAccessError({
            message:
              "Private project lesson overlay path must not escape its registered directory.",
            targetPath: input.overlayPath,
          });
        }
      }
    }
    return expectedOverlayPath;
  },
);

const overlayPathChanged = (targetPath: string) =>
  new ProjectLessonOverlayAccessError({
    message: "Private project lesson overlay path changed before a filesystem operation.",
    targetPath,
  });

const inspectOverlayEntry = Effect.fn("ProjectLessonOverlay.inspectEntry")(function* (
  targetPath: string,
  expectedType: "File" | "Directory",
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(targetPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError(
      (cause) =>
        new ProjectLessonOverlayIoError({
          message: "Failed to inspect private project lesson overlay entry.",
          targetPath,
          cause,
        }),
    ),
  );
  if (info !== undefined && info.type !== expectedType)
    return yield* overlayPathChanged(targetPath);
  return info;
});

const assertVerifiedOverlayDirForOperation = Effect.fn("ProjectLessonOverlay.assertVerifiedDir")(
  function* (
    input: PrivateOverlayTarget,
    dir: string,
    verifiedDirIdentity: FileIdentity | undefined,
  ) {
    yield* assertPrivateOverlayTarget(input);
    const current = yield* statFileIdentity(dir);
    if (
      current.type !== "Directory" ||
      sameFileIdentity(current.identity, verifiedDirIdentity) !== true
    ) {
      return yield* overlayPathChanged(dir);
    }
  },
);

const prepareOverlayDirectory = Effect.fn("ProjectLessonOverlay.prepareDirectory")(function* (
  input: PrivateOverlayTarget,
  dir: string,
  create: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let parent = input.stateDir;
  let verified = yield* statFileIdentity(parent);
  for (const segment of [path.dirname(path.dirname(dir)), path.dirname(dir), dir]) {
    yield* assertVerifiedOverlayDirForOperation(input, parent, verified.identity);
    if (!(yield* inspectOverlayEntry(segment, "Directory"))) {
      if (!create) return undefined;
      yield* assertVerifiedOverlayDirForOperation(input, parent, verified.identity);
      yield* fs.makeDirectory(segment, { mode: 0o700 }).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
        Effect.mapError(
          (cause) =>
            new ProjectLessonOverlayIoError({
              message: "Failed to create private project lesson overlay directory.",
              targetPath: segment,
              cause,
            }),
        ),
      );
    }
    yield* assertVerifiedOverlayDirForOperation(input, parent, verified.identity);
    if (!(yield* inspectOverlayEntry(segment, "Directory")))
      return yield* overlayPathChanged(segment);
    verified = yield* statFileIdentity(segment);
    if (verified.type !== "Directory") return yield* overlayPathChanged(segment);
    parent = segment;
  }
  return verified;
});

const assertExistingOverlayValidForWrite = Effect.fn(
  "ProjectLessonOverlay.assertExistingOverlayValidForWrite",
)(function* (targetPath: string, expectedContentHash?: string) {
  const currentBytes = yield* readOptionalFileBytes(targetPath);
  if (currentBytes !== null) {
    yield* decodeStrictUtf8(currentBytes, targetPath);
  }
  if (expectedContentHash !== undefined) {
    const actualContentHash = computeProjectLessonContentHash(currentBytes);
    if (actualContentHash !== expectedContentHash) {
      return yield* new ProjectLessonOverlayConflictError({
        overlayPath: targetPath,
        expectedContentHash,
        actualContentHash,
        message: "Private project lesson overlay changed concurrently on disk.",
      });
    }
  }
});

const renameWithWindowsRetry = Effect.fn("ProjectLessonOverlay.renameWithWindowsRetry")(function* (
  tempPath: string,
  targetPath: string,
  validateTarget: Effect.Effect<void, ProjectLessonOverlayError, FileSystem.FileSystem | Path.Path>,
  validateTemp: Effect.Effect<void, ProjectLessonOverlayError, FileSystem.FileSystem | Path.Path>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  for (let attempt = 0; ; attempt++) {
    yield* validateTarget;
    yield* validateTemp;
    const result = yield* Effect.result(fileSystem.rename(tempPath, targetPath));
    if (Result.isSuccess(result)) return;
    if (
      platform !== "win32" ||
      attempt >= LOCKED_RENAME_RETRIES ||
      !isWindowsRenameLock(result.failure)
    ) {
      return yield* new ProjectLessonOverlayIoError({
        message: "Failed to replace private project lesson overlay.",
        targetPath,
        cause: result.failure,
      });
    }
    yield* Effect.sleep(LOCKED_RENAME_RETRY_DELAY);
  }
});

export interface WriteProjectLessonOverlayInput {
  readonly overlayPath: string;
  readonly stateDir: string;
  readonly authorizedProjectId: ProjectId;
  readonly content: string;
  readonly expectedContentHash?: string;
}

export interface WriteProjectLessonOverlayResult {
  readonly overlayPath: string;
  readonly exists: boolean;
  readonly contentHash: string;
}

// Callers must hold the shared overlay lock for target before invoking this helper.
const writeProjectLessonOverlayUnlocked = Effect.fn("ProjectLessonOverlay.writeUnlocked")(
  function* (
    input: WriteProjectLessonOverlayInput,
    heldLockKey: string,
    expectedSeed?: {
      readonly workspaceRoot: string;
      readonly path: string;
      readonly contentHash: string;
    },
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = yield* assertPrivateOverlayTarget(input);
    const currentLockKey = yield* resolveOverlayLockKey(target);
    if (currentLockKey !== heldLockKey) {
      return yield* new ProjectLessonOverlayAccessError({
        message: "Private project lesson overlay path changed concurrently before write.",
        targetPath: input.overlayPath,
      });
    }

    if (!isWellFormedUtf16(input.content)) {
      return yield* new ProjectLessonOverlayIoError({
        message: "Lesson content contains invalid Unicode surrogate code units.",
        targetPath: target,
      });
    }
    const serialized = input.content;
    const dir = path.dirname(target);
    const verified = yield* prepareOverlayDirectory(input, dir, serialized.length !== 0);
    const absent = {
      overlayPath: target,
      exists: false,
      contentHash: computeProjectLessonContentHash(null),
    };
    const validateSeed = Effect.gen(function* () {
      if (!expectedSeed) return;
      const current = yield* resolveProjectLessonSeedPath(expectedSeed.workspaceRoot);
      const actualContentHash = computeProjectLessonContentHash(
        yield* readOptionalFileBytes(current.seedPath),
      );
      if (
        actualContentHash !== expectedSeed.contentHash ||
        current.seedPath !== expectedSeed.path
      ) {
        return yield* new ProjectLessonOverlayConflictError({
          overlayPath: target,
          seedPath: expectedSeed.path,
          expectedContentHash: expectedSeed.contentHash,
          actualContentHash,
          message: "Project lesson seed changed concurrently on disk.",
        });
      }
    });
    if (!verified) {
      yield* validateSeed;
      if (
        input.expectedContentHash !== undefined &&
        input.expectedContentHash !== absent.contentHash
      ) {
        return yield* new ProjectLessonOverlayConflictError({
          overlayPath: target,
          expectedContentHash: input.expectedContentHash,
          actualContentHash: absent.contentHash,
          message: "Private project lesson overlay changed concurrently on disk.",
        });
      }
      return absent;
    }
    const validateDir = assertVerifiedOverlayDirForOperation(input, dir, verified.identity);
    const validateEntry = validateDir.pipe(Effect.andThen(inspectOverlayEntry(target, "File")));
    const validateTarget = validateEntry.pipe(
      Effect.andThen(assertExistingOverlayValidForWrite(target, input.expectedContentHash)),
      Effect.andThen(validateSeed),
    );
    const toIoError = (cause: unknown) =>
      new ProjectLessonOverlayIoError({
        message: "Failed to write private project lesson overlay.",
        targetPath: target,
        cause,
      });
    yield* validateTarget;
    if (serialized.length === 0) {
      yield* validateTarget;
      if (yield* validateEntry) {
        yield* fileSystem.remove(target, { force: true }).pipe(Effect.mapError(toIoError));
      }
      return absent;
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        const nonce = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
          Effect.provide(SecureRandom.layerWebCrypto),
        );
        const tempPath = path.join(dir, `.lessons.md.${nonce}.tmp`);
        let stagedFileIdentity: FileIdentity | undefined;
        const validateTemp = validateDir.pipe(
          Effect.andThen(inspectOverlayEntry(tempPath, "File")),
          Effect.flatMap((info) =>
            info && sameFileIdentity(extractFileIdentity(info), stagedFileIdentity) === true
              ? Effect.void
              : Effect.fail(overlayPathChanged(tempPath)),
          ),
        );
        yield* Effect.acquireRelease(Effect.void, (_, exit) =>
          Exit.isSuccess(exit) || stagedFileIdentity === undefined
            ? Effect.void
            : validateTemp.pipe(
                Effect.andThen(fileSystem.remove(tempPath, { force: true })),
                Effect.ignore,
              ),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* validateDir;
            const handle = yield* fileSystem
              .open(tempPath, { flag: "wx", mode: 0o600 })
              .pipe(Effect.mapError(toIoError));
            stagedFileIdentity = extractFileIdentity(
              yield* handle.stat.pipe(Effect.mapError(toIoError)),
            );
            if (stagedFileIdentity === undefined) return yield* overlayPathChanged(tempPath);
            yield* handle.writeAll(utf8Encoder.encode(serialized)).pipe(Effect.mapError(toIoError));
          }),
        );
        yield* renameWithWindowsRetry(tempPath, target, validateTarget, validateTemp);
      }),
    );
    return {
      overlayPath: target,
      exists: true,
      contentHash: computeProjectLessonContentHash(serialized),
    } satisfies WriteProjectLessonOverlayResult;
  },
);

export const writeProjectLessonOverlay = Effect.fn("ProjectLessonOverlay.write")(function* (
  input: WriteProjectLessonOverlayInput,
) {
  const target = computeRegisteredProjectLessonOverlayPath(
    input.stateDir,
    input.authorizedProjectId,
    yield* Path.Path,
  );
  const lockKey = yield* resolveOverlayLockKey(target);
  return yield* withOverlayLockKey(lockKey, writeProjectLessonOverlayUnlocked(input, lockKey));
});

export const withRegisteredProjectLessonOverlay = Effect.fn(
  "ProjectLessonOverlay.withRegisteredOverlay",
)(function* <A, E, R>(
  input: {
    readonly selectedRoot: string;
    readonly stateDir: string;
    readonly authorizedProjectId: ProjectId;
  },
  use: (access: {
    readonly snapshot: ProjectLessonsSnapshot;
    readonly refresh: Effect.Effect<
      ProjectLessonsSnapshot,
      ProjectLessonOverlayError,
      FileSystem.FileSystem | Path.Path
    >;
    readonly replace: (
      content: string,
    ) => Effect.Effect<
      WriteProjectLessonOverlayResult,
      ProjectLessonOverlayError,
      FileSystem.FileSystem | Path.Path
    >;
  }) => Effect.Effect<A, E, R>,
) {
  const target = yield* resolveRegisteredProjectLessonOverlay(input);
  if (target === undefined) {
    return yield* new ProjectLessonOverlayAccessError({
      message: "Lesson writes require an exact, uniquely registered project root.",
      targetPath: input.selectedRoot,
    });
  }
  const key = yield* resolveOverlayLockKey(target.overlayPath);
  return yield* withOverlayLockKey(
    key,
    Effect.gen(function* () {
      const current = yield* resolveRegisteredProjectLessonOverlay(input);
      if (
        current?.overlayPath !== target.overlayPath ||
        current.workspaceRoot !== target.workspaceRoot ||
        (yield* resolveOverlayLockKey(target.overlayPath)) !== key
      ) {
        return yield* overlayPathChanged(target.overlayPath);
      }
      const refresh = readProjectLessonsSnapshot({
        ...input,
        workspaceRoot: current.workspaceRoot,
        overlayPath: current.overlayPath,
      });
      const snapshot = yield* refresh;
      return yield* use({
        snapshot,
        refresh,
        replace: (content) =>
          writeProjectLessonOverlayUnlocked(
            {
              ...input,
              overlayPath: current.overlayPath,
              expectedContentHash: snapshot.overlay.contentHash,
              content,
            },
            key,
            snapshot.seed.path === undefined
              ? undefined
              : {
                  workspaceRoot: current.workspaceRoot,
                  path: snapshot.seed.path,
                  contentHash: snapshot.seed.contentHash,
                },
          ),
      });
    }),
  );
});

export const mutateProjectLessonOverlay = Effect.fn("ProjectLessonOverlay.mutate")(function* <
  A,
  E,
  R,
  EBefore = never,
  RBefore = never,
>(input: {
  readonly selectedRoot: string;
  readonly stateDir: string;
  readonly authorizedProjectId: ProjectId;
  readonly seedWorkspaceRoot?: string;
  readonly seedPath?: string;
  readonly expectedContentHash?: string;
  readonly beforeRead?: (ctx: {
    readonly target: ResolvedProjectLessonOverlayTarget;
  }) => Effect.Effect<void, EBefore, RBefore>;
  readonly mutate: (ctx: {
    readonly target: ResolvedProjectLessonOverlayTarget;
    readonly snapshot: ProjectLessonsSnapshot;
  }) => Effect.Effect<{ readonly content: string | null; readonly result: A }, E, R>;
}) {
  const initialTarget = yield* resolveRegisteredProjectLessonOverlay({
    selectedRoot: input.selectedRoot,
    stateDir: input.stateDir,
    authorizedProjectId: input.authorizedProjectId,
    ...(input.seedWorkspaceRoot !== undefined
      ? { seedWorkspaceRoot: input.seedWorkspaceRoot }
      : {}),
  });
  if (initialTarget === undefined) {
    return yield* new ProjectLessonOverlayAccessError({
      message:
        "Lesson writes require the calling project's exact, uniquely registered workspace root.",
      targetPath: input.selectedRoot,
    });
  }
  const lockKey = yield* resolveOverlayLockKey(initialTarget.overlayPath);

  return yield* withOverlayLockKey(
    lockKey,
    Effect.gen(function* () {
      const currentTarget = yield* resolveRegisteredProjectLessonOverlay({
        selectedRoot: input.selectedRoot,
        stateDir: input.stateDir,
        authorizedProjectId: input.authorizedProjectId,
        ...(input.seedWorkspaceRoot !== undefined
          ? { seedWorkspaceRoot: input.seedWorkspaceRoot }
          : {}),
      });
      if (
        currentTarget === undefined ||
        currentTarget.overlayPath !== initialTarget.overlayPath ||
        currentTarget.workspaceRoot !== initialTarget.workspaceRoot
      ) {
        return yield* new ProjectLessonOverlayAccessError({
          message:
            "Lesson writes require the calling project's exact, uniquely registered workspace root.",
          targetPath: input.selectedRoot,
        });
      }
      const currentLockKey = yield* resolveOverlayLockKey(currentTarget.overlayPath);
      if (currentLockKey !== lockKey) {
        return yield* new ProjectLessonOverlayAccessError({
          message: "Private project lesson overlay path changed concurrently before mutation.",
          targetPath: currentTarget.overlayPath,
        });
      }

      if (input.beforeRead !== undefined) {
        yield* input.beforeRead({ target: currentTarget });
      }

      const seedWorkspaceRoot = input.seedWorkspaceRoot ?? currentTarget.workspaceRoot;

      for (let attempt = 0; ; attempt++) {
        const snapshot = yield* readProjectLessonsSnapshot({
          workspaceRoot: seedWorkspaceRoot,
          stateDir: input.stateDir,
          authorizedProjectId: input.authorizedProjectId,
          ...(input.seedPath !== undefined ? { seedPath: input.seedPath } : {}),
          overlayPath: currentTarget.overlayPath,
        });
        if (
          input.expectedContentHash !== undefined &&
          snapshot.overlay.contentHash !== input.expectedContentHash
        ) {
          return yield* new ProjectLessonOverlayConflictError({
            overlayPath: currentTarget.overlayPath,
            expectedContentHash: input.expectedContentHash,
            actualContentHash: snapshot.overlay.contentHash,
            message: "Private project lesson overlay changed before mutation.",
          });
        }

        yield* yield* LessonMutationGate;

        const outcome = yield* input.mutate({ target: currentTarget, snapshot });
        if (outcome.content === null) {
          return {
            result: outcome.result,
            overlayPath: currentTarget.overlayPath,
            exists: snapshot.overlay.exists,
            contentHash: snapshot.overlay.contentHash,
          };
        }

        const written = yield* Effect.result(
          writeProjectLessonOverlayUnlocked(
            {
              overlayPath: currentTarget.overlayPath,
              stateDir: input.stateDir,
              authorizedProjectId: input.authorizedProjectId,
              expectedContentHash: snapshot.overlay.contentHash,
              content: outcome.content,
            },
            lockKey,
            snapshot.seed.path === undefined
              ? undefined
              : {
                  workspaceRoot: seedWorkspaceRoot,
                  path: snapshot.seed.path,
                  contentHash: snapshot.seed.contentHash,
                },
          ),
        );
        if (Result.isFailure(written)) {
          const error = written.failure;
          if (
            error._tag === "ProjectLessonOverlayConflictError" &&
            error.seedPath !== undefined &&
            input.expectedContentHash === undefined &&
            attempt < 2
          )
            continue;
          return yield* error;
        }
        return { result: outcome.result, ...written.success };
      }
    }),
  );
});
