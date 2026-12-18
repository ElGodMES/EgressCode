import {
  GitCommandError,
  OrchestrationV2ProviderSessionJson,
  type TerminalSummary,
  type VcsRemoveWorktreeInput,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import type * as TerminalManager from "../terminal/Manager.ts";
import { withWorkspaceLease, withWorktreeRemovalReservation } from "../workspace/workspaceLease.ts";

const MANUAL_WORKTREE_REMOVAL_OPERATION = "WebSocket.vcsRemoveWorktree";
const MAX_REPORTED_OCCUPANTS = 5;

const decodeProviderSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);

export interface ManualWorktreeRemovalDeps {
  readonly sql: SqlClient.SqlClient;
  readonly providerSessions: Pick<ProviderSessionManager.ProviderSessionManagerV2Shape, "isLive">;
  readonly terminalManager: Pick<TerminalManager.TerminalManager["Service"], "subscribeMetadata">;
  readonly removeWorktree: (input: VcsRemoveWorktreeInput) => Effect.Effect<void, GitCommandError>;
}

const removalError = (
  input: VcsRemoveWorktreeInput,
  detail: string,
  cause?: unknown,
): GitCommandError =>
  new GitCommandError({
    operation: MANUAL_WORKTREE_REMOVAL_OPERATION,
    command: "git worktree remove",
    cwd: input.cwd,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const failClosed = <A, E>(
  input: VcsRemoveWorktreeInput,
  detail: string,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, GitCommandError> =>
  effect.pipe(
    Effect.mapError((cause) => removalError(input, detail, cause)),
    Effect.catchDefect((cause) => Effect.fail(removalError(input, detail, cause))),
  );

const formatOccupiedDetail = (occupants: ReadonlyArray<string>): string => {
  const shown = occupants.slice(0, MAX_REPORTED_OCCUPANTS).join("; ");
  const remaining = occupants.length - MAX_REPORTED_OCCUPANTS;
  const suffix = remaining > 0 ? `; and ${remaining} more` : "";
  return `Cannot remove worktree: occupied by ${shown}${suffix}.`;
};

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

export const removeManualWorktree = Effect.fn(MANUAL_WORKTREE_REMOVAL_OPERATION)(function* (
  input: VcsRemoveWorktreeInput,
  deps: ManualWorktreeRemovalDeps,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;

  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  const resolveNearestRealPath = (
    target: string,
  ): Effect.Effect<string, PlatformError.PlatformError> => {
    const onMissing = () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : resolveNearestRealPath(parent).pipe(
            Effect.map((ancestorReal) => path.join(ancestorReal, path.basename(target))),
          );
    };
    return fs
      .realPath(target)
      .pipe(
        Effect.catchReason("PlatformError", "NotFound", onMissing),
        Effect.catchIf(isMissingPathCause, onMissing),
      );
  };
  const canonicalize = (target: string) => {
    const resolved = path.resolve(target);
    const onMissing = () => {
      const parent = path.dirname(resolved);
      return (
        parent === resolved
          ? Effect.succeed(resolved)
          : resolveNearestRealPath(parent).pipe(
              Effect.map((ancestorReal) => path.join(ancestorReal, path.basename(resolved))),
            )
      ).pipe(Effect.map((real) => ({ resolved, real, exists: false as const })));
    };
    return fs.realPath(resolved).pipe(
      Effect.map((real) => ({ resolved, real, exists: true as const })),
      Effect.catchReason("PlatformError", "NotFound", onMissing),
      Effect.catchIf(isMissingPathCause, onMissing),
    );
  };

  // Match GitVcsDriverCore.removeWorktree so relative paths resolve against input.cwd.
  const resolvedTarget = path.resolve(input.cwd, input.path);
  const initial = yield* failClosed(
    input,
    "Cannot remove worktree: failed to resolve the target path.",
    canonicalize(resolvedTarget),
  );
  // Workspace leases use realPath's exact spelling, including case on Windows.
  const leaseKey = initial.real;

  yield* withWorktreeRemovalReservation(
    fs,
    path,
    leaseKey,
    withWorkspaceLease(
      leaseKey,
      Effect.gen(function* () {
        const current = yield* failClosed(
          input,
          "Cannot remove worktree: failed to resolve the target path.",
          canonicalize(resolvedTarget),
        );
        if (current.exists !== initial.exists || current.real !== initial.real) {
          return yield* removalError(
            input,
            "Cannot remove worktree: target path changed before removal.",
          );
        }

        const targetKeys = [...new Set([pathKey(current.resolved), pathKey(current.real)])];
        const occupies = Effect.fnUntraced(function* (candidate: string) {
          const canonical = yield* canonicalize(candidate);
          const candidateKeys = [
            ...new Set([pathKey(canonical.resolved), pathKey(canonical.real)]),
          ];
          return targetKeys.some((targetKey) =>
            candidateKeys.some(
              (candidateKey) => candidateKey === targetKey || inside(targetKey, candidateKey),
            ),
          );
        });

        const occupants: string[] = [];

        const activeThreads = yield* failClosed(
          input,
          "Cannot remove worktree: failed to verify active threads.",
          deps.sql<{
            readonly thread_id: string;
            readonly worktree_path: unknown;
            readonly project_root: unknown;
          }>`
          SELECT
            t.thread_id,
            json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
            p.workspace_root AS project_root
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NULL
            AND t.archived_at IS NULL
        `.pipe(NodeSqliteClient.readOnly),
        );
        for (const thread of activeThreads) {
          let candidatePath: string;
          if (typeof thread.worktree_path === "string" && thread.worktree_path.length > 0) {
            candidatePath = thread.worktree_path;
          } else if (thread.worktree_path === null) {
            if (typeof thread.project_root !== "string" || thread.project_root.length === 0) {
              return yield* removalError(
                input,
                `Cannot remove worktree: failed to resolve project root for active thread ${thread.thread_id}.`,
              );
            }
            candidatePath = thread.project_root;
          } else {
            return yield* removalError(
              input,
              `Cannot remove worktree: invalid worktree path for active thread ${thread.thread_id}.`,
            );
          }
          const matched = yield* failClosed(
            input,
            "Cannot remove worktree: failed to resolve an active thread worktree path.",
            occupies(candidatePath),
          );
          if (matched) occupants.push(`active thread ${thread.thread_id}`);
        }

        const sessionRows = yield* failClosed(
          input,
          "Cannot remove worktree: failed to verify active provider sessions.",
          deps.sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_provider_sessions
          WHERE status != 'stopped'
        `.pipe(NodeSqliteClient.readOnly),
        );
        const sessions = yield* failClosed(
          input,
          "Cannot remove worktree: failed to decode active provider session data.",
          Effect.forEach(sessionRows, (row) => decodeProviderSession(row.payload_json)),
        );
        for (const session of sessions) {
          const matched = yield* failClosed(
            input,
            "Cannot remove worktree: failed to resolve a provider session path.",
            occupies(session.cwd),
          );
          if (!matched) continue;
          const live = yield* failClosed(
            input,
            "Cannot remove worktree: failed to verify provider session liveness.",
            deps.providerSessions.isLive(session.id),
          );
          if (live) occupants.push(`active provider session ${session.id}`);
        }

        const terminals = yield* failClosed(
          input,
          "Cannot remove worktree: failed to verify open terminals.",
          Effect.gen(function* () {
            let sawSnapshot = false;
            const byKey = new Map<string, TerminalSummary>();
            yield* Effect.acquireUseRelease(
              deps.terminalManager.subscribeMetadata((event) =>
                Effect.sync(() => {
                  if (event.type === "snapshot") {
                    sawSnapshot = true;
                    byKey.clear();
                    for (const terminal of event.terminals) {
                      byKey.set(`${terminal.threadId}\0${terminal.terminalId}`, terminal);
                    }
                  } else if (event.type === "upsert") {
                    byKey.set(
                      `${event.terminal.threadId}\0${event.terminal.terminalId}`,
                      event.terminal,
                    );
                  } else {
                    byKey.delete(`${event.threadId}\0${event.terminalId}`);
                  }
                }),
              ),
              () => Effect.void,
              (unsubscribe) => Effect.sync(unsubscribe),
            );
            if (!sawSnapshot) {
              return null;
            }
            return [...byKey.values()];
          }),
        );
        if (terminals === null) {
          return yield* removalError(
            input,
            "Cannot remove worktree: terminal metadata snapshot was unavailable.",
          );
        }
        for (const terminal of terminals) {
          if (terminal.status !== "starting" && terminal.status !== "running") continue;
          const matchesWorktree =
            terminal.worktreePath !== null &&
            (yield* failClosed(
              input,
              "Cannot remove worktree: failed to resolve a terminal worktree path.",
              occupies(terminal.worktreePath),
            ));
          const matchesCwd =
            !matchesWorktree &&
            (yield* failClosed(
              input,
              "Cannot remove worktree: failed to resolve a terminal working directory.",
              occupies(terminal.cwd),
            ));
          if (matchesWorktree || matchesCwd) {
            occupants.push(`open terminal ${terminal.terminalId} (thread ${terminal.threadId})`);
          }
        }

        if (occupants.length > 0) {
          return yield* removalError(input, formatOccupiedDetail(occupants));
        }

        yield* deps.removeWorktree(input);
      }),
    ),
  );
});
