import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Windows junctions can be created without symlink privileges.
import * as NodeFSP from "node:fs/promises";
import { describe, expect, it } from "@effect/vitest";
import {
  GitCommandError,
  ProviderInstanceId,
  ProviderSessionId,
  type OrchestrationV2ProviderSessionJson,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
  type VcsRemoveWorktreeInput,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { withTerminalOpenReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { removeManualWorktree } from "./ManualWorktreeRemoval.ts";

const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const isGitCommandError = Schema.is(GitCommandError);
const findGitCommandError = <A, E>(exit: Exit.Exit<A, E>): GitCommandError | undefined =>
  Exit.isFailure(exit)
    ? exit.cause.reasons
        .map((reason) => (reason._tag === "Fail" ? reason.error : null))
        .find(isGitCommandError)
    : undefined;

const makeSessionJson = (
  id: string,
  cwd: string,
  status: OrchestrationV2ProviderSessionJson["status"] = "running",
): string =>
  JSON.stringify({
    id,
    driver: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    status,
    cwd,
    model: null,
    capabilities: CodexProviderCapabilitiesV2,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastError: null,
  } satisfies typeof OrchestrationV2ProviderSessionJson.Encoded);

const makeTerminal = (overrides: Partial<TerminalSummary> & { cwd: string }): TerminalSummary => ({
  threadId: "thread-term",
  terminalId: "term-1",
  worktreePath: null,
  status: "running",
  pid: 1234,
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess: false,
  label: "shell",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const insertSessionRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly cwd: string;
    readonly status?: OrchestrationV2ProviderSessionJson["status"];
    readonly payloadJson?: string;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_provider_sessions (
      provider_session_id,
      thread_id,
      provider,
      status,
      model,
      updated_at,
      payload_json
    ) VALUES (
      ${input.id},
      ${null},
      ${"codex"},
      ${input.status ?? "running"},
      ${null},
      ${"2026-01-01T00:00:00.000Z"},
      ${input.payloadJson ?? makeSessionJson(input.id, input.cwd, input.status ?? "running")}
    )
  `;

const insertProjectRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly workspaceRoot: string;
    readonly deletedAt?: string | null;
  },
) =>
  sql`
    INSERT INTO projection_projects (
      project_id,
      title,
      has_custom_title,
      workspace_root,
      default_model_selection_json,
      default_thread_env_mode,
      auto_pull,
      favicon_path,
      project_icon_json,
      scripts_json,
      pinned_at,
      archived_at,
      created_at,
      updated_at,
      deleted_at
    ) VALUES (
      ${input.id},
      ${"Test project"},
      ${0},
      ${input.workspaceRoot},
      ${null},
      ${"local"},
      ${0},
      ${null},
      ${null},
      ${"[]"},
      ${null},
      ${null},
      ${"2026-01-01T00:00:00.000Z"},
      ${"2026-01-01T00:00:00.000Z"},
      ${input.deletedAt ?? null}
    )
  `;

const insertThreadRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly projectId?: string;
    readonly worktreePath: string | null;
    readonly archivedAt?: string | null;
    readonly deletedAt?: string | null;
    readonly payloadJson?: string;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      title,
      default_provider,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    ) VALUES (
      ${input.id},
      ${input.projectId ?? "proj-1"},
      ${"Test thread"},
      ${"codex"},
      ${"full-access"},
      ${"default"},
      ${null},
      ${"2026-01-01T00:00:00.000Z"},
      ${"2026-01-01T00:00:00.000Z"},
      ${input.archivedAt ?? null},
      ${input.deletedAt ?? null},
      ${input.payloadJson ?? JSON.stringify({ worktreePath: input.worktreePath })}
    )
  `;

const makeTerminalManager = (
  events: ReadonlyArray<TerminalMetadataStreamEvent>,
  unsubscribe = () => {},
) => ({
  subscribeMetadata: (listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      for (const event of events) {
        yield* listener(event);
      }
      return unsubscribe;
    }),
});

const memoryDbLayer = Sqlite.layerMemory;

const withMemoryDb = <A, E, R>(effect: Effect.Effect<A, E, R | SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(memoryDbLayer));

class TestSymlinkError extends Schema.TaggedError<TestSymlinkError>()("TestSymlinkError", {
  cause: Schema.Defect(),
}) {}

const makeLink = (target: string, linkPath: string) =>
  Effect.gen(function* () {
    const isWindows = yield* HostProcess.isWindows;
    yield* Effect.tryPromise({
      try: () => NodeFSP.symlink(target, linkPath, isWindows ? "junction" : "dir"),
      catch: (cause) => new TestSymlinkError({ cause }),
    });
  });

const makeWorktreeDirs = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-manual-wt-" });
  const repoDir = path.join(root, "repo");
  const worktreeDir = path.join(root, "wt-a");
  yield* fs.makeDirectory(repoDir, { recursive: true });
  yield* fs.makeDirectory(worktreeDir, { recursive: true });
  return { root, repoDir, worktreeDir, path, fs };
});

describe("ManualWorktreeRemoval", () => {
  it.layer(baseLayer)("occupancy guards", (it) => {
    it.effect.each([
      { name: "normal removal", force: false },
      { name: "forced removal", force: true },
    ])("blocks active thread occupant during $name", ({ force }) =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertThreadRow(sql, {
            id: "thread-active-1",
            worktreePath: worktreeDir,
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-active-1");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("blocks live provider session occupant even with force and identifies it", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const sessionId = ProviderSessionId.make("sess-live-1");

          yield* insertSessionRow(sql, { id: sessionId, cwd: worktreeDir, status: "running" });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: (id) => Effect.succeed(id === sessionId) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain(sessionId);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("allows removal when a non-stopped provider session is no longer live", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertSessionRow(sql, { id: "sess-stale-1", cwd: worktreeDir, status: "ready" });

          yield* removeManualWorktree(
            { cwd: repoDir, path: worktreeDir },
            {
              sql,
              providerSessions: { isLive: () => Effect.succeed(false) },
              terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
              removeWorktree,
            },
          );

          expect(removeWorktree).toHaveBeenCalledTimes(1);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect.each([
      {
        name: "running terminal via worktreePath",
        status: "running" as const,
        via: "worktreePath" as const,
      },
      {
        name: "starting terminal via cwd",
        status: "starting" as const,
        via: "cwd" as const,
      },
    ])("blocks open $name even with force", ({ status, via }) =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir, root } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const unsubscribe = vi.fn(() => {});

          const terminal = makeTerminal({
            threadId: "thread-term-1",
            terminalId: "term-open-1",
            status,
            cwd: via === "cwd" ? worktreeDir : root,
            worktreePath: via === "worktreePath" ? worktreeDir : null,
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager(
                  [{ type: "snapshot", terminals: [terminal] }],
                  unsubscribe,
                ),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("term-open-1");
          expect(error?.detail).toContain("thread-term-1");
          expect(unsubscribe).toHaveBeenCalledTimes(1);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("applies buffered terminal upsert and remove events and unsubscribes", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const unsubscribe = vi.fn(() => {});

          const terminal = makeTerminal({
            threadId: "thread-buf",
            terminalId: "term-buf",
            cwd: worktreeDir,
          });

          yield* removeManualWorktree(
            { cwd: repoDir, path: worktreeDir },
            {
              sql,
              providerSessions: { isLive: () => Effect.succeed(false) },
              terminalManager: makeTerminalManager(
                [
                  { type: "snapshot", terminals: [] },
                  { type: "upsert", terminal },
                  { type: "remove", threadId: "thread-buf", terminalId: "term-buf" },
                ],
                unsubscribe,
              ),
              removeWorktree,
            },
          );
          expect(removeWorktree).toHaveBeenCalledTimes(1);
          expect(unsubscribe).toHaveBeenCalledTimes(1);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("allows removal when only exited or error terminals reference target", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* removeManualWorktree(
            { cwd: repoDir, path: worktreeDir },
            {
              sql,
              providerSessions: { isLive: () => Effect.succeed(false) },
              terminalManager: makeTerminalManager([
                {
                  type: "snapshot",
                  terminals: [
                    makeTerminal({ terminalId: "t1", status: "exited", cwd: worktreeDir }),
                    makeTerminal({ terminalId: "t2", status: "error", cwd: worktreeDir }),
                  ],
                },
              ]),
              removeWorktree,
            },
          );

          expect(removeWorktree).toHaveBeenCalledTimes(1);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("matches relative paths, symlink aliases, and nested occupants", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { root, repoDir, worktreeDir, path, fs } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const linkPath = path.join(root, "wt-alias");
          const nestedDir = path.join(worktreeDir, "packages", "app");
          yield* fs.makeDirectory(nestedDir, { recursive: true });
          yield* makeLink(worktreeDir, linkPath);

          yield* insertThreadRow(sql, {
            id: "thread-nested-alias",
            worktreePath: path.join(linkPath, "packages", "app"),
          });

          const relativeTarget = path.join("..", "wt-a") + path.sep;
          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: relativeTarget, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-nested-alias");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect(
      "allows removing a linked worktree when an active thread uses its parent repo root",
      () =>
        withMemoryDb(
          Effect.gen(function* () {
            const { repoDir, path, fs } = yield* makeWorktreeDirs;
            const nestedWorktree = path.join(repoDir, ".worktrees", "wt-child");
            yield* fs.makeDirectory(nestedWorktree, { recursive: true });
            const sql = yield* SqlClient.SqlClient;
            const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

            yield* insertThreadRow(sql, {
              id: "thread-parent",
              worktreePath: repoDir,
            });

            yield* removeManualWorktree(
              { cwd: repoDir, path: nestedWorktree },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            );

            expect(removeWorktree).toHaveBeenCalledTimes(1);
          }).pipe(Effect.scoped),
        ),
    );

    it.effect("allows removal when only archived or deleted threads reference target", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertThreadRow(sql, {
            id: "thread-archived",
            worktreePath: worktreeDir,
            archivedAt: "2026-01-02T00:00:00.000Z",
          });
          yield* insertThreadRow(sql, {
            id: "thread-deleted",
            worktreePath: worktreeDir,
            deletedAt: "2026-01-03T00:00:00.000Z",
          });

          const input: VcsRemoveWorktreeInput = { cwd: repoDir, path: worktreeDir, force: false };
          yield* removeManualWorktree(input, {
            sql,
            providerSessions: { isLive: () => Effect.succeed(false) },
            terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
            removeWorktree,
          });

          expect(removeWorktree).toHaveBeenCalledWith(input);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("folds Windows path casing when matching occupants", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertThreadRow(sql, {
            id: "thread-win-case",
            worktreePath: "C:\\Repo\\Worktrees\\WT-Alpha",
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: "c:\\repo\\main", path: "..\\worktrees\\wt-alpha", force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provide(NodePath.layerWin32),
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.makeNoop({
                  realPath: (target) => Effect.succeed(target),
                }),
              ),
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-win-case");
          expect(removeWorktree).not.toHaveBeenCalled();
        }),
      ),
    );

    it.effect("propagates git errors from removeWorktree unchanged", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const gitError = new GitCommandError({
            operation: "GitVcsDriver.removeWorktree",
            command: "git worktree remove",
            cwd: repoDir,
            exitCode: 128,
            detail: "fatal: contains modified or untracked files",
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree: () => Effect.fail(gitError),
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error).toBe(gitError);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("passes missing target paths through when no occupant matches stored spelling", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, path } = yield* makeWorktreeDirs;
          const missingPath = path.join(repoDir, "..", "already-removed");
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* removeManualWorktree(
            { cwd: repoDir, path: missingPath },
            {
              sql,
              providerSessions: { isLive: () => Effect.succeed(false) },
              terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
              removeWorktree,
            },
          );

          expect(removeWorktree).toHaveBeenCalledTimes(1);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when thread occupancy read fails", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const failingSql = Object.assign(
            () =>
              Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: new Error("sqlite busy") }),
                }),
              ),
            {} as SqlClient.SqlClient,
          );

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql: failingSql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when provider session payload is corrupt", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertSessionRow(sql, {
            id: "sess-corrupt",
            cwd: worktreeDir,
            status: "running",
            payloadJson: "{not-json",
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when provider session liveness check dies", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertSessionRow(sql, { id: "sess-boom", cwd: worktreeDir, status: "running" });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql,
                providerSessions: { isLive: () => Effect.die(new Error("boom")) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when terminal snapshot is unavailable or dies", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          const noSnapshot = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([]),
                removeWorktree,
              },
            ),
          );
          const died = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: {
                  subscribeMetadata: () => Effect.die(new Error("terminal crash")),
                },
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(noSnapshot)).toBe(true);
          expect(Exit.isFailure(died)).toBe(true);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when realPath fails with non-missing error", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.makeNoop({
                  realPath: (target) =>
                    Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "realPath",
                        pathOrDescriptor: target,
                        description: "permission denied",
                      }),
                    ),
                }),
              ),
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("waits for workspace lease and sees occupant created while waiting", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir, fs } = yield* makeWorktreeDirs;
          const physicalPath = yield* fs.realPath(worktreeDir);
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const leaseAcquired = yield* Deferred.make<void>();
          const releaseLease = yield* Deferred.make<void>();

          const holder = yield* withWorkspaceLease(
            physicalPath,
            Effect.gen(function* () {
              yield* Deferred.succeed(leaseAcquired, undefined);
              yield* Deferred.await(releaseLease);
              yield* insertThreadRow(sql, {
                id: "thread-during-lease",
                worktreePath: worktreeDir,
              });
            }),
          ).pipe(Effect.forkChild({ startImmediately: true }));

          yield* Deferred.await(leaseAcquired);

          const removalFiber = yield* removeManualWorktree(
            { cwd: repoDir, path: worktreeDir, force: true },
            {
              sql,
              providerSessions: { isLive: () => Effect.succeed(false) },
              terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
              removeWorktree,
            },
          ).pipe(Effect.forkChild({ startImmediately: true }));

          yield* Deferred.succeed(releaseLease, undefined);
          yield* Fiber.join(holder);
          const exit = yield* Fiber.await(removalFiber);

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-during-lease");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when target path changes before removal under the lease", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir, path } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          let calls = 0;

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.makeNoop({
                  realPath: (target) => {
                    calls += 1;
                    return Effect.succeed(
                      calls === 1 ? target : path.join(path.dirname(target), "retargeted"),
                    );
                  },
                }),
              ),
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("changed before removal");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("blocks active thread with null worktreePath using project root", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertProjectRow(sql, {
            id: "proj-null-wt",
            workspaceRoot: repoDir,
          });
          yield* insertThreadRow(sql, {
            id: "thread-null-wt",
            projectId: "proj-null-wt",
            worktreePath: null,
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: repoDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-null-wt");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("blocks active thread with null worktreePath on soft-deleted project", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertProjectRow(sql, {
            id: "proj-soft-deleted",
            workspaceRoot: repoDir,
            deletedAt: "2026-01-02T00:00:00.000Z",
          });
          yield* insertThreadRow(sql, {
            id: "thread-soft-deleted-proj",
            projectId: "proj-soft-deleted",
            worktreePath: null,
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: repoDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-soft-deleted-proj");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when active thread with null worktreePath has missing project", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertThreadRow(sql, {
            id: "thread-missing-proj",
            projectId: "proj-does-not-exist",
            worktreePath: null,
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-missing-proj");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("blocks alias missing nested thread occupant via nearest existing ancestor", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { root, repoDir, worktreeDir, path } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const linkPath = path.join(root, "wt-alias");
          yield* makeLink(worktreeDir, linkPath);

          yield* insertThreadRow(sql, {
            id: "thread-missing-nested-alias",
            worktreePath: path.join(linkPath, "missing", "nested"),
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-missing-nested-alias");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("blocks alias missing nested terminal occupant via nearest existing ancestor", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { root, repoDir, worktreeDir, path } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const linkPath = path.join(root, "wt-alias");
          yield* makeLink(worktreeDir, linkPath);

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([
                  {
                    type: "snapshot",
                    terminals: [
                      makeTerminal({
                        terminalId: "term-missing-nested-alias",
                        cwd: path.join(linkPath, "missing", "nested"),
                        status: "running",
                      }),
                    ],
                  },
                ]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("term-missing-nested-alias");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("blocks active thread with missing worktreePath key using project root", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertProjectRow(sql, {
            id: "proj-missing-key",
            workspaceRoot: repoDir,
          });
          yield* insertThreadRow(sql, {
            id: "thread-missing-key",
            projectId: "proj-missing-key",
            worktreePath: null,
            payloadJson: "{}",
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: repoDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          const error = findGitCommandError(exit);
          expect(error?.detail).toContain("thread-missing-key");
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when active thread has invalid worktreePath or corrupt JSON", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { repoDir, worktreeDir } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);

          yield* insertThreadRow(sql, {
            id: "thread-empty-wt",
            worktreePath: "",
            payloadJson: JSON.stringify({ worktreePath: "" }),
          });

          const invalidExit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );
          expect(Exit.isFailure(invalidExit)).toBe(true);
          expect(findGitCommandError(invalidExit)?.detail).toContain("thread-empty-wt");

          yield* sql`DELETE FROM orchestration_v2_projection_threads`;
          yield* insertThreadRow(sql, {
            id: "thread-corrupt-json",
            worktreePath: null,
            payloadJson: "{not-json",
          });

          const corruptExit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ),
          );
          expect(Exit.isFailure(corruptExit)).toBe(true);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("fails closed when nearest existing ancestor realPath fails", () =>
      withMemoryDb(
        Effect.gen(function* () {
          const { root, repoDir, worktreeDir, path } = yield* makeWorktreeDirs;
          const sql = yield* SqlClient.SqlClient;
          const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
          const linkPath = path.join(root, "wt-alias");
          const missingNested = path.join(linkPath, "missing", "nested");
          yield* makeLink(worktreeDir, linkPath);

          yield* insertThreadRow(sql, {
            id: "thread-ancestor-denied",
            worktreePath: missingNested,
          });

          const exit = yield* Effect.exit(
            removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree,
              },
            ).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.makeNoop({
                  realPath: (target) => {
                    if (path.resolve(target) === path.resolve(worktreeDir)) {
                      return Effect.succeed(worktreeDir);
                    }
                    if (path.resolve(target) === path.resolve(linkPath)) {
                      return Effect.fail(
                        PlatformError.systemError({
                          _tag: "PermissionDenied",
                          module: "FileSystem",
                          method: "realPath",
                          pathOrDescriptor: target,
                          description: "permission denied",
                        }),
                      );
                    }
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "realPath",
                        pathOrDescriptor: target,
                        description: "not found",
                      }),
                    );
                  },
                }),
              ),
            ),
          );

          expect(Exit.isFailure(exit)).toBe(true);
          expect(removeWorktree).not.toHaveBeenCalled();
        }).pipe(Effect.scoped),
      ),
    );

    it.effect(
      "waits for overlapping terminal admission on alias nested cwd and blocks removal",
      () =>
        withMemoryDb(
          Effect.gen(function* () {
            const { root, repoDir, worktreeDir, path, fs } = yield* makeWorktreeDirs;
            const sql = yield* SqlClient.SqlClient;
            const removeWorktree = vi.fn((_: VcsRemoveWorktreeInput) => Effect.void);
            const linkPath = path.join(root, "wt-alias");
            const aliasNested = path.join(linkPath, "missing", "nested");
            yield* makeLink(worktreeDir, linkPath);

            const admissionEntered = yield* Deferred.make<void>();
            const finishAdmission = yield* Deferred.make<void>();
            let admittedTerminals: TerminalSummary[] = [];

            const admissionFiber = yield* withTerminalOpenReservation(
              fs,
              path,
              [aliasNested],
              Effect.gen(function* () {
                yield* Deferred.succeed(admissionEntered, undefined);
                yield* Deferred.await(finishAdmission);
                admittedTerminals = [
                  makeTerminal({
                    terminalId: "term-concurrent-alias",
                    cwd: aliasNested,
                    status: "starting",
                  }),
                ];
              }),
            ).pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(admissionEntered);

            const removalEntered = yield* Deferred.make<void>();
            const removalCanonicalized = yield* Deferred.make<void>();
            let removalRealPathCalls = 0;
            const observedFs = FileSystem.makeNoop({
              ...fs,
              realPath: (target) =>
                fs.realPath(target).pipe(
                  Effect.tap(() => {
                    removalRealPathCalls += 1;
                    return removalRealPathCalls === 2
                      ? Deferred.succeed(removalCanonicalized, undefined)
                      : Effect.void;
                  }),
                ),
            });
            const removalFiber = yield* removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: {
                  subscribeMetadata: (listener) =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(removalEntered, undefined);
                      yield* listener({ type: "snapshot", terminals: admittedTerminals });
                      return () => {};
                    }),
                },
                removeWorktree,
              },
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, observedFs),
              Effect.forkChild({ startImmediately: true }),
            );

            // Wait until removal finishes canonicalizing and parks on the reservation.
            yield* Deferred.await(removalCanonicalized);
            yield* Effect.yieldNow;
            expect(yield* Deferred.isDone(removalEntered)).toBe(false);

            yield* Deferred.succeed(finishAdmission, undefined);
            yield* Fiber.join(admissionFiber);
            const exit = yield* Fiber.await(removalFiber);

            expect(Exit.isFailure(exit)).toBe(true);
            const error = findGitCommandError(exit);
            expect(error?.detail).toContain("term-concurrent-alias");
            expect(removeWorktree).not.toHaveBeenCalled();
          }).pipe(Effect.scoped),
        ),
    );

    it.effect(
      "blocks concurrent terminal admission on alias nested cwd until removal finishes",
      () =>
        withMemoryDb(
          Effect.gen(function* () {
            const { root, repoDir, worktreeDir, path, fs } = yield* makeWorktreeDirs;
            const sql = yield* SqlClient.SqlClient;
            const linkPath = path.join(root, "wt-alias");
            const aliasNested = path.join(linkPath, "missing", "nested");
            yield* makeLink(worktreeDir, linkPath);

            const removalInFlight = yield* Deferred.make<void>();
            const allowRemovalFinish = yield* Deferred.make<void>();
            const admissionEntered = yield* Deferred.make<void>();
            const order: string[] = [];

            const removalFiber = yield* removeManualWorktree(
              { cwd: repoDir, path: worktreeDir, force: true },
              {
                sql,
                providerSessions: { isLive: () => Effect.succeed(false) },
                terminalManager: makeTerminalManager([{ type: "snapshot", terminals: [] }]),
                removeWorktree: () =>
                  Effect.gen(function* () {
                    order.push("remove-start");
                    yield* Deferred.succeed(removalInFlight, undefined);
                    yield* Deferred.await(allowRemovalFinish);
                    order.push("remove-end");
                  }),
              },
            ).pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(removalInFlight);

            const admissionCanonicalized = yield* Deferred.make<void>();
            const observedFs = FileSystem.makeNoop({
              ...fs,
              realPath: (target) =>
                fs
                  .realPath(target)
                  .pipe(
                    Effect.ensuring(
                      path.resolve(target) === path.resolve(linkPath)
                        ? Deferred.succeed(admissionCanonicalized, undefined)
                        : Effect.void,
                    ),
                  ),
            });
            const admissionFiber = yield* withTerminalOpenReservation(
              observedFs,
              path,
              [aliasNested],
              Effect.gen(function* () {
                order.push("terminal-enter");
                yield* Deferred.succeed(admissionEntered, undefined);
              }),
            ).pipe(Effect.forkChild({ startImmediately: true }));

            yield* Deferred.await(admissionCanonicalized);
            yield* Effect.yieldNow;
            expect(yield* Deferred.isDone(admissionEntered)).toBe(false);

            yield* Deferred.succeed(allowRemovalFinish, undefined);
            yield* Fiber.join(removalFiber);
            yield* Fiber.join(admissionFiber);

            expect(order).toEqual(["remove-start", "remove-end", "terminal-enter"]);
          }).pipe(Effect.scoped),
        ),
    );
  });
});
