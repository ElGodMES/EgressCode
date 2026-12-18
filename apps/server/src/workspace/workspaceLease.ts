import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    leases.set(cwd, lease);
    lease.users++;
    return lease.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lease.users--;
          if (lease.users === 0) leases.delete(cwd);
        }),
      ),
    );
  });

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly cwds: ReadonlyArray<string>;
  readonly exclusive: boolean;
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const overlaps = (path: Path.Path, a: string, b: string) =>
  contains(path, a, b) || contains(path, b, a);

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  (a.exclusive || b.exclusive) &&
  a.cwds.some((aCwd) => b.cwds.some((bCwd) => overlaps(path, aCwd, bCwd)));

const reserve = (path: Path.Path, reservation: Reservation): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        return Deferred.await(reservationReleased).pipe(Effect.andThen(reserve(path, reservation)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

const hasMissingErrno = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return false;
  const code = "code" in value ? value.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
};

const isMissingPathCause = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  if ("cause" in error && hasMissingErrno(error.cause)) return true;
  if ("reason" in error && typeof error.reason === "object" && error.reason !== null) {
    if ("cause" in error.reason && hasMissingErrno(error.reason.cause)) return true;
  }
  return false;
};

const canonicalizeResolved = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string, PlatformError.PlatformError> => {
  const onMissing = () => {
    const parent = path.dirname(target);
    // Stop when dirname no longer strictly ascends (for example Effect Path.layer
    // returning "." from a Windows process.cwd() path on missing ancestors).
    return parent === target || parent === "." || parent.length >= target.length
      ? Effect.succeed(target)
      : canonicalizeResolved(fileSystem, path, parent).pipe(
          Effect.map((ancestorReal) => path.join(ancestorReal, path.basename(target))),
        );
  };
  return fileSystem
    .realPath(target)
    .pipe(
      Effect.catchReason("PlatformError", "NotFound", onMissing),
      Effect.catchIf(isMissingPathCause, onMissing),
    );
};

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string, PlatformError.PlatformError> =>
  canonicalizeResolved(fileSystem, path, path.resolve(target));

const canonicalizeOrFallback = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> => {
  const resolved = path.resolve(target);
  return canonicalizeResolved(fileSystem, path, resolved).pipe(
    Effect.orElseSucceed(() => resolved),
  );
};

const acquireWorkspaceReservation = <A, E, R>(
  path: Path.Path,
  exclusive: boolean,
  canonicalCwds: ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const reservation: Reservation = { cwds: [...new Set(canonicalCwds)], exclusive };
  return reserve(path, reservation).pipe(
    Effect.andThen(effect),
    Effect.ensuring(release(reservation)),
  );
};

const withStrictWorkspaceReservation =
  (exclusive: boolean) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwds: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | PlatformError.PlatformError, R> =>
    Effect.forEach(cwds, (cwd) => canonicalize(fileSystem, path, cwd)).pipe(
      Effect.flatMap((canonicalCwds) =>
        acquireWorkspaceReservation(path, exclusive, canonicalCwds, effect),
      ),
    );

const withReservation =
  (exclusive: boolean) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    canonicalizeOrFallback(fileSystem, path, cwd).pipe(
      Effect.flatMap((canonicalCwd) =>
        acquireWorkspaceReservation(path, exclusive, [canonicalCwd], effect),
      ),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation(true);

/** Waits out overlapping restores and removals; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation(false);

/** Exclusive over every overlapping workspace while a manual worktree removal runs. */
export const withWorktreeRemovalReservation = withReservation(true);

/** Waits out overlapping exclusive reservations while admitting a terminal across its paths. */
export const withTerminalOpenReservation = withStrictWorkspaceReservation(false);
